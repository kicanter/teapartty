# teapartty

A shared terminal in the browser: the host's shell runs on a PTY in `teaparttyd`, and everyone in the session sees the
same screen through Azure Web PubSub. One person types at a time. The host decides who has control and may reclaim
control at any given moment.

- `src/daemon` is `teaparttyd`, the session daemon (Linux only): a shell on a PTY, libghostty as its terminal, and Web
PubSub for output, snapshots, and control.
- `src/client` is `teapartty.wasm`, the browser client: the session protocol and a libghostty terminal rebuilt
  from snapshots and output. Each frame it packs the visible cells from libghostty's render state for the page to
  draw, and it encodes key presses with libghostty's key encoder.
- `src/libteapartty` is the protocol shared by both (and other common code).
- `api/` is the control plane in Go, run by Azure Functions: sessions (create, join, end, prepared ahead of time),
  Web PubSub's connection events, importing images of a host's own, the budget pause, and cleanup.
- `web/` is the web page around the client (`shell.ts` owns sign-in, the API calls, the WebSocket, and the DOM,
  `renderer.ts` draws the terminal with WebGL2) and a local stand-in for Static Web Apps.
- `webpubsub-emulator/` is a local emulator for Azure Web PubSub.
- `sandbox/` is the session image and its language variants (`sandbox/toolchains/`), `infra/` the Terraform for
  Azure.
- `demo/` has files to start a demo session with (see `demo/README.md`).
- `tests/` has end-to-end tests: the daemon over the emulator, `--local` mode, and the page in Chromium against the
  whole local stack.

## Features

- Sign in with Microsoft or GitHub and create a session. The lobby lists your open sessions, hosted or joined, to go
  back to. It starts a session in the background as soon as it opens (with the image you picked last), so "New
  session" usually opens one that's already running.
- Pick the session's image: base (the shell and common tools), a language image (Python, Node.js and TypeScript, Bun
  and TypeScript, Go, Rust, Java, C++, C, Odin, Zig, Swift, OCaml: each an official release, and only the toolchain),
  or any public Linux x86-64 image of your own, like `python:3.13` or `ghcr.io/owner/image:tag`. Your own image is
  copied into our registry first (a minute or two the first time), and the shell starts in `/workspace` as the
  image's user.
- The shell's user has sudo, so a session can install whatever else it needs. The daemon's Web PubSub token stays out
  of reach anyway, even as root.
- Its link is the way in, and the session is invite-only until
  the host shares it: the Share panel invites people by name (picking which sign-in they use) or turns on link
  sharing, so anyone signed in who has the link can join. Someone who isn't let in is told which name to give the
  host.
- One person types at a time. The host gives control to anyone and reclaims it at any moment, and control comes back
  to the host when the controller leaves. Members raise a hand to ask for it, and giving them control lowers it.
- The member list shows who's online and whose hand is up, live. The host can remove a member, which disconnects
  them and keeps them out.
- If the host leaves, everyone sees a banner and the session ends after 10 minutes unless the host comes back. When a
  session ends, for whatever reason (the host ended it, the shell exited, it ran 4 hours, the host stayed away),
  everyone's page says so at once.
- Everyone's mouse pointer shows over the terminal in their color, with their name, replaying the path it took so it
  moves smoothly between updates. Your own avatar comes first, apart from the others. The text cursor is the
  controller's color.
- The host's window sets the terminal's size. A guest with a narrower window sees it zoomed out to fit.
- The terminal is drawn with WebGL2, redrawing only the rows that changed, with an invisible copy of the text over it
  so selecting, copying, and screen readers still work. Box drawing, block, and Powerline characters are drawn to fill
  their cells, and underlines can be single, double, curly, dotted, or dashed. The wheel scrolls through your own view of the history, and typing comes back to the bottom.
  Without WebGL2, or with `?renderer=html` on the session's link, the page shows libghostty's HTML instead.
- Keys follow the program's modes (application cursor keys, keypad mode, the Kitty keyboard protocol), through
  libghostty's key encoder.
- The host can start a session with files (picked or dropped in the lobby, uploaded once the shell is up) and upload
  files or whole folders during it (the Upload button, or drop them on the terminal) into the shell's starting
  directory. Folders like `.git`, `node_modules`, and `build` are skipped, one upload takes up to 200 files
  and 20 MB (512 KiB a file, sent 10 a second, after asking), and the daemon holds a session to 20 uploads a second
  and 1000 files and 50 MB in all.
- The host can download a file or a folder (as a `.tar.gz`) out of the session with the Download button, up to 10 MB.
  The daemon reads it as the shell's user, so it can't hand out anything the shell couldn't read.
- A dropped connection reconnects and catches up on what it missed.
- The session image comes with zsh, curl, fzf, git, htop, jq, less, nano, ripgrep, vim, and sudo. The prompt is
  `name@teapartty-<session> dir %`, with the host's name.
- If the month's Azure budget runs out, teapartty pauses: open sessions end, new ones can't start, and the lobby says
  why. An admin (a Static Web Apps role) resumes it from the lobby.

See `DEPENDENCIES.md` for what to install. The dev container has all needed dependencies. You may also run
`dependencies.sh` (Linux-only) to install required deps for building.

## Build and test

```sh
devcontainer/run.sh            # a shell in the Linux dev container, binds project repo to /src for dev/testing purposes
make dev web                   # daemon, client, api, and page into build/
(cd api && go test ./...)      # the control plane's unit tests
(cd tests && npm ci && npm test)   # the tests run bash (always installed), TEST_SHELL=zsh to use zsh
```

The image tests need Docker, so they run on the host rather than in the dev container (Node.js 24 or newer):

```sh
sandbox/build.sh                                          # the base image, as teapartty-session:dev
(cd tests && SESSION_IMAGE=teapartty-session:dev node --test image.test.ts)   # sudo, the token, images of your own
for language in python node go; do TOOLCHAIN=$language sandbox/build.sh teapartty-session:$language; done
(cd tests && TOOLCHAIN_IMAGES=teapartty-session TOOLCHAINS="python node go" node --test toolchains.test.ts)
```

`tests/load.ts` is a load test: one session with many viewers (`node load.ts single --viewers 500`), or many small
sessions at once (`node load.ts many --sessions 100 --users 3-5`). It times joining, keystrokes reaching every screen,
and a burst of output, locally (in the dev container, after `make dev`) or against Azure (`--azure`, see the top of the
file and infra/README.md).

libghostty-vt builds for x86-64-v2 (`scripts/build-libghostty.sh`), not the build machine's CPU, so a daemon built on a
machine with AVX-512 still runs on Azure's hosts.

## Local demo

```sh
devcontainer/run.sh make demo
```

This runs the emulator (port 8080), the control plane in local mode (8082, loopback only), and the page (8081). Open
http://127.0.0.1:8081, sign in with any name (a dev sign-in with no password, so it only listens on loopback), and
create a session. To emulate more users, open the session's link where your first sign-in's cookie isn't, and sign in
with other names:
- http://localhost:8081 instead of http://127.0.0.1:8081 (cookies are per host name, so that's a second user)
- another browser profile or another browser
- a private window, but only one: all of a browser's private windows share their cookies

Each local session's shell starts in its own temporary directory, which is where uploads go, deleted when the session
ends. The shared shell is zsh, or whatever `SESSION_SHELL` names (e.g. `SESSION_SHELL=bash make demo`). The
dev container installs only that shell e.g. `SESSION_SHELL=nushell devcontainer/run.sh make demo` builds it with nushell
instead of zsh.

Typing `exit` in the shell ends the session too.

The emulator logs every protocol message, but summarizes runs of keystrokes, output, and pointer moves into one line
each. `LOG=debug` logs each of them.

From another machine, tunnel both ports and open the same URLs:

```sh
ssh -L 8080:127.0.0.1:8080 -L 8081:127.0.0.1:8081 <host>
```

On a network that blocks Go's module proxy (proxy.golang.org), set `GOPROXY=direct` (run.sh passes it into the dev
container). Go then fetches modules from their source and still checks them against its checksum database.

## Deploying

`infra/README.md` has the steps: Terraform creates the Azure resources, then `sandbox/publish.sh` publishes the
session images, and `scripts/deploy.sh` deploys the control plane and the page.
