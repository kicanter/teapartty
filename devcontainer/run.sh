#!/usr/bin/env bash
# Builds the dev image and opens a shell in it with the repo mounted at /src, running as you so build outputs aren't
# owned by root.
# - PORT (default 8080) = Web PubSub emulator
# - WEB_PORT (default 8081) = client web page
# - SESSION_SHELL (default zsh) = the shell teaparttyd shares, the only one installed besides bash, e.g.
#   SESSION_SHELL=fish devcontainer/run.sh make demo
#
# From another machine, reach them through an SSH tunnel:
#   ssh -L 8080:127.0.0.1:8080 -L 8081:127.0.0.1:8081 <host>
#
#   devcontainer/run.sh            interactive shell
#   devcontainer/run.sh make test  run a command and exit

set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-8080}"
WEB_PORT="${WEB_PORT:-8081}"
SESSION_SHELL="${SESSION_SHELL:-zsh}"
# Quiet when the image is already built. If building takes longer than a moment (the first build takes several minutes),
# say so and show Docker's progress.
build_log=$(mktemp)
trap 'rm -f "$build_log"' EXIT
docker build --progress=plain --build-arg SESSION_SHELL="$SESSION_SHELL" -t teapartty-dev devcontainer > "$build_log" 2>&1 &
build_pid=$!
sleep 2
if kill -0 "$build_pid" 2> /dev/null; then
    echo "Building the dev image (the first build takes several minutes)..." >&2
    tail -n +1 -f "$build_log" >&2 &
    tail_pid=$!
fi
build_status=0
wait "$build_pid" || build_status=$?
[[ -n ${tail_pid-} ]] && kill "$tail_pid" 2> /dev/null
if ((build_status != 0)); then
    [[ -z ${tail_pid-} ]] && cat "$build_log" >&2
    echo "error: building the dev image failed" >&2
    exit "$build_status"
fi

tty_flags=()
[[ -t 0 ]] && tty_flags=(-it)

exec docker run --rm "${tty_flags[@]+"${tty_flags[@]}"}" \
    --user "$(id -u):$(id -g)" -e HOME=/home/dev \
    -e HOST=0.0.0.0 -e PORT="$PORT" -e WEB_PORT="$WEB_PORT" ${GOPROXY:+-e GOPROXY="$GOPROXY"} \
    -v "$PWD":/src -w /src \
    -p "127.0.0.1:${PORT}:${PORT}" -p "127.0.0.1:${WEB_PORT}:${WEB_PORT}" \
    teapartty-dev "${@:-bash}"
