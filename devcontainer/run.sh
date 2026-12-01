#!/usr/bin/env bash
# Builds the dev image and opens a shell in it with the repo mounted at /src, running as you so build outputs aren't
# owned by root. From another machine, reach it through an SSH tunnel: ssh -L 8080:127.0.0.1:8080 <host>
#
#   devcontainer/run.sh            interactive shell
#   devcontainer/run.sh make test  run a command and exit

set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-8080}"
docker build -q -t teapartty-dev devcontainer > /dev/null

tty_flags=()
[[ -t 0 ]] && tty_flags=(-it)

exec docker run --rm "${tty_flags[@]+"${tty_flags[@]}"}" \
    --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -e HOST=0.0.0.0 -e PORT="$PORT" \
    -v "$PWD":/src -w /src \
    -p "127.0.0.1:${PORT}:${PORT}" \
    teapartty-dev "${@:-bash}"
