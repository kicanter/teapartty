# Dependencies

`teaparttyd` (the daemon) uses `core:sys/linux`, so it builds and runs on Linux only. The browser
client (`teapartty.wasm`) builds on Linux or macOS.

## Build dependencies

| | needed for | notes |
|---|---|---|
| **Odin** `dev-2026-11` | daemon, client | On Apple Silicon use the `macos-arm64` build (the `macos-amd64` one runs under Rosetta and can't link). |
| **clang** | daemon | Odin uses it as the linker driver on Linux. |
| **lld** (`wasm-ld`) | client | Odin calls `wasm-ld` for `js_wasm32`. macOS: `brew install lld`. Linux: the `lld` package. |
| **make** | both | |
| **Node (dev-only)** `>=23.6` | the local Web PubSub emulator (`webpubsub-emulator/`, dev only) | Runs the TypeScript directly (type stripping), so there is no build step. `npm install`, then `npm start`, `npm test`, `npm run check`. |
| **Docker (dev-only, optional)** | a Linux environment with everything above | `devcontainer/run.sh` builds `devcontainer/Dockerfile` (Debian, whose libcurl has WebSocket support) and opens a shell with the repo at `/src`. It publishes only the emulator port, on `127.0.0.1`. |
| **Zig** `0.17.x` | libghostty-vt 1.0.2 | libghostty-vt 1.0.2 requires Zig 0.17.x (verified with 0.17.1). The first `make` on Linux builds it into `build/libghostty/native`; `make libghostty TARGET=wasm32` builds the client's. Pass `ZIG=/path/to/zig` if 0.17 isn't the `zig` on your `PATH`. |
| **curl**, **sha256sum** (Linux) or **shasum** (macOS), **tar** | libghostty-vt | `scripts/build-libghostty.sh` downloads the 1.0.2 source and dependency tarballs and checks them against SHA-256 values pinned in the script (copied from the release's `SHA256SUMS`). The build itself runs offline from the dependency tarball. |

## Runtime dependencies

### `teaparttyd` (Linux)

| | why |
|---|---|
| `libc` (glibc) | Odin's runtime |
| `libstdc++` (with `libm.so.6`, `libgcc_s.so.1`) | libghostty's SIMD paths (simdutf, highway) |
| `/bin/bash` | the shell run on the PTY |

### `teapartty.wasm`

A browser with WebAssembly and WebGL2.
