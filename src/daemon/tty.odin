// Small helpers so we can develop and run the daemon locally (`teaparttyd --local`). Puts the terminal the daemon is
// launched from into raw mode and restores it afterwards as to not mangle any input or touch the PTY the shell runs on.
//
// Note: these will not be used in the production server running on cloud resources.

package daemon

import "core:sys/linux"

// The kernel's `ktermios` struct
NCCS :: 19 // number of control characters
Termios :: struct {
    iflag, oflag, cflag, lflag: u32, // input, output, control, and local mode flags
    line:                       u8, // line discipline
    cc:                         [NCCS]u8, // control characters
}

// Flag bits from asm-generic/termbits.h.
// iflag (input)
IGNBRK :: 0o1
BRKINT :: 0o2
PARMRK :: 0o10
ISTRIP :: 0o40
INLCR :: 0o100
IGNCR :: 0o200
ICRNL :: 0o400
IXON :: 0o2000
// oflag (output)
OPOST :: 0o1
// lflag (local)
ISIG :: 0o1
ICANON :: 0o2
ECHO :: 0o10
ECHONL :: 0o100
IEXTEN :: 0o100000
// cflag (control)
CSIZE :: 0o60
CS8 :: 0o60
PARENB :: 0o400
// cc indices
VTIME :: 5
VMIN :: 6

// Current settings; fails (ok = false) if `fd` isn't a terminal.
tty_get :: proc(fd: linux.Fd) -> (termios: Termios, ok: bool) {
    ok = int(linux.ioctl(fd, TCGETS, uintptr(&termios))) >= 0
    return
}

// Applies settings immediately.
tty_set :: proc(fd: linux.Fd, termios: Termios) {
    termios := termios
    linux.ioctl(fd, TCSETS, uintptr(&termios))
}

// Same settings as cfmakeraw(3). Every byte goes straight through, no echo or signals.
tty_make_raw :: proc(termios: Termios) -> Termios {
    termios := termios
    termios.iflag &~= IGNBRK | BRKINT | PARMRK | ISTRIP | INLCR | IGNCR | ICRNL | IXON
    termios.oflag &~= OPOST
    termios.lflag &~= ECHO | ECHONL | ICANON | ISIG | IEXTEN
    termios.cflag &~= CSIZE | PARENB
    termios.cflag |= CS8
    termios.cc[VMIN] = 1 // read returns as soon as one byte is available
    termios.cc[VTIME] = 0
    return termios
}
