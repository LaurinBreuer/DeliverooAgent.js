#!/bin/bash
# Scenario test for swapping when full: capacity 1, no decay, no random parcels or NPCs.
# Carrying a parcel worth 10, one worth 40 appears 2 steps away: we must swap. One worth 15: we must not.
# usage: challenge1/test/swap.sh [script=challenge1/agent.js] [reps=3]
source "$(dirname "$0")/common.sh"
SCRIPT=${1:-challenge1/agent.js}; REPS=${2:-3}
export SPOT_MODE=explore   # keep moving: the admin sees positions only in sensing events, sent on changes
export GAME_OVERRIDES='{"npcs":[],"player":{"capacity":1},"parcels":{"max":0,"decaying_event":"infinite"}}'
fails=0
for rep in $(seq 1 "$REPS"); do
  for case in "10 40 true" "10 15 false"; do
    set -- $case
    load_game empty_10 || exit 1
    TAG="s$(date +%s)$RANDOM"
    pid=$(start_agent "$SCRIPT" "$TAG" "$LOGS/$TAG.log")
    result=$(cd "$REPO" && node "$TEST_DIR/swap.mjs" "$TAG" "$1" "$2" > "$LOGS/$TAG-test.log" 2>&1; grep -E '^\{|^Error' "$LOGS/$TAG-test.log" | tail -1)
    kill $pid 2>/dev/null; wait $pid 2>/dev/null
    ok=$(echo "$result" | python3 -c "import json,sys
try: r = json.loads(sys.stdin.read())
except Exception: print('FAIL'); sys.exit()
want = sys.argv[1] == 'true'
# without a swap the first is delivered, and the second may be picked up afterwards: only the put-down tells
good = r['firstPutDown'] == want and (r['secondPickedUp'] or not want) and r['firstPickedAgain'] == 0
print('ok' if good else 'FAIL')" "$3")
    [ "$ok" = ok ] || fails=$((fails + 1))
    echo "$ok  carrying $1, $2 appears (swap expected: $3): $result   ($LOGS/$TAG.log)"
  done
done
echo "$fails failed"
[ "$fails" = 0 ]
