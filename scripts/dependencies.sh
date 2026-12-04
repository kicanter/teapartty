#!/usr/bin/env bash

# Facilitates dependency installation for a new dev machine (Linux-only). It checks every dependency, shows what's
# missing and how it would install it, asks, then installs:
# - system packages with apt, pacman, or dnf (through sudo unless run as root)
# - the pinned Odin, Zig, Go, and (if the system's is missing or too old) Node, downloaded and checked against their
#   SHA-256s, into ~/.local/share/<name>-<version> with links in ~/.local/bin
# - the Node packages for web/, tests/, and webpubsub-emulator/
#
# NOTE: The dev container (devcontainer/run.sh) already has all needed deps.
#
#   Usage: scripts/dependencies.sh [--yes] [--check]
#     --yes    install without asking
#     --check  only check and report, install nothing (exits 1 if anything is missing)

set -euo pipefail
cd "$(dirname "$0")/.."

assume_yes=false
check_only=false
for argument in "$@"; do
    case $argument in
    --yes) assume_yes=true ;;
    --check) check_only=true ;;
    *) echo "usage: $0 [--yes] [--check]" >&2; exit 2 ;;
    esac
done

if [[ $(uname -s) != Linux ]]; then
    echo "error: teaparttyd builds and runs on Linux only. On other systems use devcontainer/run.sh (on Windows, from WSL2)." >&2
    exit 1
fi

# Pinned toolchains, the same as devcontainer/Dockerfile. SHA-256s are from each project's release data.
ODIN_RELEASE=dev-2026-11a
ODIN_VERSION=dev-2026-11 # what `odin version` reports
ZIG_RELEASE=0.17.1
ZIG_VERSION=0.17 # libghostty-vt 1.0.2 needs 0.17.x
NODE_RELEASE=v24.23.0
NODE_MIN_MAJOR=23
NODE_MIN_MINOR=6
GO_RELEASE=1.27.4
GO_MIN_MINOR=26 # go.mod in api/ needs Go >= 1.26

case $(uname -m) in
x86_64)
    odin_asset=odin-linux-amd64-$ODIN_RELEASE.tar.gz
    odin_sha=65c9f6e97d6f8a30930e151f270ce5aeaa98fe8b2ba49fe067394e2af04f7618
    zig_asset=zig-x86_64-linux-$ZIG_RELEASE.tar.xz
    zig_sha=3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a
    node_asset=node-$NODE_RELEASE-linux-x64.tar.xz
    node_sha=2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369
    go_asset=go$GO_RELEASE.linux-amd64.tar.gz
    go_sha=7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840
    ;;
aarch64)
    odin_asset=odin-linux-arm64-$ODIN_RELEASE.tar.gz
    odin_sha=5bdba22447ea46a99765235e401c2ad83930f967f987aab1531ed76c3aa7ea3b
    zig_asset=zig-aarch64-linux-$ZIG_RELEASE.tar.xz
    zig_sha=a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795
    node_asset=node-$NODE_RELEASE-linux-arm64.tar.xz
    node_sha=2887a787e600588c0bac69748f8544b5627aff1e6957634225e6f59940297d7b
    go_asset=go$GO_RELEASE.linux-arm64.tar.gz
    go_sha=3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92
    ;;
*)
    echo "error: no pinned toolchains for $(uname -m)" >&2
    exit 1
    ;;
esac
odin_url=https://github.com/odin-lang/Odin/releases/download/$ODIN_RELEASE/$odin_asset
zig_url=https://ziglang.org/download/$ZIG_RELEASE/$zig_asset
node_url=https://nodejs.org/dist/$NODE_RELEASE/$node_asset
go_url=https://go.dev/dl/$go_asset

SHARE_DIR=${XDG_DATA_HOME:-$HOME/.local/share}
BIN_DIR=$HOME/.local/bin
# Toolchains installed earlier by this script count, even before ~/.local/bin is on PATH.
original_path=$PATH
PATH=$BIN_DIR:$PATH

if command -v apt-get > /dev/null; then
    package_manager=apt
elif command -v pacman > /dev/null; then
    package_manager=pacman
elif command -v dnf > /dev/null; then
    package_manager=dnf
else
    package_manager=unknown
fi

# The package that provides something, for this machine's package manager: package_for <apt> <pacman> <dnf>
package_for() {
    case $package_manager in
    apt) echo "$1" ;;
    pacman) echo "$2" ;;
    dnf) echo "$3" ;;
    *) echo "$1" ;;
    esac
}

# --- checks ---

packages=()          # system packages to install
optional_packages=() # installed if available (Chromium isn't packaged everywhere)
toolchains=()        # odin, zig, node: downloaded
problems=()          # missing things no install here can fix
swap_libcurl=false   # replace libcurl-minimal (no WebSockets) with libcurl, on dnf

add_package() {
    local package
    for package in "$@"; do
        [[ " ${packages[*]-} " == *" $package "* ]] || packages+=("$package")
    done
}

report() { printf '  %-8s %-10s %s\n' "$1" "$2" "$3"; }

check_all() {
    packages=() optional_packages=() toolchains=() problems=() swap_libcurl=false

    if command -v odin > /dev/null && [[ $(odin version | awk '{print $3}') == "$ODIN_VERSION"* ]]; then
        report ok odin "$(odin version | awk '{print $3}')"
    else
        report missing odin "need $ODIN_VERSION$(command -v odin > /dev/null && echo ", found $(odin version | awk '{print $3}')")"
        toolchains+=(odin)
    fi

    if command -v "${ZIG:-zig}" > /dev/null && [[ $("${ZIG:-zig}" version) == "$ZIG_VERSION".* ]]; then
        report ok zig "$("${ZIG:-zig}" version)"
    else
        report missing zig "need $ZIG_VERSION.x$(command -v "${ZIG:-zig}" > /dev/null && echo ", found $("${ZIG:-zig}" version)")"
        toolchains+=(zig)
    fi

    local node_ok=false
    if command -v node > /dev/null; then
        local node_major node_minor
        IFS=. read -r node_major node_minor _ <<< "$(node --version | tr -d v)"
        if ((node_major > NODE_MIN_MAJOR || (node_major == NODE_MIN_MAJOR && node_minor >= NODE_MIN_MINOR))); then
            node_ok=true
        fi
    fi
    if $node_ok; then
        report ok node "$(node --version)"
    else
        report missing node "need >= $NODE_MIN_MAJOR.$NODE_MIN_MINOR$(command -v node > /dev/null && echo ", found $(node --version)")"
        # Arch's Node is current. Debian's is too old, so it's downloaded there.
        if [[ $package_manager == pacman ]]; then add_package nodejs npm; else toolchains+=(node); fi
    fi

    local go_minor=0
    if command -v go > /dev/null; then go_minor=$(go env GOVERSION | sed -n 's/^go1\.\([0-9]*\).*/\1/p'); fi
    if ((${go_minor:-0} >= GO_MIN_MINOR)); then
        report ok go "$(go env GOVERSION)"
    else
        report missing go "need >= 1.$GO_MIN_MINOR$(command -v go > /dev/null && echo ", found $(go env GOVERSION)")"
        toolchains+=(go)
    fi

    local tool package
    for tool in clang wasm-ld make curl tar gzip xz sha256sum; do
        case $tool in
        wasm-ld) package=lld ;;
        xz) package=$(package_for xz-utils xz xz) ;;
        sha256sum) package=coreutils ;;
        *) package=$tool ;;
        esac
        if command -v $tool > /dev/null; then
            report ok $tool "$(command -v $tool)"
        else
            report missing $tool "package $package"
            add_package "$package"
        fi
    done

    # The shell teaparttyd shares: SESSION_SHELL, zsh by default. A name is installed as the package of that name, a
    # path has to exist already.
    local session_shell=${SESSION_SHELL:-zsh}
    if [[ $session_shell == */* ]]; then
        if [[ -x $session_shell ]]; then
            report ok shell "$session_shell"
        else
            report missing shell "$session_shell (SESSION_SHELL) isn't an executable"
            problems+=("SESSION_SHELL=$session_shell doesn't exist, install it or unset SESSION_SHELL for zsh")
        fi
    elif command -v "$session_shell" > /dev/null; then
        report ok shell "$(command -v "$session_shell")"
    else
        report missing shell "$session_shell, package $session_shell"
        add_package "$session_shell"
    fi

    # The toolchain downloads (and libcurl at runtime) need CA certificates, which minimal images leave out.
    if [[ -e /etc/ssl/certs/ca-certificates.crt || -e /etc/pki/tls/certs/ca-bundle.crt ]]; then
        report ok certs "CA certificates"
    else
        report missing certs "package ca-certificates"
        add_package ca-certificates
    fi

    # ensure curl version supports WebSockets
    if command -v curl-config > /dev/null; then
        local runtime_has_ws=true
        if command -v curl > /dev/null; then
            curl --version | grep -i '^Protocols:' | grep -qw ws || runtime_has_ws=false
        else
            curl-config --protocols | grep -qx WS || runtime_has_ws=false
        fi
        if $runtime_has_ws; then
            report ok libcurl "$(curl-config --version), with WebSockets"
        elif [[ $package_manager == dnf ]] && rpm -q libcurl-minimal > /dev/null 2>&1; then
            report missing libcurl "libcurl-minimal is the library that loads, and it has no WebSockets"
            swap_libcurl=true
        else
            report missing libcurl "$(curl-config --version) was built without WebSockets"
            problems+=("this distro's libcurl has no WebSocket support (needs >= 8.11 built with it), use devcontainer/run.sh")
        fi
    else
        package=$(package_for libcurl4-openssl-dev curl libcurl-devel)
        report missing libcurl "development files (curl-config), package $package"
        add_package "$package"
        # The development files alone don't replace the library that loads.
        if [[ $package_manager == dnf ]] && rpm -q libcurl-minimal > /dev/null 2>&1; then swap_libcurl=true; fi
    fi

    local chromium=${CHROMIUM:-/usr/bin/chromium}
    if [[ -x $chromium ]]; then
        report ok chromium "$chromium (browser tests only)"
    elif command -v chromium-browser > /dev/null; then
        # Fedora's name for it.
        report ok chromium "$(command -v chromium-browser) (browser tests only, run them with CHROMIUM=$(command -v chromium-browser))"
    else
        report missing chromium "only the browser tests need it, or set CHROMIUM=/path/to/chrome"
        optional_packages+=(chromium)
    fi
}

echo "Checking dependencies:"
check_all

if ((${#problems[@]} > 0)); then
    echo
    for problem in "${problems[@]}"; do echo "error: $problem" >&2; done
    exit 1
fi

# --- installing ---

if ((${#packages[@]} + ${#optional_packages[@]} + ${#toolchains[@]} > 0)) || $swap_libcurl; then
    if [[ $package_manager == unknown ]] && ((${#packages[@]} + ${#optional_packages[@]} > 0)); then
        echo
        echo "error: no apt, pacman, or dnf here. Install these yourself: ${packages[*]-} ${optional_packages[*]-}" >&2
        exit 1
    fi
    if $check_only; then
        echo
        if ((${#packages[@]} + ${#toolchains[@]} > 0)) || $swap_libcurl; then
            echo "Missing: ${packages[*]-} ${toolchains[*]-}$($swap_libcurl && echo " libcurl (with WebSockets)")" >&2
            exit 1
        fi
        echo "Everything needed is installed (Chromium, for the browser tests, isn't)."
        exit 0
    fi

    echo
    echo "To install:"
    if $swap_libcurl; then
        echo "  with dnf: replace libcurl-minimal with libcurl (dnf swap), since the minimal build has no WebSockets"
    fi
    if ((${#packages[@]} + ${#optional_packages[@]} > 0)); then
        echo "  with $package_manager: ${packages[*]-} ${optional_packages[*]-}"
        if [[ $package_manager == pacman ]]; then
            echo "    (as pacman -Syu, which also upgrades the system: Arch doesn't support installing without it)"
        fi
    fi
    for toolchain in ${toolchains[@]+"${toolchains[@]}"}; do
        case $toolchain in
        odin) url=$odin_url directory=odin-$ODIN_RELEASE links="odin" ;;
        zig) url=$zig_url directory=zig-$ZIG_RELEASE links="zig" ;;
        node) url=$node_url directory=node-$NODE_RELEASE links="node npm npx" ;;
        go) url=$go_url directory=go-$GO_RELEASE links="go gofmt" ;;
        esac
        echo "  $toolchain: $url"
        echo "    into $SHARE_DIR/$directory, linked from $BIN_DIR"
        for link in $links; do
            if [[ -L $BIN_DIR/$link ]]; then
                echo "    replaces $BIN_DIR/$link (now -> $(readlink "$BIN_DIR/$link"))"
            elif [[ -e $BIN_DIR/$link ]]; then
                echo "error: $BIN_DIR/$link exists and isn't a link, move it first" >&2
                exit 1
            fi
        done
    done
    if ! $assume_yes; then
        read -r -p "Install? [y/N] " answer
        [[ $answer == [yY]* ]] || { echo "Nothing installed."; exit 1; }
    fi

    as_root() {
        if ((EUID == 0)); then "$@"; else sudo "$@"; fi
    }
    install_packages() {
        case $package_manager in
        apt) as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@" ;;
        pacman) as_root pacman -Syu --needed --noconfirm "$@" ;;
        dnf) as_root dnf install -y "$@" ;;
        esac
    }

    if $swap_libcurl; then as_root dnf swap -y libcurl-minimal libcurl; fi
    if ((${#packages[@]} + ${#optional_packages[@]} > 0)); then
        if [[ $package_manager == apt ]]; then as_root apt-get update -q; fi
        if ((${#packages[@]} > 0)); then install_packages "${packages[@]}"; fi
        for package in ${optional_packages[@]+"${optional_packages[@]}"}; do
            install_packages "$package" || echo "warning: couldn't install $package (optional), continuing" >&2
        done
    fi

    # Downloads a toolchain archive, checks it, unpacks it into its own directory, and links its binaries.
    install_toolchain() {
        local url=$1 sha=$2 directory=$3
        shift 3
        local download
        download=$(mktemp -d)
        echo "downloading $url"
        curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 --speed-limit 10240 --speed-time 30 \
            -o "$download/archive" "$url"
        echo "$sha  $download/archive" | sha256sum -c --quiet -
        rm -rf "${SHARE_DIR:?}/$directory"
        mkdir -p "$SHARE_DIR/$directory" "$BIN_DIR"
        tar -xf "$download/archive" -C "$SHARE_DIR/$directory" --strip-components=1
        rm -rf "$download"
        local binary
        for binary in "$@"; do
            ln -sfn "$SHARE_DIR/$directory/$binary" "$BIN_DIR/$(basename "$binary")"
        done
    }
    for toolchain in ${toolchains[@]+"${toolchains[@]}"}; do
        case $toolchain in
        odin) install_toolchain "$odin_url" "$odin_sha" "odin-$ODIN_RELEASE" odin ;;
        zig) install_toolchain "$zig_url" "$zig_sha" "zig-$ZIG_RELEASE" zig ;;
        node) install_toolchain "$node_url" "$node_sha" "node-$NODE_RELEASE" bin/node bin/npm bin/npx ;;
        go) install_toolchain "$go_url" "$go_sha" "go-$GO_RELEASE" bin/go bin/gofmt ;;
        esac
    done

    echo
    echo "Checking again:"
    hash -r
    check_all
    if ((${#packages[@]} + ${#toolchains[@]} + ${#problems[@]} > 0)) || $swap_libcurl; then
        echo "error: still missing ${packages[*]-} ${toolchains[*]-}$($swap_libcurl && echo " libcurl (with WebSockets)")" >&2
        exit 1
    fi
fi

if $check_only; then
    echo
    echo "Everything's installed."
    exit 0
fi

echo
echo "Installing Node packages:"
for directory in web tests webpubsub-emulator; do
    echo "  $directory"
    (cd "$directory" && npm ci --silent)
done

echo
if [[ ":$original_path:" != *":$BIN_DIR:"* ]]; then
    echo "Add $BIN_DIR to your PATH (e.g. in ~/.bashrc) so odin, zig, node, and go are found outside this script."
fi
echo "All set: make dev web, then make demo or (cd tests && npm test)."
