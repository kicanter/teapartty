#!/usr/bin/env bash

# Builds libghostty-vt from its pinned release source into build/libghostty/<target>. Needs Zig 0.17.x.
#   Usage: scripts/build-libghostty.sh native|wasm32   (ZIG=/path/to/zig to pick compiler)

set -euo pipefail
cd "$(dirname "$0")/.."

target="${1:-native}"
case "$target" in
# Not for this machine's CPU (Zig's default), which can have instructions the machines it runs on lack, e.g. AVX-512 on
# a build host but not on Azure Container Instances (the daemon then dies with SIGILL). x86-64-v2 (SSE4.2, 2009 on) runs
# anywhere we deploy, and libghostty's SIMD paths still pick faster instructions at run time where the CPU has them.
native)
    case "$(uname -m)" in
    x86_64) cpu=x86_64_v2 ;;
    *) cpu=baseline ;;
    esac
    zig_flags=(-Doptimize=ReleaseFast "-Dcpu=$cpu")
    ;;
wasm32) zig_flags=(-Dtarget=wasm32-freestanding -Doptimize=ReleaseSmall) ;;
*) echo "usage: $0 native|wasm32" >&2; exit 2 ;;
esac

VERSION=1.0.2
deps="$PWD/build/deps"
prefix="$PWD/build/libghostty/$target"

# Download once and check against the hashes from the release's SHA256SUMS.
mkdir -p "$deps" && cd "$deps"
for f in libghostty-vt-$VERSION.tar.gz libghostty-vt-$VERSION-deps.tar.gz; do
    # Give up on a stalled connection and retry, instead of hanging forever.
    [[ -f $f ]] || curl -sSfLO --retry 5 --retry-all-errors --connect-timeout 20 --speed-limit 10240 --speed-time 30 \
        "https://release.files.ghostty.org/libghostty-vt/$VERSION/$f"
done
# sha256sum on Linux (shasum is often left out on minimal images), shasum on macOS.
if command -v sha256sum > /dev/null; then checksum=(sha256sum -c -); else checksum=(shasum -a 256 -c -); fi
"${checksum[@]}" << EOF
1dcafa8a3357f3a6bbf4f2696e61de611400c5469518716793dfffd35f008b3e  libghostty-vt-$VERSION.tar.gz
c56156dbea82fdf71f13bf0d704cdf4393b6a04208d7f9691e0d7f60c7f9ca4d  libghostty-vt-$VERSION-deps.tar.gz
EOF
tar -xzf libghostty-vt-$VERSION.tar.gz
tar -xzf libghostty-vt-$VERSION-deps.tar.gz

# libghostty pins a specific zig version, must match.
rm -rf "$prefix"
(cd libghostty-vt-$VERSION && "${ZIG:-zig}" build --prefix "$prefix" --system ../libghostty-vt-$VERSION-deps "${zig_flags[@]}")

# Odin links foreign static lib imports into wasm modules as imports, not code, and only passes .o files to wasm-ld. So
# merge the archive into one relocatable object (unused functions are still dropped at the final link).
if [[ $target == wasm32 ]]; then
    "${ZIG:-zig}" wasm-ld -r --whole-archive "$prefix/lib/libghostty-vt.a" -o "$prefix/lib/libghostty-vt.o"
fi

echo "built $prefix"
