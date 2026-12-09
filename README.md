# teapartty

A shared terminal in the browser: the host's shell runs on a PTY in `teaparttyd`, and everyone in the session sees the
same screen through Azure Web PubSub. One person types at a time. The host decides who has control and may reclaim
control at any given moment.

- `src/daemon` is `teaparttyd`, the session daemon (Linux only): a shell on a PTY, libghostty as its terminal, and Web
PubSub for output, snapshots, and control.
- `src/client` is `teapartty.wasm`, the browser client: the session protocol and a libghostty terminal rebuilt
  from snapshots and output, rendered with libghostty's HTML formatter.
- `src/libteapartty` is the protocol shared by both (and other common code).
- `api/` is the control plane in Go, run by Azure Functions: sessions (create, join, end), Web PubSub's connection
  events, and cleanup.
- `web/` is the web page around the client (`shell.ts` owns sign-in, the API calls, the WebSocket, and the DOM) and a
  local stand-in for Static Web Apps.
- `webpubsub-emulator/` is a local emulator for Azure Web PubSub.
- `sandbox/` is the session image, `infra/` the Terraform for Azure.
- `tests/` has end-to-end tests: the daemon over the emulator, `--local` mode, and the page in Chromium against the
  whole local stack.

See `DEPENDENCIES.md` for what to install. The dev container has all needed dependencies. You may also run
`dependencies.sh` (Linux-only) to install required deps for building.

## Build and test

```sh
devcontainer/run.sh            # a shell in the Linux dev container, binds project repo to /src for dev/testing purposes
make dev web                   # daemon, client, api, and page into build/
(cd api && go test ./...)      # the control plane's unit tests
(cd tests && npm ci && npm test)   # the tests run bash (always installed), TEST_SHELL=zsh to use zsh
```

## Local demo

```sh
devcontainer/run.sh make demo
```

This runs the emulator (port 8080), the control plane in local mode (8082, loopback only), and the page (8081). Open
http://127.0.0.1:8081, sign in with any name (a dev sign-in with no password, so it only listens on loopback), and
create a session. To emulate more users, open the session's link in other browser profiles or private windows and
sign in with other names. The host's window sets the terminal size, and the host can give and reclaim control and end
the session. The shared shell is zsh, or whatever `SESSION_SHELL` names (e.g. `SESSION_SHELL=bash make demo`). The
dev container installs only that shell e.g. `SESSION_SHELL=nushell devcontainer/run.sh make demo` builds it with nushell
instead of zsh.

Typing `exit` in the shell ends the session too.

From another machine, tunnel both ports and open the same URLs:

```sh
ssh -L 8080:127.0.0.1:8080 -L 8081:127.0.0.1:8081 <host>
```

On a network that blocks Go's module proxy (proxy.golang.org), set `GOPROXY=direct` (run.sh passes it into the dev
container). Go then fetches modules from their source and still checks them against its checksum database.

## Deploying

`infra/README.md` has the steps: Terraform creates the Azure resources, then `sandbox/build.sh` and `sandbox/push.sh`
publish the session image, and `scripts/deploy.sh` deploys the control plane and the page.
