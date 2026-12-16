#!/usr/bin/env bash

# Builds the session image:
# - compiles teaparttyd (release) in the dev container
# - builds sandbox/Dockerfile around that binary
#
#   sandbox/build.sh [tag]  default tag teapartty-session:dev
#   TOOLCHAIN               the language image to build (default base, see sandbox/toolchains/install.sh)
#   SESSION_SHELL           the shared shell, a Debian package name (default zsh)
#   SESSION_PACKAGES        tools to install alongside it (default: curl fzf git htop jq less nano ripgrep vim)
#   DAEMON                  a teaparttyd already built, used instead of compiling one (for building several at once)

set -euo pipefail
cd "$(dirname "$0")/.."

tag="${1:-teapartty-session:dev}"

daemon="${DAEMON:-build/teaparttyd}"
[[ -n ${DAEMON:-} ]] || devcontainer/run.sh make release PKG=daemon

context=$(mktemp -d)
trap 'rm -rf "$context"' EXIT
cp -r sandbox/Dockerfile sandbox/zshrc sandbox/bashrc sandbox/toolchains "$context"
cp "$daemon" "$context/teaparttyd"
docker build \
    --build-arg TOOLCHAIN="${TOOLCHAIN:-base}" \
    --build-arg SESSION_SHELL="${SESSION_SHELL:-zsh}" \
    ${SESSION_PACKAGES+--build-arg SESSION_PACKAGES="$SESSION_PACKAGES"} \
    -t "$tag" "$context"
echo "built $tag"
