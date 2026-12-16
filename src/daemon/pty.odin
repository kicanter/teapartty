package daemon

import "core:fmt"
import "core:sys/linux"

// ioctl requests from asm-generic/ioctls.h.
TCGETS :: 0x5401 // get terminal attrs
TCSETS :: 0x5402 // set terminal attrs
TIOCSCTTY :: 0x540E // make given terminal the calling process's controlling terminal
TIOCSWINSZ :: 0x5414 // sets terminal window size
TIOCGPTN :: 0x80045430 // retrieves PTY number (/dev/pts/N)
TIOCSPTLCK :: 0x40045431 // locks/unlocks PTY slave device

// struct winsize, for TIOCGWINSZ/TIOCSWINSZ.
Winsize :: struct {
    rows:     u16,
    cols:     u16,
    x_pixels: u16,
    y_pixels: u16,
}

// Who the child shell process runs as. With `switch_user`, the child (forked from a daemon running as root) gives the
// PTY to uid:gid and drops to it before exec, so the shell can't read the daemon's memory or environment.
Shell_User :: struct {
    switch_user: bool,
    uid:         linux.Uid,
    gid:         linux.Gid,
}

// Our end of the PTY and the child running on the other end.
Pty :: struct {
    master: linux.Fd,
    pid:    linux.Pid,
}

Pty_Error :: enum {
    None,
    Open,
    Unlock,
    Name,
    Fork,
}

// Starts `argv` (nil-terminated, and argv[0] must be a path since execve doesn't search PATH) on a new PTY of the
// given size. The child gets its own session with the PTY as its controlling terminal and stdio.
pty_spawn :: proc(argv: []cstring, envp: []cstring, cols, rows: u16, user := Shell_User{}) -> (pty: Pty, err: Pty_Error) {
    // Creates pty master and slave
    master, oerr := linux.open("/dev/ptmx", {.RDWR, .NOCTTY, .CLOEXEC})
    if oerr != nil {return {}, .Open}
    defer if err != .None {linux.close(master)}

    // Unlock the slave side and find its /dev/pts/N name.
    unlock: i32 = 0
    if int(linux.ioctl(master, TIOCSPTLCK, uintptr(&unlock))) < 0 {
        return {}, .Unlock
    }

    ptsn: u32
    if int(linux.ioctl(master, TIOCGPTN, uintptr(&ptsn))) < 0 {
        return {}, .Name
    }
    slave_path := fmt.ctprintf("/dev/pts/%d", ptsn)
    winsize := Winsize {
        rows = rows,
        cols = cols,
    }

    // Fork the child process and open the slave + exec the args from `argv`
    pid, ferr := linux.fork()
    if ferr != nil {return {}, .Fork}
    if pid == 0 {
        linux.setsid()
        slave, serr := linux.open(slave_path, {.RDWR})
        if serr != nil {linux.exit(126)}     // 126/127 are the shell's "can't execute" / "not found" codes
        linux.ioctl(slave, TIOCSCTTY, 0)
        linux.ioctl(slave, TIOCSWINSZ, uintptr(&winsize))
        if user.switch_user {
            // The PTY becomes the user's (like login does), so programs that reopen /dev/tty still can. Groups go
            // first, since dropping the uid takes away the right to change them.
            if linux.fchown(slave, user.uid, user.gid) != .NONE {linux.exit(126)}
            if linux.fchmod(slave, {.IRUSR, .IWUSR, .IWGRP}) != .NONE {linux.exit(126)}
            if linux.setgroups({}) != .NONE {linux.exit(126)}
            if linux.setgid(user.gid) != .NONE {linux.exit(126)}
            if linux.setuid(user.uid) != .NONE {linux.exit(126)}
        }
        linux.dup2(slave, 0)
        linux.dup2(slave, 1)
        linux.dup2(slave, 2)
        if slave > 2 {linux.close(slave)}
        linux.execve(argv[0], raw_data(argv), raw_data(envp))
        linux.exit(127)
    }
    return Pty{master = master, pid = pid}, .None
}

// Tells the shell the new size and the kernel sends its foreground job SIGWINCH.
pty_resize :: proc(pty: Pty, cols, rows: u16) {
    winsize := Winsize {
        rows = rows,
        cols = cols,
    }
    linux.ioctl(pty.master, TIOCSWINSZ, uintptr(&winsize))
}

// Waits for the child and returns its exit status (128+signal if it was killed). `reaped` is its status if something
// already waited for it (the daemon reaps its children, see process.odin).
pty_wait :: proc(pty: Pty, reaped: Maybe(u32) = nil) -> int {
    status, already := reaped.?
    if !already {linux.waitpid(pty.pid, &status, {}, nil)}
    if linux.WIFEXITED(status) {return int(linux.WEXITSTATUS(status))}
    if linux.WIFSIGNALED(status) {return 128 + int(linux.WTERMSIG(status))}
    return -1
}

// Writes all of `data`, retrying short writes and EINTR.
write_all :: proc(fd: linux.Fd, data: []u8) {
    data := data
    for len(data) > 0 {
        written_bytes, err := linux.write(fd, data)
        if err == .EINTR {continue}
        if err != nil || written_bytes <= 0 {return}
        data = data[written_bytes:]
    }
}

// Size of the terminal attached to `fd`, if it reports one.
tty_size :: proc(fd: linux.Fd) -> (cols, rows: u16, ok: bool) {
    winsize: Winsize
    if int(linux.ioctl(fd, linux.TIOCGWINSZ, uintptr(&winsize))) < 0 || winsize.cols == 0 {return}
    return winsize.cols, winsize.rows, true
}
