package daemon

import "core:c"
import "core:fmt"
import "core:log"
import "core:os"
import "core:strconv"
import "core:strings"
import "core:sys/linux"

import "bindings:ghostty"
import lib "src:libteapartty"

// PTY size when there's no host terminal to copy it from.
DEFAULT_COLS :: 120
DEFAULT_ROWS :: 32

// Scrollback the daemon's terminal keeps. Also bounds snapshot size. Since snapshots travel as a single message over
// Web PubSub, it's most convenient to keep it under that limit which is 1 MiB and we have to account for base64 adding
// a third onto that.
SCROLLBACK_MAX_BYTES :: 256 * 1024 // 256 KiB

// Longest unfinished escape sequence libghostty-vt keeps for snapshots.
CONTINUATION_MAX_BYTES :: 1024

// Amount of data to read in a single read call.
READ_BUFFER_SIZE :: 4 * 1024 // 4 KiB

// teapartty result codes.
Result :: enum u8 {
    Success         = 0,
    Failure         = 1, // unexpected failure that no specific case covers
    Usage           = 2, // bad arguments or missing config
    Pty_Failed      = 3, // couldn't start the shell on a PTY
    Terminal_Failed = 4, // couldn't create the libghostty terminal
    Connect_Failed  = 5, // couldn't connect to Web PubSub
    Join_Failed     = 6, // connected, but couldn't join the session's group
    Connection_Lost = 7, // the Web PubSub connection ended while the session was running
}

main :: proc() {
    context.logger = log.create_console_logger(lib.log_level())

    result: Result
    args := os.args[1:]
    if len(args) == 0 {
        result = run_session()
    } else if len(args) == 1 && args[0] == "--local" {
        result = run_local()
    } else {
        fmt.eprintln("usage: teaparttyd [--local]")
        fmt.eprintln("  (no args)  run the session: config from WEBPUBSUB_URL, SESSION_ID, HOST_USER_ID")
        fmt.eprintln("  --local    attach this terminal to the session's PTY instead of Web PubSub")
        result = .Usage
    }

    log.destroy_console_logger(context.logger)
    os.exit(int(result))
}

// Runs a shell on a PTY with this terminal attached to it.
run_local :: proc() -> Result {
    stdin := linux.Fd(0)
    stdout := linux.Fd(1)

    // A terminal may report a 0x0 size (e.g. under script(1)), so whether it's a terminal and whether we got a size are
    // separate questions.
    saved, is_tty := tty_get(stdin)
    cols, rows, has_size := tty_size(stdin)
    if !has_size {cols, rows = DEFAULT_COLS, DEFAULT_ROWS}

    // Start shell on pty new pty
    argv, shell_ok := shell_argv(context.temp_allocator)
    user, user_ok := shell_user()
    if !shell_ok || !user_ok {return .Usage}
    pty, err := pty_spawn(argv, shell_env(context.temp_allocator), cols, rows, user)
    if err != .None {
        log.errorf("couldn't start the shell on a PTY: %v", err)
        return .Pty_Failed
    }
    log.infof("shell pid %d (%s) on a %dx%d PTY", pty.pid, argv[0], cols, rows)

    term, res := new_terminal(cols, rows, pty)
    if res != .Success {
        log.errorf("couldn't create the terminal: %v", res)
        return .Terminal_Failed
    }
    defer ghostty.terminal_free(term)

    // Raw mode so keystrokes reach the shell unprocessed and unmangled (no echo, line buffering, or signals).
    if is_tty {tty_set(stdin, tty_make_raw(saved))}

    buf: [READ_BUFFER_SIZE]u8
    total_bytes := 0
    // pty output goes to libghostty and our terminal, our keystrokes go to the pty.
    loop: for {
        // Block until the pty is readable or stdin receives input
        fds := [2]linux.Poll_Fd{{fd = pty.master, events = {.IN}}, {fd = stdin, events = {.IN}}}
        if _, perr := linux.poll(fds[:], -1); perr != nil {
            if perr == .EINTR {continue}
            break
        }
        if fds[0].revents != {} {
            // EIO here means the shell exited and closed the PTY.
            bytes_read, rerr := linux.read(pty.master, buf[:])
            if rerr != nil || bytes_read <= 0 {break loop}
            out := buf[:bytes_read]
            ghostty.terminal_vt_write(term, raw_data(out), c.size_t(bytes_read))
            write_all(stdout, out)
            total_bytes += bytes_read
        }
        if fds[1].revents != {} {
            bytes_read, rerr := linux.read(stdin, buf[:])
            if rerr != nil || bytes_read <= 0 {break loop}
            write_all(pty.master, buf[:bytes_read])
        }
    }

    if is_tty {tty_set(stdin, saved)}     // before printing anything
    // Hang up before waiting: if our stdin ended first, the shell is still running, and closing the master sends it
    // SIGHUP so it exits instead of waiting for input forever.
    linux.close(pty.master)
    status := pty_wait(pty)
    log.infof("shell exited with status %d after %d bytes of output", status, total_bytes)
    report_screen(term)
    return .Success
}

// The daemon's copy of the terminal. All PTY output goes through it, and late joiners get a snapshot of it.
new_terminal :: proc(cols, rows: u16, pty: Pty) -> (term: ghostty.Terminal, res: ghostty.Result) {
    ghostty.terminal_new(nil, &term, cols, rows) or_return
    // Snapshots need continuation tracking, and it has to be on before any input.
    limit := c.size_t(CONTINUATION_MAX_BYTES)
    ghostty.terminal_set(term, .Continuation_Max_Bytes, &limit)
    scrollback := c.size_t(SCROLLBACK_MAX_BYTES)
    ghostty.terminal_set(term, .Scrollback_Max_Bytes, &scrollback)
    // Replies the terminal owes the program (cursor position, device attributes, etc.) go back into the PTY.
    ghostty.terminal_set(term, .Userdata, rawptr(uintptr(pty.master)))
    ghostty.terminal_set(term, .Write_Pty, rawptr(write_pty))
    return term, .Success
}

// Without SESSION_SHELL, the first of these the image has (any image has sh).
DEFAULT_SHELLS :: []string{"zsh", "bash", "sh"}

// The shell to run on the PTY: SESSION_SHELL (a path, or a name looked up on PATH), or the first default shell found.
// It starts as a login shell. Nil-terminated for execve, which doesn't search PATH itself.
shell_argv :: proc(allocator := context.allocator) -> (argv: []cstring, ok: bool) {
    shell := os.get_env("SESSION_SHELL", allocator)
    path: string
    found: bool
    if shell != "" {
        path, found = find_executable(shell, allocator)
        if !found {
            log.errorf("SESSION_SHELL: %q isn't an executable path or a program on PATH", shell)
            return nil, false
        }
    } else {
        for candidate in DEFAULT_SHELLS {
            if path, found = find_executable(candidate, allocator); found {break}
        }
        if !found {
            log.errorf("no shell found (tried %v on PATH)", DEFAULT_SHELLS)
            return nil, false
        }
    }
    argv = make([]cstring, 3, allocator)
    argv[0] = strings.clone_to_cstring(path, allocator)
    argv[1] = "-l"
    return argv, true
}

// `name` itself if it's a path, otherwise the first executable with that name in a PATH directory.
find_executable :: proc(name: string, allocator := context.allocator) -> (path: string, ok: bool) {
    if strings.contains_rune(name, '/') {return name, is_executable(name)}
    search := os.get_env("PATH", context.temp_allocator)
    for directory in strings.split_iterator(&search, ":") {
        if directory == "" {continue}
        candidate := strings.concatenate({directory, "/", name}, allocator)
        if is_executable(candidate) {return candidate, true}
        delete(candidate, allocator)
    }
    return "", false
}

is_executable :: proc(path: string) -> bool {
    return linux.access(strings.clone_to_cstring(path, context.temp_allocator), linux.X_OK) == .NONE
}

// The daemon's own settings, which the container's shell doesn't get for security purposes.
DAEMON_ENV :: []string {
    "WEBPUBSUB_URL",
    "SESSION_ID",
    "HOST_USER_ID",
    "HOST_NAME",
    "SESSION_SHELL",
    "SESSION_UID",
    "SESSION_GID",
    "SESSION_DIR",
    "TEAPARTTY_CA_BUNDLE",
}

// For the shell's prompt (see sandbox/zshrc): TEAPARTTY_USER, the host's name (HOST_NAME), and TEAPARTTY_SESSION, the
// start of the session id. Only letters, digits, '.', '_' and '-' get through, so neither can inject prompt escapes.
PROMPT_NAME_MAX :: 32
PROMPT_SESSION_LENGTH :: 6

prompt_safe :: proc(text: string, limit: int) -> (string, bool) {
    if len(text) == 0 || len(text) > limit {return "", false}
    for character in transmute([]u8)text {
        switch character {
        case 'a' ..= 'z', 'A' ..= 'Z', '0' ..= '9', '.', '_', '-':
        case:
            return "", false
        }
    }
    return text, true
}

// The user the shell runs as: SESSION_UID and SESSION_GID (both or neither). Unset means the daemon's own user.
// Switching needs the daemon to run as root, as it does in the session image.
shell_user :: proc() -> (user: Shell_User, ok: bool) {
    uid_text := os.get_env("SESSION_UID", context.temp_allocator)
    gid_text := os.get_env("SESSION_GID", context.temp_allocator)
    if uid_text == "" && gid_text == "" {return {}, true}
    uid, uid_ok := strconv.parse_u64(uid_text)
    gid, gid_ok := strconv.parse_u64(gid_text)
    if !uid_ok || !gid_ok || uid > u64(max(u32)) || gid > u64(max(u32)) {
        log.errorf("SESSION_UID and SESSION_GID must both be numbers, got %q and %q", uid_text, gid_text)
        return {}, false
    }
    if linux.Uid(uid) == linux.getuid() && linux.Gid(gid) == linux.getgid() {return {}, true}     // already them
    if linux.getuid() != 0 {
        log.errorf("running the shell as uid %d needs the daemon to run as root", uid)
        return {}, false
    }
    return Shell_User{switch_user = true, uid = linux.Uid(uid), gid = linux.Gid(gid)}, true
}

// Our environment without the daemon's settings and with TERM set to what libghostty emulates, nil-terminated for
// execve.
shell_env :: proc(allocator := context.allocator) -> []cstring {
    env, _ := os.environ(allocator)
    env_vars := make([dynamic]cstring, 0, len(env) + 2, allocator)
    vars: for kv in env {     // each `key=val` env var
        if strings.has_prefix(kv, "TERM=") {continue}
        for name in DAEMON_ENV {
            if strings.has_prefix(kv, name) && strings.has_prefix(kv[len(name):], "=") {continue vars}
        }
        append(&env_vars, strings.clone_to_cstring(kv, allocator))
    }
    if name, ok := prompt_safe(os.get_env("HOST_NAME", context.temp_allocator), PROMPT_NAME_MAX); ok {
        append(
            &env_vars,
            strings.clone_to_cstring(
                strings.concatenate({"TEAPARTTY_USER=", name}, context.temp_allocator),
                allocator,
            ),
        )
    }
    session_id := os.get_env("SESSION_ID", context.temp_allocator)
    if short, ok := prompt_safe(session_id[:min(len(session_id), PROMPT_SESSION_LENGTH)], PROMPT_SESSION_LENGTH); ok {
        append(
            &env_vars,
            strings.clone_to_cstring(
                strings.concatenate({"TEAPARTTY_SESSION=", short}, context.temp_allocator),
                allocator,
            ),
        )
    }
    append(&env_vars, "TERM=xterm-256color", nil)
    return env_vars[:]
}

// Write_Pty effect: libghostty calls this during terminal_vt_write with replies for the program.
write_pty: ghostty.Write_Pty_Fn : proc "c" (terminal: ghostty.Terminal, userdata: rawptr, data: [^]u8, len: c.size_t) {
    linux.write(linux.Fd(uintptr(userdata)), data[:len])
}

// Prints the screen as the daemon sees it, then checks that a snapshot restores the same screen. For local-mode
// verification comparing the snapshot and pty output.
report_screen :: proc(term: ghostty.Terminal) {
    plain := format_screen(term)
    defer delete(plain)
    fmt.printfln("--- daemon's screen ---\n%s\n-----------------------", strings.trim_right(plain, "\n"))

    snap: [^]u8
    snap_len: c.size_t
    if res := ghostty.snapshot_encode_alloc(term, nil, &snap, &snap_len); res != .Success {
        log.errorf("snapshot failed: %v", res)
        return
    }
    defer ghostty.free(nil, snap, snap_len)

    dec: ghostty.Snapshot_Decoder
    ghostty.snapshot_decoder_new_buf(nil, &dec, snap, snap_len)
    defer ghostty.snapshot_decoder_free(dec)
    restored: ghostty.Terminal
    if res := ghostty.snapshot_decoder_decode(dec, &restored); res != .Success {
        log.errorf("restoring the snapshot failed: %v", res)
        return
    }
    defer ghostty.terminal_free(restored)

    again := format_screen(restored)
    defer delete(again)
    log.infof("snapshot is %d bytes, restored screen matches: %v", snap_len, again == plain)
}

// The screen as plain text, or as a VT stream that redraws it.
// Caller owns string, is responsible for freeing.
format_screen :: proc(
    term: ghostty.Terminal,
    format := ghostty.Formatter_Format.Plain,
    allocator := context.allocator,
) -> string {
    fmtr: ghostty.Formatter
    ghostty.formatter_terminal_new(nil, &fmtr, term)
    defer ghostty.formatter_free(fmtr)

    format := format
    ghostty.formatter_set(fmtr, .Emit, &format)
    out_ptr: [^]u8
    out_len: c.size_t
    if ghostty.formatter_format_alloc(fmtr, nil, &out_ptr, &out_len) != .Success {return ""}
    defer ghostty.free(nil, out_ptr, out_len)

    return strings.clone(string(out_ptr[:out_len]), allocator)
}
