# The session sandbox: teaparttyd and the shell it shares, one container group per session on the allocated instance.
# `sandbox/build.sh` compiles teaparttyd in the dev container and builds this from that binary.
#
# teaparttyd runs as root only so it can start the shell as the unprivileged `teapartty` user (SESSION_UID and
# SESSION_GID). The shell then can't read the daemon's memory or environment, which holds its Web PubSub token.
FROM debian:trixie-slim

# The shared shell and the tools available in it: Debian package names.
ARG SESSION_SHELL=zsh
ARG SESSION_PACKAGES="curl fzf git htop jq less nano ripgrep vim"
RUN for package in $SESSION_SHELL $SESSION_PACKAGES; do \
        case "$package" in *[!a-z0-9.+-]*) echo "not a Debian package name: $package" >&2; exit 1 ;; esac; \
    done \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates libcurl4t64 libstdc++6 tini "$SESSION_SHELL" $SESSION_PACKAGES \
    && rm -rf /var/lib/apt/lists/*

# The user the shell runs as. A zsh one gets Debian's recommended .zshrc, because zsh runs an interactive first-run
# wizard for a user with no startup files.
RUN useradd --create-home --uid 1000 --user-group --shell "$(command -v "$SESSION_SHELL")" teapartty \
    && if [ "$SESSION_SHELL" = zsh ]; then \
        install -o teapartty -g teapartty -m 644 /etc/zsh/newuser.zshrc.recommended /home/teapartty/.zshrc; \
    fi

COPY teaparttyd /usr/local/bin/teaparttyd

ENV SESSION_SHELL=$SESSION_SHELL SESSION_UID=1000 SESSION_GID=1000 \
    HOME=/home/teapartty USER=teapartty LOGNAME=teapartty
WORKDIR /home/teapartty

# tini reaps processes orphaned by the shell, which teaparttyd doesn't wait for. -s makes it a subreaper, since Container
# Instances doesn't run the entrypoint as PID 1.
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/usr/local/bin/teaparttyd"]
