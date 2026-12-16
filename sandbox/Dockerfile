# The session sandbox: teaparttyd and the shell it shares, one container group per session on the allocated instance.
# `sandbox/publish.sh` (or `sandbox/build.sh`, locally) builds this around a release teaparttyd.
#
# teaparttyd runs as root so it can start the shell as the `teapartty` user (SESSION_UID and SESSION_GID). That user
# has sudo, so the shell can install anything it needs. The daemon keeps its Web PubSub token out of reach anyway: it
# makes itself non-dumpable, which leaves its memory and environment readable only with CAP_SYS_PTRACE, and containers
# don't get that, not even as root (src/daemon/process.odin).
FROM debian:trixie-slim

# The shared shell and the tools available in it: Debian package names.
ARG SESSION_SHELL=zsh
ARG SESSION_PACKAGES="curl fzf git htop jq less nano ripgrep vim"
RUN for package in $SESSION_SHELL $SESSION_PACKAGES; do \
        case "$package" in *[!a-z0-9.+-]*) echo "not a Debian package name: $package" >&2; exit 1 ;; esac; \
    done \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates libcurl4t64 libstdc++6 sudo "$SESSION_SHELL" $SESSION_PACKAGES \
    && rm -rf /var/lib/apt/lists/*

# A language toolchain, for the language images (sandbox/toolchains/): official releases, pinned and checksum-checked.
# "base" installs none.
ARG TOOLCHAIN=base
COPY toolchains/ /tmp/toolchains/
RUN bash /tmp/toolchains/install.sh "$TOOLCHAIN" && rm -rf /tmp/toolchains

# The user the shell runs as, with our shell setup (sandbox/zshrc and bashrc: the prompt, history, completion), and
# sudo without a password. A zsh user needs a .zshrc anyway, or zsh starts an interactive first-run wizard.
RUN useradd --create-home --uid 1000 --user-group --shell "$(command -v "$SESSION_SHELL")" teapartty \
    && echo "teapartty ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/teapartty && chmod 440 /etc/sudoers.d/teapartty
COPY --chown=teapartty:teapartty zshrc /home/teapartty/.zshrc
COPY --chown=teapartty:teapartty bashrc /home/teapartty/.bashrc

COPY teaparttyd /usr/local/bin/teaparttyd

# The daemon with everything it needs to run in any Linux x86-64 image, for bring-your-own-image sessions: its
# libraries and the dynamic loader (it starts through that loader, so the image's own libc doesn't matter), and CA
# certificates. An init container copies /opt/teapartty into the session's container.
RUN mkdir -p /opt/teapartty/bin /opt/teapartty/lib \
    && cp /usr/local/bin/teaparttyd /opt/teapartty/bin/ \
    && ldd /usr/local/bin/teaparttyd | grep -o '/[^ ]*' | xargs -I{} cp -L {} /opt/teapartty/lib/ \
    && cp /etc/ssl/certs/ca-certificates.crt /opt/teapartty/

ENV SESSION_SHELL=$SESSION_SHELL SESSION_UID=1000 SESSION_GID=1000 \
    HOME=/home/teapartty USER=teapartty LOGNAME=teapartty
WORKDIR /home/teapartty

# The daemon reaps what the shell leaves behind itself (it's a child subreaper), so there's no init like tini in front
# of it: one would hold the token in its own environment, readable by a root shell.
ENTRYPOINT ["/usr/local/bin/teaparttyd"]
