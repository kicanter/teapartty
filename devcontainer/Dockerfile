# Linux dev environment for teapartty: builds and runs teaparttyd (Linux-only), the Web PubSub emulator, and the client
# page, and has a headless Chromium for the browser tests.
FROM debian:trixie

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash ca-certificates chromium clang curl fonts-dejavu-core git libcurl4-openssl-dev lld make vim xz-utils zsh \
    && rm -rf /var/lib/apt/lists/*

# Odin (same build as dev-2026-11 nightly)
ARG ODIN_VERSION=dev-2026-11a
ARG ODIN_SHA256=65c9f6e97d6f8a30930e151f270ce5aeaa98fe8b2ba49fe067394e2af04f7618
RUN curl -fsSL -o /tmp/odin.tar.gz "https://github.com/odin-lang/Odin/releases/download/${ODIN_VERSION}/odin-linux-amd64-${ODIN_VERSION}.tar.gz" \
    && echo "${ODIN_SHA256}  /tmp/odin.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/odin && tar -xzf /tmp/odin.tar.gz -C /opt/odin --strip-components=1 && rm /tmp/odin.tar.gz

# Zig, only for building libghostty-vt (pins 0.17.x)
ARG ZIG_VERSION=0.17.1
ARG ZIG_SHA256=3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a
RUN curl -fsSL -o /tmp/zig.tar.xz "https://ziglang.org/download/${ZIG_VERSION}/zig-x86_64-linux-${ZIG_VERSION}.tar.xz" \
    && echo "${ZIG_SHA256}  /tmp/zig.tar.xz" | sha256sum -c - \
    && mkdir -p /opt/zig && tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1 && rm /tmp/zig.tar.xz

# Node, for the Web PubSub emulator (runs TypeScript directly, so it needs >= 23.6, and Debian ships 20)
ARG NODE_VERSION=v24.23.0
ARG NODE_SHA256=2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369
RUN curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.xz" \
    && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
    && mkdir -p /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 && rm /tmp/node.tar.xz

ENV PATH=/opt/odin:/opt/zig:/opt/node/bin:$PATH

# A home for whichever uid run.sh runs as. It has a .zshrc (Debian's recommended one) because zsh runs an
# interactive first-run wizard for a user with no startup files, which would greet every session.
RUN mkdir -m 1777 /home/dev && cp /etc/zsh/newuser.zshrc.recommended /home/dev/.zshrc
WORKDIR /src
