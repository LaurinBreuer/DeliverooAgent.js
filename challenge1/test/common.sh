#!/bin/bash
# Shared settings and helpers for the challenge1 test scripts (sourced, not run).
#   PORT             local Deliveroo.js server port (default 8080)
#   DELIVEROO_GAMES  folder with the game .json files (default: the Deliveroo.js checkout next to this repo)
#   LATENCY_MS       simulated round trip for the agents started here (default 0, see latency.mjs)
#   LATENCY_JITTER_MS  random extra delay on top (default 0; course server ≈ LATENCY_MS=190 LATENCY_JITTER_MS=80)
#   GAME_OVERRIDES   JSON merged into every game loaded, e.g. '{"parcels":{"decaying_event":"infinite"}}'
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$TEST_DIR/../.." && pwd)"
PORT=${PORT:-8080}
GAMES=${DELIVEROO_GAMES:-"$REPO/../../Deliveroo.js/packages/@unitn-asa/deliveroo-js-assets/assets/games"}
ADMIN_TOKEN=$(grep ^ADMIN_TOKEN "$REPO/.env" | cut -d= -f2-)
LOGS="$TEST_DIR/logs"; RESULTS="$TEST_DIR/results"
mkdir -p "$LOGS" "$RESULTS"
export PORT ADMIN_TOKEN

# load_game <game> [npcs=0]: restart the server (removes agents, parcels and crates left over
# from the previous map: loading a map alone keeps them), then load the game with <npcs> 'intelligent' NPCs,
# no plugins and no player attributes (unless the game file sets them)
load_game() {
  [ -f "$GAMES/$1.json" ] || { echo "unknown game: $GAMES/$1.json" >&2; return 1; }
  (cd "$REPO" && node "$TEST_DIR/restart.mjs" > /dev/null)
  python3 -c "
import json, sys
game = json.load(open(sys.argv[1]))
# settings missing from the game file are kept from the server's previous config: force the plain game
game.setdefault('plugins', [])
game.setdefault('player', {}).setdefault('attributes', {}).setdefault('movement_mode', 'standard')
n = int(sys.argv[2])
if n: game['npcs'] = [{'type': 'intelligent', 'moving_event': 'frame', 'count': n}]
def merge(a, b):
    for k, v in b.items():
        if isinstance(v, dict) and isinstance(a.get(k), dict): merge(a[k], v)
        else: a[k] = v
merge(game, json.loads(sys.argv[3] or '{}'))
print(json.dumps({'GAME': game}))" "$GAMES/$1.json" "${2:-0}" "${GAME_OVERRIDES:-}" |
    curl -s -o /dev/null -X PATCH -H "x-token: $ADMIN_TOKEN" -H "Content-Type: application/json" -d @- "localhost:$PORT/api/configs"
  sleep 2
}

# start_agent <script> <name> <log>: start one agent in the background (with LATENCY_MS), print its pid
start_agent() {
  (cd "$REPO" && HOST="http://localhost:$PORT" TOKEN= NAME="$2" LATENCY_MS="${LATENCY_MS:-0}" \
    exec node --import "$TEST_DIR/latency.mjs" "$1") > "$3" 2>&1 &
  echo $!
}

# play <script> <nAgents> <seconds> <tag>: run nAgents copies named <tag>_1..n, logs in $LOGS/<tag>-i.log,
# print the summed score of the team
play() {
  local script=$1 n=$2 secs=$3 tag=$4 pids="" i scores
  for i in $(seq 1 "$n"); do
    pids="$pids $(start_agent "$script" "${tag}_$i" "$LOGS/$tag-$i.log")"
  done
  sleep "$secs"
  scores=$(curl -s "localhost:$PORT/api/agents")   # before killing: disconnected agents may disappear
  kill $pids 2>/dev/null; wait $pids 2>/dev/null
  echo "$scores" | python3 -c "import json,sys; print(sum(a['score'] for a in json.load(sys.stdin) if a['name'].startswith('${tag}_')))" 2>/dev/null || echo NA
}

# count <pattern> <tag>: matching lines in the logs of a run
count() { cat "$LOGS/$2"-*.log | grep -c -- "$1"; }
