// The daemon's own process: keeping its Web PubSub token out of the shell's reach (even a root shell's, since a
// session's user can have sudo), reaping processes the shell leaves behind, and where the shell starts.

package daemon

import "core:log"
import "core:os"
import "core:strings"
import "core:sys/linux"
import "core:sys/posix"

PR_SET_DUMPABLE :: 4
PR_SET_CHILD_SUBREAPER :: 36

// The settings that carry secrets, scrubbed from the environment block once read.
SECRET_ENV :: []string{"WEBPUBSUB_URL"}

// Makes the daemon non-dumpable, which hands /proc/<pid>/environ, mem, and fd to root and leaves them readable only
// with CAP_SYS_PTRACE (ptrace itself needs it too). Containers don't get it by default, so not even a root shell in the
// session (sudo) can read the daemon's memory. And overwrites the token in the environment block, so it isn't sitting
// there in plain text anyway. Call after reading the settings.
protect_secrets :: proc() {
    if err := linux.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0); err != .NONE {
        log.warnf("couldn't make the daemon non-dumpable: %v", err)
    }
    // posix.environ is libc's environment block, the memory /proc/<pid>/environ shows.
    for index := 0; posix.environ != nil && posix.environ[index] != nil; index += 1 {
        entry := posix.environ[index]
        text := string(entry)
        for name in SECRET_ENV {
            if !strings.has_prefix(text, name) || !strings.has_prefix(text[len(name):], "=") {continue}
            bytes := ([^]u8)(entry)
            for position in len(name) + 1 ..< len(text) {bytes[position] = 'x'}
        }
    }
}

// Processes the shell leaves behind (e.g. a backgrounded job when it exits) become the daemon's children, so they're
// reaped here: the daemon is the container's entrypoint, with no init in front of it.
become_subreaper :: proc() {
    if err := linux.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0); err != .NONE {
        log.warnf("couldn't become a child subreaper: %v", err)
    }
}

// Reaps every child that has exited. If one of them is the shell, its status is kept in `shell_status` (pty_wait
// can't wait for it after that).
reap_children :: proc(shell: linux.Pid, shell_status: ^Maybe(u32)) {
    for {
        status: u32
        pid, err := linux.waitpid(-1, &status, {.WNOHANG}, nil)
        if err != .NONE || pid <= 0 {return}
        if pid == shell {shell_status^ = status}
    }
}

// SESSION_DIR, if set: the shell starts there (and uploads land there), created for the shell's user if it's
// missing. For images whose working directory isn't a good home, like "/".
enter_session_dir :: proc(user: Shell_User) -> bool {
    directory := os.get_env("SESSION_DIR", context.temp_allocator)
    if directory == "" {return true}
    path := strings.clone_to_cstring(directory, context.temp_allocator)
    if err := linux.mkdir(path, {.IRUSR, .IWUSR, .IXUSR, .IRGRP, .IXGRP, .IROTH, .IXOTH}); err != .NONE && err != .EEXIST {
        log.errorf("SESSION_DIR: couldn't create %q: %v", directory, err)
        return false
    }
    if user.switch_user {linux.chown(path, user.uid, user.gid)}
    if err := linux.chdir(path); err != .NONE {
        log.errorf("SESSION_DIR: couldn't enter %q: %v", directory, err)
        return false
    }
    return true
}
