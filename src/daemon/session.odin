// The session daemon which is a shell on a PTY, shared through Web PubSub. PTY output is published to the session's
// `out` group and input from the `in` group is written to the PTY.

package daemon

import "core:c"
import "core:encoding/base64"
import "core:fmt"
import "core:log"
import "core:os"
import "core:sys/linux"
import "vendor:curl"

import "bindings:ghostty"
import lib "src:libteapartty"

// Config comes from the environment (set by Azure Functions when it creates the container group):
//   WEBPUBSUB_URL  client URL for the hub, including the daemon's access token (or, against the emulator,
//                  ?user=...&role=...)
//   SESSION_ID     the session (its groups are `s:<id>:in` and `s:<id>:out`)
//   HOST_USER_ID   the user who owns the session
run_session :: proc() -> Result {
    url := os.get_env("WEBPUBSUB_URL", context.allocator)
    session_id := os.get_env("SESSION_ID", context.allocator)
    host_user_id := os.get_env("HOST_USER_ID", context.allocator)
    if url == "" || session_id == "" || host_user_id == "" {
        log.error("WEBPUBSUB_URL, SESSION_ID, and HOST_USER_ID must all be set")
        return .Usage
    }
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

    // TODO: the PTY should follow the host's size (Resize request).
    cols, rows := u16(DEFAULT_COLS), u16(DEFAULT_ROWS)
    argv := []cstring{"/bin/bash", "-l", nil}
    pty, perr := pty_spawn(argv, shell_env(context.temp_allocator), cols, rows)
    if perr != .None {
        log.errorf("couldn't start the shell on a PTY: %v", perr)
        return .Pty_Failed
    }
    log.infof("shell pid %d on a %dx%d PTY", pty.pid, cols, rows)

    term, res := new_terminal(cols, rows, pty)
    if res != .Success {
        log.errorf("couldn't create the terminal: %v", res)
        return .Terminal_Failed
    }
    defer ghostty.terminal_free(term)

    buf: [READ_BUFFER_SIZE]u8
    seq: u64
    result := Result.Success
    loop: for {
        // Poll on the pty master fd and the web pubsub fd to listen for events
        fds := [2]linux.Poll_Fd{{fd = pty.master, events = {.IN}}, {fd = ws.fd, events = {.IN}}}
        if _, err := linux.poll(fds[:], -1); err != nil {
            if err == .EINTR {continue}
            break
        }

        // Shell output so update our screen and publish it.
        if fds[0].revents != {} {
            bytes_read, rerr := linux.read(pty.master, buf[:])
            if rerr != nil || bytes_read <= 0 {break loop}     // EIO: the shell exited
            out := buf[:bytes_read]
            ghostty.terminal_vt_write(term, raw_data(out), c.size_t(bytes_read))
            seq += 1
            encoded := base64.encode(out, allocator = context.temp_allocator)
            if webpubsub_publish(&ws, out_group, lib.Output{seq = seq, base64 = encoded}) != .None {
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
                handle_message(raw, frame, pty)
            }
        }
        free_all(context.temp_allocator)
    }

    // Hang up the shell if it's still running, then wait for it.
    linux.close(pty.master)
    status := pty_wait(pty)
    log.infof("shell exited with status %d", status)
    return result
}

// Switch over the message request type and perform the necessary operation.
handle_message :: proc(raw: []u8, frame: Frame, pty: Pty) {
    header, ok := decode_data(lib.Header, raw, context.temp_allocator)
    if !ok {return}
    #partial switch header.type {
    case .Input:
        // TODO: accept only from the controller with the current epoch (Reject otherwise).
        input, iok := decode_data(lib.Input, raw, context.temp_allocator)
        if !iok {return}
        bytes, err := base64.decode(input.base64, allocator = context.temp_allocator)
        if err != nil {return}
        write_all(pty.master, bytes)
    case:
        // TODO: other message requests
        log.debugf("ignoring %v from %s", header.type, frame.from_user_id if frame.from == "group" else frame.from)
    }
}
