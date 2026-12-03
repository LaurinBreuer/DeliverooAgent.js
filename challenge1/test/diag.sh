#!/bin/bash
# Diagnostic games: the benchmark setup (us vs NPCS server NPCs + BASELINES copies of the baseline), recorded in full:
#   $LOGS/<tag>-obs.jsonl  god view of the game (observe.mjs)
#   $LOGS/<tag>-us.log     our agent with DEBUG=1 and a timestamp on every line
#   $LOGS/<tag>-agents.json final scores
# then analyse with: python3 challenge1/test/analyze.py <tag>...
# usage: challenge1/test/diag.sh <script> [games=1] [seconds=60]     env: MAPS, LATENCY_MS (default 50), NPCS, BASELINES
if [ -z "$BENCH_AWAKE" ] && command -v caffeinate > /dev/null; then BENCH_AWAKE=1 exec caffeinate -s -i "$0" "$@"; fi
source "$(dirname "$0")/common.sh"
SCRIPT=$1; NGAMES=${2:-1}; SECS=${3:-60}
[ -n "$SCRIPT" ] || { echo "usage: $0 <script> [games] [seconds]"; exit 1; }
MAPS=${MAPS:-"empty_30 hallways_interconnected circuit_directional long_hallways crossroads"}
export LATENCY_MS=${LATENCY_MS:-50}
NPCS=${NPCS:-10}; BASELINES=${BASELINES:-4}; BASELINE=${BASELINE:-challenge1/baseline.js}
for g in $(seq 1 "$NGAMES"); do
  for GAME in $MAPS; do
    load_game "$GAME" "$NPCS" || continue
    TAG="d$(date +%s)$RANDOM"
    (cd "$REPO" && exec node "$TEST_DIR/observe.mjs" "$LOGS/$TAG-obs.jsonl") > /dev/null 2>&1 &
    pids="$!"
    for i in $(seq 1 "$BASELINES"); do pids="$pids $(start_agent "$BASELINE" "${TAG}_base$i" "$LOGS/$TAG-base$i.log")"; done
    pids="$pids $(DEBUG=1 NODE_OPTIONS="--import ./challenge1/test/timestamps.mjs" start_agent "$SCRIPT" "${TAG}_us" "$LOGS/$TAG-us.log")"
    sleep "$SECS"
    curl -s "localhost:$PORT/api/agents" > "$LOGS/$TAG-agents.json"
    kill $pids 2>/dev/null; wait $pids 2>/dev/null
    echo "$TAG $GAME latency=$LATENCY_MS"
  done
done
