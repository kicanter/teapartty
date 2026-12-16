package main

import (
	"context"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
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
	hostName     string // for the shell's prompt, see promptName
	image        string // what normalizeImage gives (images.go): a prebuilt image's name, or a reference
	ownImage     bool   // an image of the host's own, by reference
}

// The host's name as the shell's prompt shows it: their GitHub login or the start of their email address, lowercased,
// only letters, digits, '.', '_' and '-', at most 32 long. "host" when nothing's left.
func promptName(name string) string {
	name, _, _ = strings.Cut(strings.ToLower(name), "@")
	var kept strings.Builder
	for _, character := range name {
		if kept.Len() >= 32 {
			break
		}
		if character >= 'a' && character <= 'z' || character >= '0' && character <= '9' || strings.ContainsRune("._-", character) {
			kept.WriteRune(character)
		}
	}
	if kept.Len() == 0 {
		return "host"
	}
	return kept.String()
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
	command   *exec.Cmd
	directory string // the session's scratch directory, where the shell starts and uploads go
	created   time.Time
	finished  bool
}

func newLocalSandboxes(daemon string) *localSandboxes {
	// Absolute, since each daemon starts in its own directory.
	if absolute, err := filepath.Abs(daemon); err == nil {
		daemon = absolute
	}
	return &localSandboxes{daemon: daemon, run: map[string]*localSandbox{}}
}

// The image is ignored: local daemons run with the tools on this machine.
func (l *localSandboxes) start(ctx context.Context, config sandboxConfig) error {
	// Each session starts in its own scratch directory, so its shell and uploaded files don't land in yours.
	directory, err := os.MkdirTemp("", "teapartty-session-"+config.sessionID+"-")
	if err != nil {
		return err
	}
	command := exec.Command(l.daemon)
	command.Dir = directory
	// The daemon's own settings, plus our environment (PATH, HOME, the shell's config) for the shell it starts.
	command.Env = append(os.Environ(),
		"WEBPUBSUB_URL="+config.webPubSubURL, "SESSION_ID="+config.sessionID, "HOST_USER_ID="+config.hostUserID,
		"HOST_NAME="+config.hostName)
	command.Stdout = prefixWriter("[daemon " + config.sessionID + "] ")
	command.Stderr = command.Stdout
	command.SysProcAttr = daemonProcessAttributes()
	if err := command.Start(); err != nil {
		os.RemoveAll(directory)
		return err
	}
	sandbox := &localSandbox{command: command, directory: directory, created: time.Now()}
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
	if !exists {
		return nil
	}
	// The daemon exiting closes its PTY, which hangs up the shell.
	if !sandbox.finished {
		sandbox.command.Process.Signal(syscall.SIGTERM)
	}
	os.RemoveAll(sandbox.directory)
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
