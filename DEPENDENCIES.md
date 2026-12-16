# Dependencies

`teaparttyd` (the daemon) uses `core:sys/linux`, so it builds and runs on Linux only. The browser
client (`teapartty.wasm`) builds on Linux or macOS.

On Linux, `scripts/dependencies.sh` checks everything below and, after asking, installs what's missing: system
packages with apt, pacman, or dnf, and the pinned Odin, Zig, and Node into `~/.local/share` (linked from
`~/.local/bin`). Then it installs the Node packages. `--check` only reports, `--yes` skips the question.

## Build dependencies

| | needed for | notes |
|---|---|---|
| **Odin** `dev-2026-11` | daemon, client | On Apple Silicon use the `macos-arm64` build (the `macos-amd64` one runs under Rosetta and can't link). |
| **clang** | daemon | Odin uses it as the linker driver on Linux. |
| **lld** (`wasm-ld`) | client | Odin calls `wasm-ld` for `js_wasm32`. macOS: `brew install lld`. Linux: the `lld` package. |
| **make** | both | |
| **Node** `>=23.6` | the client page (`web/`), the local Web PubSub emulator (`webpubsub-emulator/`, dev only), the tests (`tests/`) | `make web` compiles `web/shell.ts` with TypeScript into `build/web/`. The emulator, `web/serve.ts`, and the tests run their TypeScript directly (type stripping). |
| **Docker (dev-only, optional)** | a Linux environment with everything above | `devcontainer/run.sh` builds `devcontainer/Dockerfile` (Debian, whose libcurl has WebSocket support) and opens a shell with the repo at `/src`. It publishes only the emulator and page ports, on `127.0.0.1`. |
| **Chromium (dev-only)** | the browser tests (`tests/browser.test.ts`, through puppeteer-core) | Debian's `chromium` package, in the dev container. `CHROMIUM=/path/to/chromium` to use another. |
| **Go** `>=1.26` | the control plane (`api/`) | `make api` builds it, `make api-package` builds the zip for Azure Functions. On networks that block proxy.golang.org, set `GOPROXY=direct`. |
| **Zig** `0.17.x` | libghostty-vt 1.0.2 | libghostty-vt 1.0.2 requires Zig 0.17.x (verified with 0.17.1). The first `make` builds it into `build/libghostty/native` (daemon) and `build/libghostty/wasm32` (client, merged into one object with Zig's `wasm-ld` because Odin links only `.o` files into wasm). Pass `ZIG=/path/to/zig` if 0.17 isn't the `zig` on your `PATH`. |
| **curl**, **sha256sum** (Linux) or **shasum** (macOS), **tar** | libghostty-vt | `scripts/build-libghostty.sh` downloads the 1.0.2 source and dependency tarballs and checks them against SHA-256 values pinned in the script (copied from the release's `SHA256SUMS`). The build itself runs offline from the dependency tarball. |

## Runtime dependencies

### `teaparttyd` (Linux)

| | why |
|---|---|
| `libc` (glibc) | Odin's runtime |
| `libstdc++` (with `libm.so.6`, `libgcc_s.so.1`) | libghostty's SIMD paths (simdutf, highway) |
| `zsh`, or the shell named by `SESSION_SHELL` | the shell run on the PTY (started as a login shell) |

### `teapartty.wasm`

A browser with WebAssembly. The WebGL renderer needs WebGL2, without it the page shows HTML instead.
