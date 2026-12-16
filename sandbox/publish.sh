#!/usr/bin/env bash

# Builds the session image in Azure (ACR Tasks) and stores it in our registry, so no local Docker is needed. The
# registry and subscription come from Terraform's state (infra/), so run it where that state is, logged in to the Azure
# CLI.
#
#   sandbox/publish.sh [tag]        default v1, the tag infra's session_image points at (teapartty-session:v1)
#
# It needs a release build of teaparttyd for Linux x86-64 at build/teaparttyd, which only builds on Linux:
#   - on a Linux x86-64 machine with Docker, it builds one itself (devcontainer/run.sh make release PKG=daemon)
#   - anywhere else, set BUILD_HOST to an SSH host that has Docker (e.g. BUILD_HOST=clouddesk): it copies the source
#     there, builds the daemon in the dev container, and copies the binary back
#   - or build it yourself and set DAEMON=/path/to/teaparttyd
#
#   SESSION_SHELL, SESSION_PACKAGES  build arguments, as for sandbox/build.sh
#   BUILD_DIRECTORY                  where BUILD_HOST keeps its copy of the source (default .cache/teapartty-publish)

set -euo pipefail
cd "$(dirname "$0")/.."

tag="${1:-v1}"
output() { terraform -chdir=infra output -raw "$1"; }
registry="$(output registry)"
subscription="$(output subscription_id)"

daemon="${DAEMON:-build/teaparttyd}"
if [[ -n ${BUILD_HOST:-} ]]; then
    remote="${BUILD_DIRECTORY:-.cache/teapartty-publish}"
    echo "Building teaparttyd on $BUILD_HOST..."
    rsync -a --delete --exclude build/ --exclude .jj/ --exclude .git/ --exclude node_modules/ --exclude .terraform/ \
        --exclude '*.tfplan' --exclude 'terraform.tfstate*' --exclude TODO.md ./ "$BUILD_HOST:$remote/"
    ssh "$BUILD_HOST" "cd $remote && devcontainer/run.sh make release PKG=daemon" > /dev/null
    mkdir -p build
    scp -q "$BUILD_HOST:$remote/build/teaparttyd" build/teaparttyd
    daemon=build/teaparttyd
elif [[ -z ${DAEMON:-} && $(uname -s)-$(uname -m) == Linux-x86_64 ]]; then
    echo "Building teaparttyd..."
    devcontainer/run.sh make release PKG=daemon > /dev/null
fi
if ! file "$daemon" 2> /dev/null | grep -q 'ELF 64-bit.*x86-64'; then
    echo "error: $daemon isn't a Linux x86-64 teaparttyd. Set BUILD_HOST or DAEMON (see the top of this script)." >&2
    exit 1
fi

# The build context: the Dockerfile, the shell setup, and the daemon, nothing else.
context=$(mktemp -d)
trap 'rm -rf "$context"' EXIT
cp sandbox/Dockerfile sandbox/zshrc sandbox/bashrc "$context/"
cp "$daemon" "$context/teaparttyd"

echo "Building teapartty-session:$tag in $registry..."
az acr build --subscription "$subscription" --registry "$registry" --platform linux/amd64 \
    --image "teapartty-session:$tag" \
    --build-arg SESSION_SHELL="${SESSION_SHELL:-zsh}" \
    ${SESSION_PACKAGES+--build-arg SESSION_PACKAGES="$SESSION_PACKAGES"} \
    "$context"
echo "Published $registry.azurecr.io/teapartty-session:$tag. New sessions use it if infra's session_image names it."
