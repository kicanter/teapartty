#!/usr/bin/env bash

# Builds session images in Azure (ACR Tasks) and stores them in our registry, so no local Docker is needed. The
# registry and subscription come from Terraform's state (infra/), so run it where that state is, logged in to the Azure
# CLI.
#
#   sandbox/publish.sh [image...]   the images to build (default base), or --all for every one
#
# Images are base and the language images (sandbox/toolchains/install.sh). base is tagged as infra's session_image
# says (teapartty-session:v1), and the others are tagged with their names (teapartty-session:python). Several build at
# once.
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

IMAGES=(base python node bun go rust java cpp c odin zig swift ocaml)
if [[ ${1:-} == --all ]]; then images=("${IMAGES[@]}"); else images=("${@:-base}"); fi
for image in "${images[@]}"; do
    [[ " ${IMAGES[*]} " == *" $image "* ]] || { echo "error: no image $image (images: ${IMAGES[*]})" >&2; exit 2; }
done
base_tag=$(terraform -chdir=infra output -raw session_image 2> /dev/null || echo teapartty-session:v1)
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

# The build context: the Dockerfile, the shell setup, the toolchain installer, and the daemon, nothing else.
context=$(mktemp -d)
logs=$(mktemp -d)
trap 'rm -rf "$context" "$logs"' EXIT
cp -r sandbox/Dockerfile sandbox/zshrc sandbox/bashrc sandbox/toolchains "$context/"
cp "$daemon" "$context/teaparttyd"

# Each image builds in Azure at the same time, its log kept for if it fails.
for image in "${images[@]}"; do
    tag="teapartty-session:$image"
    [[ $image == base ]] && tag="$base_tag"
    echo "Building $tag in $registry..."
    az acr build --subscription "$subscription" --registry "$registry" --platform linux/amd64 --image "$tag" \
        --build-arg TOOLCHAIN="$image" --build-arg SESSION_SHELL="${SESSION_SHELL:-zsh}" \
        ${SESSION_PACKAGES+--build-arg SESSION_PACKAGES="$SESSION_PACKAGES"} \
        "$context" > "$logs/$image.log" 2>&1 &
    echo "$!" > "$logs/$image.pid"
done
failed=()
for image in "${images[@]}"; do
    if wait "$(cat "$logs/$image.pid")"; then
        echo "Published $image."
    else
        failed+=("$image")
        echo "error: $image failed to build:" >&2
        tail -n 30 "$logs/$image.log" >&2
    fi
done
[[ ${#failed[@]} -eq 0 ]] || { echo "error: failed: ${failed[*]}" >&2; exit 1; }
