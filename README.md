# teapartty

A shared terminal in the browser: the host's shell runs on a PTY in `teaparttyd`, and everyone in the session sees the
same screen through Azure Web PubSub. One person types at a time. The host decides who has control and may reclaim
control at any given moment.

- `src/daemon` is `teaparttyd`, the session daemon (Linux only): a shell on a PTY, libghostty as its terminal, and Web
PubSub for output, snapshots, and control.
- `src/client` is `teapartty.wasm`, the browser client: the session protocol and a libghostty terminal rebuilt
  from snapshots and output, rendered with libghostty's HTML formatter.
- `src/libteapartty` is the protocol shared by both (and other common code).
- `web/` is the web page around the client (`shell.ts` owns the WebSocket and the DOM) and a static server for dev.
- `webpubsub-emulator/` is a local emulator for Azure Web PubSub (and the one Azure Functions job we need).
- `tests/` has end-to-end tests: the daemon over the emulator, `--local` mode, and the client in Chromium.

See `DEPENDENCIES.md` for what to install. The dev container has all needed dependencies. You may also run
`dependencies.sh` (Linux-only) to install required deps for building.

## Build and test

```sh
devcontainer/run.sh            # a shell in the Linux dev container, binds project repo to /src for dev/testing purposes
make dev web                   # daemon, client, and page into build/
(cd tests && npm ci && npm test)   # the tests run bash (always installed), TEST_SHELL=zsh to use zsh
```

## Local demo

```sh
devcontainer/run.sh make demo
```

This starts the emulator (port 8080), the page server (8081), and `teaparttyd` for session `demo` hosted by `kieran`,
and prints the page URLs. Open the host URL and another one for every user you want to emulate (with any `user=`) in
separate tabs. The `user` parameter is who you are. The host's window sets the terminal size and the host can give and
reclaim control. The shared shell is zsh, or whatever `SESSION_SHELL` names (e.g. `SESSION_SHELL=bash make demo`). The
dev container installs only that shell e.g. `SESSION_SHELL=nushell devcontainer/run.sh make demo` builds it with nushell
instead of zsh.

Typing `exit` in the shell ends the session.

From another machine, tunnel both ports and open the same URLs:

```sh
ssh -L 8080:127.0.0.1:8080 -L 8081:127.0.0.1:8081 <host>
```
