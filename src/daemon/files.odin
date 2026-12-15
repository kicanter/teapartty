// Files the host uploads into the session (seeded files), written into the directory the shell started in.

package daemon

import "core:strings"
import "core:sys/linux"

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
