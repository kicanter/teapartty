// The session daemon which is a shell on a PTY, shared through Web PubSub. PTY output is published to the session's
// `out` group and input from the `in` group is written to the PTY.

package daemon

import "core:c"
import "core:encoding/base64"
import "core:fmt"
import "core:log"
import "core:os"
import "core:reflect"
import "core:strings"
import "core:sys/linux"
import "core:time"
import "vendor:curl"

import "bindings:ghostty"
import lib "src:libteapartty"

// PTY output is batched into one Output per `OUTPUT_BATCH_TIME` after its first byte, or per `OUTPUT_BATCH_MAX` bytes,
// whichever comes first so we have fewer and larger messages without adding noticeable latency.
OUTPUT_BATCH_TIME :: 16 * time.Millisecond
OUTPUT_BATCH_MAX :: 32 * 1024

// What the daemon knows about the session while it runs.
Session :: struct {
    ws:         Web_PubSub, // Web PubSub client
    pty:        Pty, // SSoT PTY
    term:       ghostty.Terminal, // SSoT terminal screen data
    in_group:   string, // name of the group used for sending client -> daemon messages
    out_group:  string, // name of the group used for sending daemon -> client messages
    host:       string, // HOST_USER_ID, the only user who can change control
    controller: string, // the only user whose input reaches the shell
    epoch:      u64, // aka generation, increases on every control change, input must carry the current one
    output_seq: u64, // seq of the last `Output` published
    pending:    [dynamic]u8, // PTY output not yet published
    pending_at: time.Tick, // when the first pending byte arrived
    cols:       u16,
    rows:       u16,
    rejects:    Reject_Run,
    user:       Shell_User, // who the shell (and uploaded files) run as
    uploads:    Upload_Quota,
    downloads:  Token_Bucket,
}

// What the session has taken in uploads so far, and the rate they come at.
Upload_Quota :: struct {
    files: int,
    bytes: int,
    rate:  Token_Bucket,
}

// A rate limit: `tokens` refill at a rate a second, up to a burst.
Token_Bucket :: struct {
    tokens:   f64,
    refilled: time.Tick, // when `tokens` was last topped up, zero before the first take
}

// Takes one token, false if they're being taken faster than `rate` a second (after a burst of `burst`).
take_token :: proc(bucket: ^Token_Bucket, rate, burst: f64) -> bool {
    now := time.tick_now()
    if bucket.refilled == {} {
        bucket.tokens = burst
    } else {
        elapsed := time.duration_seconds(time.tick_diff(bucket.refilled, now))
        bucket.tokens = min(bucket.tokens + elapsed * rate, burst)
    }
    bucket.refilled = now
    if bucket.tokens < 1 {return false}
    bucket.tokens -= 1
    return true
}

// Consecutive rejected inputs from one user for one reason, logged as one line instead of one per keystroke.
Reject_Run :: struct {
    user_id: string, // own copy
    reason:  lib.Reject_Reason,
    count:   int,
}

// Config comes from the environment (set by Azure Functions when it creates the container group):
//   WEBPUBSUB_URL  client URL for the hub, including the daemon's access token (or, against the emulator,
//                  ?user=...&role=...)
//   SESSION_ID     the session (its groups are `s:<id>:in` and `s:<id>:out`)
//   HOST_USER_ID   the user who owns the session
//   SESSION_SHELL  optional: the shell to run, a path or a name on PATH (default zsh)
//   SESSION_UID, SESSION_GID  optional: the user and group the shell runs as (the daemon must then run as root)
//   SESSION_DIR    optional: where the shell starts (created if missing), instead of the daemon's working directory
//   TEAPARTTY_CA_BUNDLE  optional: CA certificates for Web PubSub's TLS, for images that have none of their own
run_session :: proc() -> Result {
    url := os.get_env("WEBPUBSUB_URL", context.allocator)
    session_id := os.get_env("SESSION_ID", context.allocator)
    host_user_id := os.get_env("HOST_USER_ID", context.allocator)
    // The token is read, so out of the shell's reach from here on (see process.odin).
    protect_secrets()
    become_subreaper()
    if url == "" || session_id == "" || host_user_id == "" {
        log.error("WEBPUBSUB_URL, SESSION_ID, and HOST_USER_ID must all be set")
        return .Usage
    }
    // Checked before connecting, so a bad SESSION_SHELL fails like the rest of the config.
    argv, shell_ok := shell_argv(context.allocator)
    user, user_ok := shell_user()
    if !shell_ok || !user_ok || !enter_session_dir(user) {return .Usage}
    in_group := fmt.aprintf("s:%s:in", session_id)
    out_group := fmt.aprintf("s:%s:out", session_id)

    curl.global_init(curl.GLOBAL_DEFAULT)
    defer curl.global_cleanup()

    // Connect to Web PubSub endpoint
    ws, werr := webpubsub_connect(url)
    if werr != .None {return .Connect_Failed}
    defer webpubsub_close(&ws)
    if err := webpubsub_join(&ws, in_group); err != .None {
        log.errorf("couldn't join %s: %v", in_group, err)
        return .Join_Failed
    }
    log.infof("joined %s", in_group)

    // The default size until the host's client sends a Resize.
    cols, rows := u16(DEFAULT_COLS), u16(DEFAULT_ROWS)
    pty, perr := pty_spawn(argv, shell_env(context.temp_allocator), cols, rows, user)
    if perr != .None {
        log.errorf("couldn't start the shell on a PTY: %v", perr)
        return .Pty_Failed
    }
    log.infof("shell pid %d (%s) on a %dx%d PTY", pty.pid, argv[0], cols, rows)

    // Init new terminal state
    term, res := new_terminal(cols, rows, pty)
    if res != .Success {
        log.errorf("couldn't create the terminal: %v", res)
        return .Terminal_Failed
    }
    defer ghostty.terminal_free(term)

    // Init new session
    session := Session {
        ws         = ws,
        pty        = pty,
        term       = term,
        in_group   = in_group,
        out_group  = out_group,
        host       = host_user_id,
        controller = strings.clone(host_user_id), // need to clone, change_controller frees it
        epoch      = 1,
        cols       = cols,
        rows       = rows,
        user       = user,
    }
    if publish(
           &session,
           lib.Control_State{controller = session.controller, epoch = session.epoch, reason = .Initial},
       ) !=
       .None {
        return .Connection_Lost
    }

    buf: [READ_BUFFER_SIZE]u8
    result := Result.Success
    shell_status: Maybe(u32) // set if the reaper got the shell's exit before pty_wait could
    loop: for {
        // Poll on the pty master fd and the web pubsub fd to listen for events. With output pending, wake up in time to
        // publish it.
        // At least once in a while, to reap processes the shell left behind.
        timeout: i32 = 2000
        if len(session.pending) > 0 {
            remaining := OUTPUT_BATCH_TIME - time.tick_since(session.pending_at)
            timeout = max(0, i32(time.duration_milliseconds(remaining)))
        }
        fds := [2]linux.Poll_Fd{{fd = pty.master, events = {.IN}}, {fd = ws.fd, events = {.IN}}}
        if _, err := linux.poll(fds[:], timeout); err != nil {
            if err == .EINTR {continue}
            break
        }
        reap_children(pty.pid, &shell_status)

        // Shell output so update our screen and publish it.
        if fds[0].revents != {} {
            bytes_read, rerr := linux.read(pty.master, buf[:])
            if rerr != nil || bytes_read <= 0 {break loop}     // EIO: the shell exited
            out := buf[:bytes_read]
            ghostty.terminal_vt_write(term, raw_data(out), c.size_t(bytes_read))
            if len(session.pending) == 0 {session.pending_at = time.tick_now()}
            append(&session.pending, ..out)
        }
        if len(session.pending) >= OUTPUT_BATCH_MAX ||
           (len(session.pending) > 0 && time.tick_since(session.pending_at) >= OUTPUT_BATCH_TIME) {
            if flush_output(&session) != .None {
                result = .Connection_Lost
                break loop
            }
        }

        // Messages from users (and Azure Functions).
        if fds[1].revents != {} {
            for {
                raw, frame, rerr := webpubsub_receive(&ws, context.temp_allocator)
                if rerr != .None {
                    log.errorf("Web PubSub connection ended: %v", rerr)
                    result = .Connection_Lost
                    break loop
                }
                if raw == nil {break}
                if frame.type != "message" {continue}
                if handle_message(&session, raw, frame) != .None {
                    result = .Connection_Lost
                    break loop
                }
            }
        }
        free_all(context.temp_allocator)
    }

    // Whatever the shell printed last (e.g. "logout") still goes out.
    if result == .Success {flush_output(&session)}
    delete(session.pending)
    end_reject_run(&session)

    // Hang up the shell if it's still running, then wait for it.
    linux.close(pty.master)
    status := pty_wait(pty, shell_status)
    log.infof("shell exited with status %d", status)
    return result
}

publish :: proc(session: ^Session, message: $T) -> Web_PubSub_Error {
    return webpubsub_publish(&session.ws, session.out_group, message)
}

// Smallest and largest terminal size accepted from a Resize.
MIN_SIZE :: 2
MAX_SIZE :: 1000

// Resizes libghostty's terminal and the PTY (the shell gets SIGWINCH), then sends everyone a snapshot, which carries
// the new size and the reflowed screen.
resize_terminal :: proc(session: ^Session, cols, rows: u16) -> Web_PubSub_Error {
    if cols < MIN_SIZE || rows < MIN_SIZE || cols > MAX_SIZE || rows > MAX_SIZE {return .None}
    if cols == session.cols && rows == session.rows {return .None}
    flush_output(session) or_return
    if res := ghostty.terminal_resize(session.term, cols, rows, 0, 0); res != .Success {
        log.errorf("resizing the terminal failed: %v", res)
        return .None
    }
    pty_resize(session.pty, cols, rows)
    log.infof("resized from %dx%d to %dx%d", session.cols, session.rows, cols, rows)
    session.cols, session.rows = cols, rows
    return send_snapshot(session, "*")
}

// Publishes pending PTY output as Outputs of at most `OUTPUT_BATCH_MAX` bytes each.
flush_output :: proc(session: ^Session) -> Web_PubSub_Error {
    remaining := session.pending[:]
    for len(remaining) > 0 {
        chunk := remaining[:min(len(remaining), OUTPUT_BATCH_MAX)]
        remaining = remaining[len(chunk):]
        session.output_seq += 1
        encoded := base64.encode(chunk, allocator = context.temp_allocator)
        publish(session, lib.Output{seq = session.output_seq, base64 = encoded}) or_return
    }
    clear(&session.pending)
    return .None
}

// Publishes the whole terminal state for `target` (a user id, or "*" for everyone). Its seq is the last `Output` it
// includes, so a client applies only later Outputs on top of it.
send_snapshot :: proc(session: ^Session, target: string) -> Web_PubSub_Error {
    snapshot: [^]u8
    length: c.size_t
    if res := ghostty.snapshot_encode_alloc(session.term, nil, &snapshot, &length); res != .Success {
        log.errorf("encoding a snapshot failed: %v", res)
        return .None
    }
    defer ghostty.free(nil, snapshot, length)
    encoded := base64.encode(snapshot[:length], allocator = context.temp_allocator)
    log.infof(
        "snapshot for %s (seq %d, %dx%d, %d bytes)",
        target,
        session.output_seq,
        session.cols,
        session.rows,
        length,
    )
    return publish(
        session,
        lib.Snapshot {
            seq = session.output_seq,
            target = target,
            cols = session.cols,
            rows = session.rows,
            base64 = encoded,
        },
    )
}

// Hands control to `user_id` under a new epoch and tells everyone. Input sent under the old epoch is now stale.
change_controller :: proc(session: ^Session, user_id: string, reason: lib.Control_Reason) -> Web_PubSub_Error {
    end_reject_run(session)
    delete(session.controller)
    session.controller = strings.clone(user_id)
    session.epoch += 1
    log.infof("control -> %s (epoch %d, %v)", session.controller, session.epoch, reason)
    return publish(session, lib.Control_State{controller = session.controller, epoch = session.epoch, reason = reason})
}

// Tells the sender their input was dropped. The first reject of a run is logged while the rest are counted and logged
// together when the run ends.
reject_input :: proc(session: ^Session, user_id: string, seq: u64, reason: lib.Reject_Reason) -> Web_PubSub_Error {
    run := &session.rejects
    if run.count == 0 || run.user_id != user_id || run.reason != reason {
        end_reject_run(session)
        run.user_id = strings.clone(user_id)
        run.reason = reason
        log.infof("input from %s rejected: %v", user_id, reason)
    }
    run.count += 1
    return publish(session, lib.Reject{user_id = user_id, seq = seq, reason = reason})
}

end_reject_run :: proc(session: ^Session) {
    run := &session.rejects
    if run.count > 1 {log.infof("input from %s rejected %d times in a row: %v", run.user_id, run.count, run.reason)}
    delete(run.user_id)
    run^ = {}
}

// Handles one message from the `in` group (or from the server). Only a failed publish is an error.
handle_message :: proc(session: ^Session, raw: []u8, frame: Frame) -> Web_PubSub_Error {
    header, ok := decode_data(lib.In_Header, raw, context.temp_allocator)
    if !ok {return .None}
    // Users' messages come through the group, stamped by the service with who sent them: every connection's token has a
    // user id, and the hub takes no anonymous connections. Messages from Azure Functions (the REST API) have no sender.
    // Azure delivers those as group messages without fromUserId, the emulator marks them from the server.
    in_group := frame.from == "group" && frame.group == session.in_group
    from_server := frame.from == "server" || (in_group && frame.from_user_id == "")
    sender := frame.from_user_id
    if !from_server && !in_group {return .None}
    who := sender if !from_server else "server"
    // A number that isn't an In_Message_Type (e.g. an `out` type sent to `in`) would match no case below.
    if !reflect.enum_value_has_name(header.type) {
        log.debugf("ignoring a message of type %d from %s, which isn't sent on `in`", u8(header.type), who)
        return .None
    }

    switch header.type {
    case .Input:
        if from_server {return .None}
        input, input_ok := decode_data(lib.Input, raw, context.temp_allocator)
        if !input_ok {return .None}
        if sender != session.controller {return reject_input(session, sender, input.seq, .Not_Controller)}
        if input.epoch != session.epoch {return reject_input(session, sender, input.seq, .Stale_Epoch)}
        end_reject_run(session)
        bytes, err := base64.decode(input.base64, allocator = context.temp_allocator)
        if err != nil {return .None}
        write_all(session.pty.master, bytes)
    case .Control_Request:
        if from_server {return .None}
        if sender != session.host {
            log.warnf("ignoring a control request from %s, who isn't the host", sender)
            return .None
        }
        request, request_ok := decode_data(lib.Control_Request, raw, context.temp_allocator)
        if !request_ok {return .None}
        switch request.op {
        case .Give:
            if request.user_id != "" && request.user_id != session.controller {
                return change_controller(session, request.user_id, .Given)
            }
        case .Reclaim:
            if session.controller != session.host {
                return change_controller(session, session.host, .Reclaimed)
            }
        case .Invalid:
            log.debugf("ignoring a control request with no op from %s", sender)
        }
    case .Resize:
        // The PTY follows the host's terminal size and everyone else sees it scaled.
        if from_server {return .None}
        if sender != session.host {
            log.debugf("ignoring a resize from %s, who isn't the host", sender)
            return .None
        }
        resize, resize_ok := decode_data(lib.Resize, raw, context.temp_allocator)
        if !resize_ok {return .None}
        return resize_terminal(session, resize.cols, resize.rows)
    case .Snapshot_Request:
        if from_server {return .None}
        // The snapshot includes everything fed to the terminal, so publish pending output first or it would reach the
        // client twice.
        flush_output(session) or_return
        send_snapshot(session, sender) or_return
        // Someone asking for a snapshot has usually just joined and missed the last control change.
        return publish(
            session,
            lib.Control_State{controller = session.controller, epoch = session.epoch, reason = .Initial},
        )
    case .User_Left:
        // Only Azure Functions can say a user left. A user claiming it is ignored.
        if !from_server {
            log.warnf("ignoring a user_left from %s (only Azure Functions sends those)", sender)
            return .None
        }
        left, left_ok := decode_data(lib.User_Left, raw, context.temp_allocator)
        if !left_ok {return .None}
        log.infof("%s left", left.user_id)
        if left.user_id == session.controller && session.controller != session.host {
            return change_controller(session, session.host, .Controller_Left)
        }
    case .Upload:
        if from_server {return .None}
        upload, upload_ok := decode_data(lib.Upload, raw, context.temp_allocator)
        if !upload_ok {return .None}
        problem := ""
        quota := &session.uploads
        if sender != session.host {
            problem = "only the host can upload files"
        } else if !take_token(&quota.rate, lib.UPLOAD_RATE, lib.UPLOAD_BURST) {
            problem = "too many uploads at once (at most 20 a second)"
        } else if quota.files >= lib.UPLOAD_SESSION_MAX_FILES {
            problem = "the session already has 1000 uploaded files, the most it takes"
        } else if !valid_upload_path(upload.path) {
            problem = "not a path inside the session's directory"
        } else if bytes, err := base64.decode(upload.base64, allocator = context.temp_allocator); err != nil {
            problem = "not base64"
        } else if len(bytes) > lib.UPLOAD_MAX_BYTES {
            problem = "too big (at most 512 KB)"
        } else if quota.bytes + len(bytes) > lib.UPLOAD_SESSION_MAX_BYTES {
            problem = "the session's uploads would pass 50 MB, the most it takes"
        } else if !write_upload(upload.path, bytes, session.user) {
            problem = "couldn't write it (is that path a directory, a symlink, or not writable?)"
        } else {
            quota.files += 1
            quota.bytes += len(bytes)
        }
        log.infof("upload of %q from %s: %s", upload.path, sender, problem if problem != "" else "saved")
        return publish(session, lib.Upload_Result{user_id = sender, path = upload.path, error = problem})
    case .Download:
        if from_server {return .None}
        download, download_ok := decode_data(lib.Download, raw, context.temp_allocator)
        if !download_ok {return .None}
        if sender != session.host {
            return publish(session, lib.Download_Part{user_id = sender, path = download.path, total = 1, error = "only the host can download files"})
        }
        if !take_token(&session.downloads, lib.DOWNLOAD_RATE, lib.DOWNLOAD_BURST) {
            return publish(session, lib.Download_Part{user_id = sender, path = download.path, total = 1, error = "too many downloads at once (one a second)"})
        }
        // The terminal pauses while the file is read, so send what it has first.
        flush_output(session) or_return
        result := read_download(download.path, session.user, context.temp_allocator)
        log.infof("download of %q from %s: %s", download.path, sender, result.problem if result.problem != "" else "sent")
        if result.problem != "" {
            return publish(session, lib.Download_Part{user_id = sender, path = download.path, total = 1, error = result.problem})
        }
        // Even an empty file is one (empty) part.
        total := max(1, (len(result.data) + lib.DOWNLOAD_PART_BYTES - 1) / lib.DOWNLOAD_PART_BYTES)
        for index in 0 ..< total {
            start := index * lib.DOWNLOAD_PART_BYTES
            part := result.data[start:min(start + lib.DOWNLOAD_PART_BYTES, len(result.data))]
            encoded, encode_err := base64.encode(part, allocator = context.temp_allocator)
            if encode_err != nil {return .None}
            publish(session, lib.Download_Part{
                user_id = sender, path = download.path, name = result.name, index = index, total = total, base64 = encoded,
            }) or_return
        }
    case .Invalid:
        log.debugf("ignoring a message with no type from %s", who)
    }
    return .None
}
