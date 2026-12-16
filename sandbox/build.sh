#!/usr/bin/env bash

# Builds the session image:
# - compiles teaparttyd (release) in the dev container
# - builds sandbox/Dockerfile around that binary
#
#   sandbox/build.sh [tag]  default tag teapartty-session:dev
#   SESSION_SHELL           the shared shell, a Debian package name (default zsh)
#   SESSION_PACKAGES        tools to install alongside it (default: curl fzf git htop jq less nano ripgrep vim)

set -euo pipefail
cd "$(dirname "$0")/.."

tag="${1:-teapartty-session:dev}"

devcontainer/run.sh make release PKG=daemon

context=$(mktemp -d)
trap 'rm -rf "$context"' EXIT
cp build/teaparttyd sandbox/Dockerfile sandbox/zshrc sandbox/bashrc "$context"
docker build \
    --build-arg SESSION_SHELL="${SESSION_SHELL:-zsh}" \
    ${SESSION_PACKAGES+--build-arg SESSION_PACKAGES="$SESSION_PACKAGES"} \
    -t "$tag" "$context"
echo "built $tag"
