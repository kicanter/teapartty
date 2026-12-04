package main

import (
	"context"
	"log/slog"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
)

// What a sandbox runs with: the daemon's configuration.
type sandboxConfig struct {
	webPubSubURL string // carries the daemon's access token
	sessionID    string
	hostUserID   string // scoped
}

type sandboxInfo struct {
	sessionID string
	created   time.Time
	finished  bool // the daemon exited (the shell ended)
}

// Where sessions' daemons run: a Container Instances group each in Azure, a local process each in local dev.
type sandboxes interface {
	start(ctx context.Context, config sandboxConfig) error
	stop(ctx context.Context, sessionID string) error
	list(ctx context.Context) ([]sandboxInfo, error)
}

// Runs each session's teaparttyd as a local process, for local dev and tests.
type localSandboxes struct {
	daemon string
	mutex  sync.Mutex
	run    map[string]*localSandbox
}

type localSandbox struct {
	command  *exec.Cmd
	created  time.Time
	finished bool
}

func newLocalSandboxes(daemon string) *localSandboxes {
	return &localSandboxes{daemon: daemon, run: map[string]*localSandbox{}}
}

func (l *localSandboxes) start(ctx context.Context, config sandboxConfig) error {
	command := exec.Command(l.daemon)
	// The daemon's own settings, plus our environment (PATH, HOME, the shell's config) for the shell it starts.
	command.Env = append(os.Environ(),
		"WEBPUBSUB_URL="+config.webPubSubURL, "SESSION_ID="+config.sessionID, "HOST_USER_ID="+config.hostUserID)
	command.Stdout = prefixWriter("[daemon " + config.sessionID + "] ")
	command.Stderr = command.Stdout
	command.SysProcAttr = daemonProcessAttributes()
	if err := command.Start(); err != nil {
		return err
	}
	sandbox := &localSandbox{command: command, created: time.Now()}
	l.mutex.Lock()
	l.run[config.sessionID] = sandbox
	l.mutex.Unlock()
	go func() {
		err := command.Wait()
		slog.Info("local daemon exited", "session", config.sessionID, "result", err)
		l.mutex.Lock()
		sandbox.finished = true
		l.mutex.Unlock()
	}()
	return nil
}

func (l *localSandboxes) stop(ctx context.Context, sessionID string) error {
	l.mutex.Lock()
	sandbox, exists := l.run[sessionID]
	delete(l.run, sessionID)
	l.mutex.Unlock()
	// The daemon exiting closes its PTY, which hangs up the shell.
	if exists && !sandbox.finished {
		sandbox.command.Process.Signal(syscall.SIGTERM)
	}
	return nil
}

func (l *localSandboxes) list(ctx context.Context) ([]sandboxInfo, error) {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	var infos []sandboxInfo
	for id, sandbox := range l.run {
		infos = append(infos, sandboxInfo{sessionID: id, created: sandbox.created, finished: sandbox.finished})
	}
	return infos, nil
}

// Writes each line it's given to stderr with a prefix, so local daemons' logs say which session they're from.
type prefixWriter string

func (prefix prefixWriter) Write(data []byte) (int, error) {
	for _, line := range strings.SplitAfter(string(data), "\n") {
		if line != "" {
			os.Stderr.WriteString(string(prefix) + line)
		}
	}
	return len(data), nil
}
