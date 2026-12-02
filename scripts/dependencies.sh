#!/usr/bin/env bash

# Checks that this Linux machine has everything to build, test, and run teapartty (see DEPENDENCIES.md), then installs
# the Node packages for web/, tests/, and webpubsub-emulator/. It never installs system packages, for anything missing
# it prints what to install. The dev container (devcontainer/run.sh) has all needed deps already.
#   Usage: scripts/dependencies.sh

set -euo pipefail
cd "$(dirname "$0")/.."

if [[ $(uname -s) != Linux ]]; then
    echo "error: teaparttyd builds and runs on Linux only; on other systems use devcontainer/run.sh" >&2
    exit 1
fi

# Versions pinned in devcontainer/Dockerfile, which also has the download URLs and SHA-256s.
ODIN_VERSION=dev-2026-11
ZIG_VERSION=0.17
NODE_MIN_MAJOR=23
NODE_MIN_MINOR=6

if command -v apt-get > /dev/null; then
    package_manager=apt
elif command -v pacman > /dev/null; then
    package_manager=pacman
elif command -v dnf > /dev/null; then
    package_manager=dnf
else
    package_manager=unknown
fi

# The install hint for a system package, by package manager.
install_hint() {
    local apt_name=$1 pacman_name=$2 dnf_name=$3
    case $package_manager in
    apt) echo "sudo apt-get install $apt_name" ;;
    pacman) echo "sudo pacman -S $pacman_name" ;;
    dnf) echo "sudo dnf install $dnf_name" ;;
    *) echo "install $apt_name (Debian name) with your package manager" ;;
    esac
}

missing=0
pass() { printf '  ok       %-12s %s\n' "$1" "$2"; }
fail() {
    printf '  MISSING  %-12s %s\n' "$1" "$2"
    printf '           %-12s -> %s\n' "" "$3"
    missing=$((missing + 1))
}
optional() { printf '  optional %-12s %s\n' "$1" "$2"; printf '           %-12s -> %s\n' "" "$3"; }

echo "Build and run:"

if command -v odin > /dev/null; then
    odin_version=$(odin version | awk '{print $3}')
    if [[ $odin_version == "$ODIN_VERSION"* ]]; then
        pass odin "$odin_version"
    else
        fail odin "found $odin_version, need $ODIN_VERSION" "download odin-linux-*-${ODIN_VERSION}a from github.com/odin-lang/Odin/releases"
    fi
else
    fail odin "not found" "download odin-linux-*-${ODIN_VERSION}a from github.com/odin-lang/Odin/releases"
fi

if command -v "${ZIG:-zig}" > /dev/null; then
    zig_version=$("${ZIG:-zig}" version)
    if [[ $zig_version == "$ZIG_VERSION".* ]]; then
        pass zig "$zig_version (only to build libghostty-vt)"
    else
        fail zig "found $zig_version, libghostty-vt 1.0.2 needs $ZIG_VERSION.x" "download zig $ZIG_VERSION.x from ziglang.org/download (or set ZIG=/path/to/zig)"
    fi
else
    fail zig "not found" "download zig $ZIG_VERSION.x from ziglang.org/download (or set ZIG=/path/to/zig)"
fi

if command -v clang > /dev/null; then
    pass clang "$(clang --version | head -1)"
else
    fail clang "not found (Odin's linker driver)" "$(install_hint clang clang clang)"
fi

if command -v wasm-ld > /dev/null; then
    pass wasm-ld "$(wasm-ld --version | head -1)"
else
    fail wasm-ld "not found (links teapartty.wasm)" "$(install_hint lld lld lld)"
fi

# teaparttyd links the system libcurl and uses its WebSocket API, which older builds leave out.
if command -v curl-config > /dev/null; then
    if curl-config --protocols | grep -qx WS; then
        pass libcurl "$(curl-config --version), with WebSockets"
    else
        fail libcurl "$(curl-config --version) has no WebSocket support" "a libcurl >= 8.11 built with WebSockets, or use devcontainer/run.sh"
    fi
else
    fail libcurl "development files not found (curl-config)" "$(install_hint libcurl4-openssl-dev curl libcurl-devel)"
fi

for tool in make curl tar sha256sum bash; do
    if command -v $tool > /dev/null; then
        pass $tool "$(command -v $tool)"
    else
        fail $tool "not found" "$(install_hint $tool $tool $tool)"
    fi
done

if command -v node > /dev/null; then
    node_version=$(node --version)
    IFS=. read -r node_major node_minor _ <<< "${node_version#v}"
    if ((node_major > NODE_MIN_MAJOR || (node_major == NODE_MIN_MAJOR && node_minor >= NODE_MIN_MINOR))); then
        pass node "$node_version"
    else
        fail node "found $node_version, need >= $NODE_MIN_MAJOR.$NODE_MIN_MINOR (runs TypeScript directly)" "download Node from nodejs.org"
    fi
else
    fail node "not found" "download Node >= $NODE_MIN_MAJOR.$NODE_MIN_MINOR from nodejs.org"
fi

echo "Tests only:"

chromium=${CHROMIUM:-/usr/bin/chromium}
if [[ -x $chromium ]]; then
    pass chromium "$chromium (browser tests)"
else
    optional chromium "not at $chromium; only the browser tests need it" "$(install_hint chromium chromium chromium), or set CHROMIUM=/path/to/chrome"
fi

if ((missing > 0)); then
    echo
    echo "$missing missing; fix those and run this again. Or use devcontainer/run.sh, which has everything." >&2
    exit 1
fi

echo
echo "Installing Node packages:"
for dir in web tests webpubsub-emulator; do
    echo "  $dir"
    (cd "$dir" && npm ci --silent)
done
echo
echo "All set: make dev web, then make demo or (cd tests && npm test)."
