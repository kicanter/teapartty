// Files the host uploads into the session (seeded files), written into the directory the shell started in, and files
// or folders the host downloads out of it.

package daemon

import "core:strings"
import "core:sys/linux"
import "core:time"

import lib "src:libteapartty"

MAX_UPLOAD_PATH :: 1024
MAX_UPLOAD_DEPTH :: 16

// A path relative to the shell's starting directory that stays inside it: no leading /, no empty, . or .. parts.
valid_upload_path :: proc(path: string) -> bool {
    if path == "" || len(path) > MAX_UPLOAD_PATH || strings.has_prefix(path, "/") || strings.contains_rune(path, 0) {
        return false
    }
    parts := strings.split(path, "/", context.temp_allocator)
    if len(parts) > MAX_UPLOAD_DEPTH {return false}
    for part in parts {
        if part == "" || part == "." || part == ".." || len(part) > 255 {return false}
    }
    return true
}

// Writes `data` to `path` (creating parent directories) in a child process running as the shell's user. The daemon
// runs as root in the session image, so writing as itself would let the shell plant a symlink and have the daemon
// overwrite anything. As the shell's user, a symlink can only lead somewhere the shell could write anyway. The file
// itself is never a symlink (O_NOFOLLOW).
write_upload :: proc(path: string, data: []u8, user: Shell_User) -> bool {
    // Everything the child needs, prepared before the fork.
    target := strings.clone_to_cstring(path, context.temp_allocator)
    directories: [dynamic]cstring
    directories.allocator = context.temp_allocator
    for index := strings.index_byte(path, '/'); index >= 0; {
        append(&directories, strings.clone_to_cstring(path[:index], context.temp_allocator))
        next := strings.index_byte(path[index + 1:], '/')
        index = -1 if next < 0 else index + 1 + next
    }

    pid, err := linux.fork()
    if err != nil {return false}
    if pid == 0 {
        if user.switch_user {
            if linux.setgroups({}) != .NONE || linux.setgid(user.gid) != .NONE || linux.setuid(user.uid) != .NONE {
                linux.exit(1)
            }
        }
        for directory in directories {
            if result := linux.mkdir(directory, {.IRUSR, .IWUSR, .IXUSR, .IRGRP, .IXGRP, .IROTH, .IXOTH});
               result != .NONE && result != .EEXIST {
                linux.exit(1)
            }
        }
        fd, open_err := linux.open(target, {.WRONLY, .CREAT, .TRUNC, .NOFOLLOW, .CLOEXEC}, {.IRUSR, .IWUSR, .IRGRP, .IROTH})
        if open_err != .NONE {linux.exit(1)}
        remaining := data
        for len(remaining) > 0 {
            written, write_err := linux.write(fd, remaining)
            if write_err == .EINTR {continue}
            if write_err != .NONE || written <= 0 {linux.exit(1)}
            remaining = remaining[written:]
        }
        linux.exit(0)
    }
    status: u32
    linux.waitpid(pid, &status, {}, nil)
    return linux.WIFEXITED(status) && linux.WEXITSTATUS(status) == 0
}

MAX_DOWNLOAD_PATH :: 4096

Download_Result :: struct {
    data:    []u8,
    name:    string, // what to save it as
    problem: string, // empty if it worked
}

// Reads `path` (absolute, or relative to the directory the shell started in) for a Download, in a child process
// running as the shell's user, for the same reason as write_upload: as root, the daemon could read anything. A file
// comes as it is, a folder as a .tar.gz from the image's tar. At most lib.DOWNLOAD_MAX_BYTES, read for at most
// lib.DOWNLOAD_TIMEOUT_MS.
read_download :: proc(path: string, user: Shell_User, allocator := context.allocator) -> (result: Download_Result) {
    trimmed := strings.trim_right(path, "/")
    if trimmed == "" || len(path) > MAX_DOWNLOAD_PATH || strings.contains_rune(path, 0) {
        result.problem = "not a path to a file or folder"
        return
    }
    slash := strings.last_index_byte(trimmed, '/')
    base := trimmed[slash + 1:]
    parent := trimmed[:slash] if slash > 0 else ("/" if slash == 0 else ".")
    if base == "." || base == ".." {
        result.problem = "name the file or folder itself, not . or .."
        return
    }

    // Everything the child needs, prepared before the fork.
    target := strings.clone_to_cstring(trimmed, context.temp_allocator)
    tar, has_tar := find_executable("tar", context.temp_allocator)
    tar_argv := []cstring{
        strings.clone_to_cstring(tar, context.temp_allocator),
        "-czf", "-", "-C",
        strings.clone_to_cstring(parent, context.temp_allocator),
        "--", strings.clone_to_cstring(base, context.temp_allocator),
        nil,
    }
    tar_env := []cstring{"PATH=/usr/local/bin:/usr/bin:/bin", nil}

    pipe: [2]linux.Fd
    if linux.pipe2(&pipe, {.CLOEXEC}) != .NONE {
        result.problem = "couldn't read it"
        return
    }
    pid, err := linux.fork()
    if err != nil {
        linux.close(pipe[0])
        linux.close(pipe[1])
        result.problem = "couldn't read it"
        return
    }
    // The child says what it found with its first byte ('F' a file, 'D' a folder), then sends it. Exit codes: 1 can't
    // switch user, 2 can't open it, 3 neither a file nor a folder, 4 no tar.
    if pid == 0 {
        if user.switch_user {
            if linux.setgroups({}) != .NONE || linux.setgid(user.gid) != .NONE || linux.setuid(user.uid) != .NONE {
                linux.exit(1)
            }
        }
        fd, open_err := linux.open(target, {.CLOEXEC})
        if open_err != .NONE {linux.exit(2)}
        stat: linux.Stat
        if linux.fstat(fd, &stat) != .NONE {linux.exit(2)}
        if linux.S_ISDIR(stat.mode) {
            if !has_tar {linux.exit(4)}
            linux.write(pipe[1], []u8{'D'})
            linux.dup2(pipe[1], 1)
            linux.execve(tar_argv[0], raw_data(tar_argv), raw_data(tar_env))
            linux.exit(4)
        }
        if !linux.S_ISREG(stat.mode) {linux.exit(3)}
        linux.write(pipe[1], []u8{'F'})
        buffer: [64 * 1024]u8
        for {
            count, read_err := linux.read(fd, buffer[:])
            if read_err == .EINTR {continue}
            if read_err != .NONE {linux.exit(2)}
            if count == 0 {break}
            remaining := buffer[:count]
            for len(remaining) > 0 {
                written, write_err := linux.write(pipe[1], remaining)
                if write_err == .EINTR {continue}
                if write_err != .NONE || written <= 0 {linux.exit(2)}
                remaining = remaining[written:]
            }
        }
        linux.exit(0)
    }
    linux.close(pipe[1])
    defer linux.close(pipe[0])

    // Kind byte, then up to one byte past the limit, to tell "exactly the limit" from "over it".
    data := make([dynamic]u8, 0, 64 * 1024, allocator)
    started := time.tick_now()
    too_big, too_slow := false, false
    buffer: [64 * 1024]u8
    for {
        remaining_ms := lib.DOWNLOAD_TIMEOUT_MS - int(time.duration_milliseconds(time.tick_since(started)))
        if remaining_ms <= 0 {
            too_slow = true
            break
        }
        fds := [1]linux.Poll_Fd{{fd = pipe[0], events = {.IN}}}
        ready, poll_err := linux.poll(fds[:], i32(remaining_ms))
        if poll_err == .EINTR {continue}
        if poll_err != .NONE {break}
        if ready == 0 {continue}
        count, read_err := linux.read(pipe[0], buffer[:])
        if read_err == .EINTR {continue}
        if read_err != .NONE || count == 0 {break}
        append(&data, ..buffer[:count])
        if len(data) > lib.DOWNLOAD_MAX_BYTES + 1 {
            too_big = true
            break
        }
    }
    if too_big || too_slow {linux.kill(pid, .SIGKILL)}
    status: u32
    linux.waitpid(pid, &status, {}, nil)
    exit_code := int(linux.WEXITSTATUS(status)) if linux.WIFEXITED(status) else -1

    folder := len(data) > 0 && data[0] == 'D'
    switch {
    case too_big:
        result.problem = "too big (at most 10 MB)"
    case too_slow:
        result.problem = "took too long to read (at most 10 seconds)"
    case len(data) == 0 && exit_code == 2:
        result.problem = "couldn't open it (does it exist, and can the shell read it?)"
    case len(data) == 0 && exit_code == 3:
        result.problem = "not a file or folder"
    case len(data) == 0 && exit_code == 4:
        result.problem = "it's a folder, and there's no tar in this session to archive it with"
    case folder && exit_code != 0:
        // tar's exit status: 1 means a file changed while it read it (the archive is still whole), 2 is a failure.
        if exit_code != 1 {result.problem = "couldn't archive it (can the shell read everything in it?)"}
    case exit_code != 0 || len(data) == 0:
        result.problem = "couldn't read it"
    }
    if result.problem != "" {
        delete(data)
        return
    }
    result.name = strings.concatenate({base, ".tar.gz"}, allocator) if folder else strings.clone(base, allocator)
    result.data = data[1:]
    return
}
