#!/usr/bin/env bash

# Runs a local session for demoing: the Web PubSub emulator, teaparttyd for session "demo" hosted by kieran, and the
# client page. Open the printed URLs in a few tabs. Ctrl-C stops everything. Run `make daemon web` first (`make demo`
# does).
#   PORT     emulator port (default 8080)
#   WEB_PORT page port (default 8081)
#   HOST     interface both listen on (default 127.0.0.1)
#   LOG      debug to log every message in the emulator, not summaries of input and output
#   SESSION_SHELL  the shell to share, a path or a name on PATH (default zsh)

set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-8080}"
WEB_PORT="${WEB_PORT:-8081}"
SESSION=demo
HOST_USER=kieran

trap 'kill $(jobs -p) 2> /dev/null' EXIT

# Prefixes each line from a process, so the interleaved logs say where they came from.
label() {
    sed -u "s/^/[$1] /"
}

PORT="$PORT" node webpubsub-emulator/hub.ts 2>&1 | label emulator &
WEB_PORT="$WEB_PORT" node web/serve.ts 2>&1 | label web &
sleep 0.5

page="http://127.0.0.1:$WEB_PORT/?session=$SESSION&host=$HOST_USER&pubsub=ws://127.0.0.1:$PORT"
echo "host:   $page&user=$HOST_USER"
echo "others: $page&user=harry (any user id)"

roles="role=webpubsub.joinLeaveGroup.s:$SESSION:in&role=webpubsub.sendToGroup.s:$SESSION:out"
WEBPUBSUB_URL="ws://127.0.0.1:$PORT/client/hubs/teapartty?user=sh:$SESSION&$roles" \
    SESSION_ID="$SESSION" HOST_USER_ID="$HOST_USER" build/teaparttyd 2>&1 | label daemon
