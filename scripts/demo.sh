#!/usr/bin/env bash

# Runs everything locally: the Web PubSub emulator, the control plane (api/, in local mode, which starts a teaparttyd
# per session), and the page. Open the printed URL, sign in with any name (dev sign-in, there's no password), and
# create a session. Others sign in with their own names and open the session's link. Ctrl-C stops everything. Run
# `make daemon api web` first (`make demo` does).
#   PORT           emulator port (default 8080)
#   WEB_PORT       page port (default 8081)
#   API_PORT       control plane port (default 8082, loopback only)
#   HOST           interface the emulator and page listen on (default 127.0.0.1)
#   LOG            debug to log every message in the emulator, not summaries of input and output
#   SESSION_SHELL  the shell to share, a path or a name on PATH (default zsh)

set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-8080}"
WEB_PORT="${WEB_PORT:-8081}"
API_PORT="${API_PORT:-8082}"

trap 'kill $(jobs -p) 2> /dev/null' EXIT

# Prefixes each line from a process, so the interleaved logs say where they came from.
label() {
    sed -u "s/^/[$1] /"
}

PORT="$PORT" EVENT_HANDLER_URL="http://127.0.0.1:$API_PORT/api/v1/events/{event}" \
    node webpubsub-emulator/hub.ts 2>&1 | label emulator &
TEAPARTTY_MODE=local API_PORT="$API_PORT" EMULATOR_URL="http://127.0.0.1:$PORT" DAEMON=build/teaparttyd \
    build/teapartty-api 2>&1 | label api &
WEB_PORT="$WEB_PORT" API_URL="http://127.0.0.1:$API_PORT" node web/serve.ts 2>&1 | label web &
sleep 0.5

echo "Open http://127.0.0.1:$WEB_PORT, sign in with any name, and create a session."
wait
