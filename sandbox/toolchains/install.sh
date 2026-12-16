#!/usr/bin/env bash

# Installs one language toolchain into the session image (sandbox/Dockerfile's TOOLCHAIN build argument): only what it
# takes to write, build, and run code in that language. Official releases, each pinned to a version and checked against
# its SHA-256 (the project's published one where it publishes one, otherwise the one recorded here when it was pinned).
# Debian packages only where the project ships no binaries of its own (C and C++ compilers).
#
#   install.sh base|python|node|bun|go|rust|java|cpp|c|odin|zig|swift|ocaml
#
# Updating one is changing its version and checksum below, then rebuilding its image (sandbox/publish.sh).

set -euo pipefail

PYTHON_RELEASE=20261215 PYTHON_VERSION=3.14.11
PYTHON_SHA256=a4077fcbc4043af06bde0e6739bacc660dcbacb52d39d0f69287031f6113d018
NODE_VERSION=26.15.0 NODE_SHA256=8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6
BUN_VERSION=1.4.5 BUN_SHA256=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
TYPESCRIPT_VERSION=7.0.2
GO_VERSION=1.27.5 GO_SHA256=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
RUST_VERSION=1.100.1 RUST_SHA256=cf0d1dc00dbccc0bc63ec0bdb3da8bafe3e969cb3fbfa36dc5e6205467a50fea
JAVA_RELEASE=jdk-25.0.5.1+2 JAVA_FILE=OpenJDK25U-jdk_x64_linux_hotspot_25.0.5.1_2.tar.gz
JAVA_SHA256=760f91b22c3efc9bd1b64ff950598231be82928cc807e30691a0e7a2995a62c0
ODIN_RELEASE=dev-2026-12 ODIN_SHA256=ba6a84b22abf05827792352b859a573ddca5c25c7fd1743ca9194609b11fec01
ZIG_VERSION=0.17.1 ZIG_SHA256=3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a
SWIFT_VERSION=6.4.4 SWIFT_SHA256=201f8c92f8e44b1553d0491f6a4eb411f92266c2ff6d875c6293342fdda9e767
OCAML_VERSION=5.5.2 OCAML_SHA256=bb3ffef5e4fce4f04915b9f254f570663311e1f227fd669aa87a5ef7de9a1523

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Downloads `url` to $work/`name` and checks it against `sha256`.
fetch() {
    local url=$1 sha256=$2 name=$3
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o "$work/$name" "$url"
    echo "$sha256  $work/$name" | sha256sum -c --quiet -
}

packages() {
    apt-get update -qq
    apt-get install -y -qq --no-install-recommends "$@" > /dev/null
    rm -rf /var/lib/apt/lists/*
}

# Puts the programs on PATH.
link() {
    local directory=$1
    shift
    for program in "$@"; do ln -sf "$directory/$program" "/usr/local/bin/$program"; done
}

case "${1:-}" in
base) ;;
python)
    fetch "https://github.com/astral-sh/python-build-standalone/releases/download/$PYTHON_RELEASE/cpython-$PYTHON_VERSION+$PYTHON_RELEASE-x86_64-unknown-linux-gnu-install_only.tar.gz" \
        "$PYTHON_SHA256" python.tar.gz
    tar -xzf "$work/python.tar.gz" -C /opt
    link /opt/python/bin python3 pip3
    ln -sf /opt/python/bin/python3 /usr/local/bin/python
    ln -sf /opt/python/bin/pip3 /usr/local/bin/pip
    ;;
node)
    # Node's Linux binaries need libatomic.
    packages xz-utils libatomic1
    fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" "$NODE_SHA256" node.tar.xz
    tar -xJf "$work/node.tar.xz" -C /opt
    mv "/opt/node-v$NODE_VERSION-linux-x64" /opt/node
    link /opt/node/bin node npm npx
    # TypeScript: Node runs .ts files itself, tsc type-checks them.
    /opt/node/bin/npm install --global --no-fund --no-audit "typescript@$TYPESCRIPT_VERSION" > /dev/null
    link /opt/node/bin tsc
    rm -rf /root/.npm
    ;;
bun)
    packages unzip
    fetch "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip" "$BUN_SHA256" bun.zip
    unzip -q "$work/bun.zip" -d "$work"
    install -D -m 755 "$work/bun-linux-x64/bun" /opt/bun/bin/bun
    ln -sf bun /opt/bun/bin/bunx
    link /opt/bun/bin bun bunx
    # TypeScript: Bun runs .ts files itself, tsc type-checks them.
    BUN_INSTALL=/opt/bun /opt/bun/bin/bun add --global "typescript@$TYPESCRIPT_VERSION" > /dev/null
    # tsc starts with `#!/usr/bin/env node`, and there's no Node here, so it runs through Bun.
    printf '#!/bin/sh\nexec /opt/bun/bin/bun /opt/bun/install/global/node_modules/typescript/bin/tsc "$@"\n' > /usr/local/bin/tsc
    chmod 755 /usr/local/bin/tsc
    rm -rf /root/.bun
    ;;
go)
    fetch "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz" "$GO_SHA256" go.tar.gz
    tar -xzf "$work/go.tar.gz" -C /usr/local
    link /usr/local/go/bin go gofmt
    ;;
rust)
    # rustc links through the system C compiler.
    packages xz-utils gcc libc6-dev
    fetch "https://static.rust-lang.org/dist/rust-$RUST_VERSION-x86_64-unknown-linux-gnu.tar.xz" "$RUST_SHA256" rust.tar.xz
    tar -xJf "$work/rust.tar.xz" -C "$work"
    "$work/rust-$RUST_VERSION-x86_64-unknown-linux-gnu/install.sh" --prefix=/usr/local --disable-ldconfig \
        --components=rustc,cargo,rust-std-x86_64-unknown-linux-gnu > /dev/null
    ;;
java)
    fetch "https://github.com/adoptium/temurin25-binaries/releases/download/${JAVA_RELEASE/+/%2B}/$JAVA_FILE" "$JAVA_SHA256" java.tar.gz
    mkdir -p /opt/java
    tar -xzf "$work/java.tar.gz" -C /opt/java --strip-components=1
    link /opt/java/bin java javac jar jshell
    ;;
cpp) packages g++ make ;;
c) packages gcc libc6-dev make ;;
odin)
    # Odin links through clang.
    packages clang
    fetch "https://github.com/odin-lang/Odin/releases/download/$ODIN_RELEASE/odin-linux-amd64-$ODIN_RELEASE.tar.gz" "$ODIN_SHA256" odin.tar.gz
    mkdir -p /opt/odin
    tar -xzf "$work/odin.tar.gz" -C /opt/odin --strip-components=1
    link /opt/odin odin
    ;;
zig)
    packages xz-utils
    fetch "https://ziglang.org/download/$ZIG_VERSION/zig-x86_64-linux-$ZIG_VERSION.tar.xz" "$ZIG_SHA256" zig.tar.xz
    mkdir -p /opt/zig
    tar -xJf "$work/zig.tar.xz" -C /opt/zig --strip-components=1
    link /opt/zig zig
    ;;
swift)
    # What Swift's own Debian images install alongside it.
    packages binutils gcc libc6-dev libcurl4-openssl-dev libedit2 libncurses-dev libpython3-dev libsqlite3-0 \
        libstdc++-14-dev libxml2-dev pkg-config tzdata zlib1g-dev
    fetch "https://download.swift.org/swift-$SWIFT_VERSION-release/debian13/swift-$SWIFT_VERSION-RELEASE/swift-$SWIFT_VERSION-RELEASE-debian13.tar.gz" \
        "$SWIFT_SHA256" swift.tar.gz
    mkdir -p /opt/swift
    tar -xzf "$work/swift.tar.gz" -C /opt/swift --strip-components=1
    link /opt/swift/usr/bin swift swiftc
    ;;
ocaml)
    # Built from the official source release (OCaml ships no binaries). The native compiler assembles and links
    # through the system C toolchain, so that stays.
    packages gcc libc6-dev make
    fetch "https://github.com/ocaml/ocaml/releases/download/$OCAML_VERSION/ocaml-$OCAML_VERSION.tar.gz" "$OCAML_SHA256" ocaml.tar.gz
    tar -xzf "$work/ocaml.tar.gz" -C "$work"
    (cd "$work/ocaml-$OCAML_VERSION" && ./configure --prefix=/usr/local > /dev/null && make -j"$(nproc)" > /dev/null && make install > /dev/null)
    ;;
*)
    echo "usage: install.sh base|python|node|bun|go|rust|java|cpp|c|odin|zig|swift|ocaml" >&2
    exit 2
    ;;
esac
