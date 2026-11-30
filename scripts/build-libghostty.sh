#!/usr/bin/env bash

# Builds libghostty-vt from its pinned release source into build/libghostty/<target>. Needs Zig 0.17.x.
#   Usage: scripts/build-libghostty.sh native|wasm32   (ZIG=/path/to/zig to pick compiler)

set -euo pipefail
cd "$(dirname "$0")/.."

target="${1:-native}"
case "$target" in
native) zig_flags=(-Doptimize=ReleaseFast) ;;
wasm32) zig_flags=(-Dtarget=wasm32-freestanding -Doptimize=ReleaseSmall) ;;
*) echo "usage: $0 native|wasm32" >&2; exit 2 ;;
esac

VERSION=1.0.2
deps="$PWD/build/deps"
prefix="$PWD/build/libghostty/$target"

# Download once and check against the hashes from the release's SHA256SUMS.
mkdir -p "$deps" && cd "$deps"
for f in libghostty-vt-$VERSION.tar.gz libghostty-vt-$VERSION-deps.tar.gz; do
    [[ -f $f ]] || curl -sSfLO "https://release.files.ghostty.org/libghostty-vt/$VERSION/$f"
done
shasum -a 256 -c - << EOF # checksum
1dcafa8a3357f3a6bbf4f2696e61de611400c5469518716793dfffd35f008b3e  libghostty-vt-$VERSION.tar.gz
c56156dbea82fdf71f13bf0d704cdf4393b6a04208d7f9691e0d7f60c7f9ca4d  libghostty-vt-$VERSION-deps.tar.gz
EOF
tar -xzf libghostty-vt-$VERSION.tar.gz
tar -xzf libghostty-vt-$VERSION-deps.tar.gz

# Zig itself refuses to build if its version doesn't match the one libghostty-vt pins.
rm -rf "$prefix"
(cd libghostty-vt-$VERSION && "${ZIG:-zig}" build --prefix "$prefix" --system ../libghostty-vt-$VERSION-deps "${zig_flags[@]}")

# libghostty-vt bundles Zig's compiler_rt.o, which defines some of the same compiler-rt functions
# (128-bit integer and f16 helpers) as Odin's runtime, so linking both fails with duplicate symbols.
# Make just those symbols local to compiler_rt.o: libghostty-vt then uses Odin's copies, and the
# rest of compiler_rt.o (e.g. the f128 helpers) stays available.
# TODO: ELF (Linux) and wasm32 need the same thing; do it when we first link those.
if [[ $target == native && $(uname -s) == Darwin ]]; then
    cd "$(mktemp -d)"
    ar x "$prefix/lib/libghostty-vt.a" compiler_rt.o
    grep -rhoE 'link_name="__[a-z0-9_]+"' "$(odin root)/base/runtime" | sed 's/link_name="/_/; s/"//' | sort -u > odin
    nm -gjU compiler_rt.o | sort | comm -12 - odin > hide # Mach-O names have an extra leading `_`
    nmedit -R hide compiler_rt.o
    ar r "$prefix/lib/libghostty-vt.a" compiler_rt.o 2> /dev/null
    ranlib "$prefix/lib/libghostty-vt.a"
fi
echo "built $prefix"
