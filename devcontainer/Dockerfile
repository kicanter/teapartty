# Linux dev environment for teapartty: builds and runs teaparttyd (Linux-only), the Web PubSub emulator, and the client
# page, and has a headless Chromium for the browser tests.
FROM debian:trixie

# Downloads give up on a stalled connection and retry, instead of hanging forever.
ARG CURL="curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 --speed-limit 10240 --speed-time 30"

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash ca-certificates chromium clang curl fonts-dejavu-core git libcurl4-openssl-dev lld make vim xz-utils zip \
    && rm -rf /var/lib/apt/lists/*

# Odin (same build as dev-2026-11 nightly)
ARG ODIN_VERSION=dev-2026-11a
ARG ODIN_SHA256=65c9f6e97d6f8a30930e151f270ce5aeaa98fe8b2ba49fe067394e2af04f7618
RUN $CURL -o /tmp/odin.tar.gz "https://github.com/odin-lang/Odin/releases/download/${ODIN_VERSION}/odin-linux-amd64-${ODIN_VERSION}.tar.gz" \
    && echo "${ODIN_SHA256}  /tmp/odin.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/odin && tar -xzf /tmp/odin.tar.gz -C /opt/odin --strip-components=1 && rm /tmp/odin.tar.gz

# Zig, only for building libghostty-vt (pins 0.17.x)
ARG ZIG_VERSION=0.17.1
ARG ZIG_SHA256=3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a
RUN $CURL -o /tmp/zig.tar.xz "https://ziglang.org/download/${ZIG_VERSION}/zig-x86_64-linux-${ZIG_VERSION}.tar.xz" \
    && echo "${ZIG_SHA256}  /tmp/zig.tar.xz" | sha256sum -c - \
    && mkdir -p /opt/zig && tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1 && rm /tmp/zig.tar.xz

# Node, for the Web PubSub emulator (runs TypeScript directly, so it needs >= 23.6, and Debian ships 20)
ARG NODE_VERSION=v24.23.0
ARG NODE_SHA256=2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369
RUN $CURL -o /tmp/node.tar.xz "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.xz" \
    && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
    && mkdir -p /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 && rm /tmp/node.tar.xz

# Go, for the control plane (api/), which runs on Azure Functions as a custom handler
ARG GO_VERSION=1.27.4
ARG GO_SHA256=7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840
RUN $CURL -o /tmp/go.tar.gz "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" \
    && echo "${GO_SHA256}  /tmp/go.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/go && tar -xzf /tmp/go.tar.gz -C /opt/go --strip-components=1 && rm /tmp/go.tar.gz

# GOTOOLCHAIN=local: build with this Go, never download another one. Its module and build caches live in the
# checkout's build/ directory, since the container is thrown away after each run.
ENV PATH=/opt/odin:/opt/zig:/opt/node/bin:/opt/go/bin:$PATH GOTOOLCHAIN=local \
    GOMODCACHE=/src/build/go/mod GOCACHE=/src/build/go/cache

# The shell teaparttyd shares (its SESSION_SHELL), and only that one: a Debian package named like the shell, e.g.
# zsh, nushell, fish, dash, ksh, tcsh (bash is always installed). Last, so switching shells reuses the layers above.
ARG SESSION_SHELL=zsh
RUN case "$SESSION_SHELL" in *[!a-z0-9.+-]* | "") echo "SESSION_SHELL must be a Debian package name" >&2; exit 1 ;; esac \
    && apt-get update && apt-get install -y --no-install-recommends "$SESSION_SHELL" && rm -rf /var/lib/apt/lists/*
ENV SESSION_SHELL=$SESSION_SHELL

# A home for whichever uid run.sh runs as. For zsh it gets Debian's recommended .zshrc, because zsh runs an
# interactive first-run wizard for a user with no startup files, which would greet every session.
RUN mkdir -m 1777 /home/dev \
    && if [ "$SESSION_SHELL" = zsh ]; then cp /etc/zsh/newuser.zshrc.recommended /home/dev/.zshrc; fi
WORKDIR /src
