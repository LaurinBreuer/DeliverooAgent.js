#!/bin/bash
# Benchmark: one copy of <script> ("us") against NPCS server NPCs and BASELINES copies of the frozen baseline,
# on every map and latency, REPS times. One CSV row per run in results/bench.csv:
#   label,game,latency_ms,rep,secs,score_per_min,rank,agents,baseline_score_per_min,idle_pct,waiting_pct,step_ms,steps,rejected,tag
# - rank: 1 + number of agents (NPCs and baselines) that scored more than us
# - baseline_score_per_min: mean of the baseline copies in the same run (same map and parcels: the fairest comparison)
# - idle_pct, waiting_pct, step_ms, steps, rejected: from our STATS lines (empty for scripts that print none)
# Summarise with: python3 challenge1/test/summary.py challenge1/test/results/bench.csv [label ...]
#
# usage: challenge1/test/bench.sh <script> <label> [reps=3] [seconds=60]
# env:   MAPS="empty_30 hallways_interconnected circuit_directional long_hallways crossroads"
#        LATENCIES="0 50"  NPCS=10  BASELINES=4  BASELINE=challenge1/baseline.js  CSV=results/bench.csv
# keep the Mac awake (also from system sleep, on AC power): a sleeping machine stalls the runs in flight
if [ -z "$BENCH_AWAKE" ] && command -v caffeinate > /dev/null; then BENCH_AWAKE=1 exec caffeinate -s -i "$0" "$@"; fi
source "$(dirname "$0")/common.sh"
SCRIPT=$1; LABEL=$2; REPS=${3:-3}; SECS=${4:-60}
[ -n "$LABEL" ] || { echo "usage: $0 <script> <label> [reps] [seconds]"; exit 1; }
MAPS=${MAPS:-"empty_30 hallways_interconnected circuit_directional long_hallways crossroads"}
LATENCIES=${LATENCIES:-"0 50"}
NPCS=${NPCS:-10}; BASELINES=${BASELINES:-4}; BASELINE=${BASELINE:-challenge1/baseline.js}
CSV=${CSV:-"$RESULTS/bench.csv"}
# Run a snapshot of the script's folder (the agent and its modules): editing the working copy
# while a benchmark runs does not leak into it. Snapshots live in logs/versions/<label>-<time>/.
SNAP="$LOGS/versions/$LABEL-$(date +%s)-$$"   # unique: parallel benchmarks may start in the same second
mkdir -p "$SNAP" && cp "$REPO/$(dirname "$SCRIPT")"/*.js "$SNAP/" || exit 1
SCRIPT="${SNAP#"$REPO"/}/$(basename "$SCRIPT")"
echo "benchmarking snapshot $SCRIPT"
[ -s "$CSV" ] || echo "label,game,latency_ms,rep,secs,score_per_min,rank,agents,baseline_score_per_min,idle_pct,waiting_pct,step_ms,steps,rejected,tag" > "$CSV"

for rep in $(seq 1 "$REPS"); do
  for LATENCY_MS in $LATENCIES; do
    for GAME in $MAPS; do
      load_game "$GAME" "$NPCS" || continue
      TAG="b$(date +%s)$RANDOM"
      pids=""
      for i in $(seq 1 "$BASELINES"); do pids="$pids $(LATENCY_MS=$LATENCY_MS start_agent "$BASELINE" "${TAG}_base$i" "$LOGS/$TAG-base$i.log")"; done
      pids="$pids $(LATENCY_MS=$LATENCY_MS start_agent "$SCRIPT" "${TAG}_us" "$LOGS/$TAG-us.log")"
      sleep "$SECS"
      curl -s "localhost:$PORT/api/agents" > "$LOGS/$TAG-agents.json"   # before killing: disconnected agents may disappear
      kill $pids 2>/dev/null; wait $pids 2>/dev/null
      python3 - "$LOGS/$TAG-agents.json" "$LOGS/$TAG-us.log" "$TAG" "$SECS" "$LABEL,$GAME,$LATENCY_MS,$rep,$SECS" <<'EOF' | tee -a "$CSV"
import json, re, sys
agents_file, log_file, tag, secs, prefix = sys.argv[1:]
per_min = 60 / float(secs)
try:
    agents = json.load(open(agents_file))
    us = next(a["score"] for a in agents if a["name"] == f"{tag}_us")
    base = [a["score"] for a in agents if a["name"].startswith(f"{tag}_base")]
    rank = 1 + sum(a["score"] > us for a in agents if a["name"] != f"{tag}_us")
    result = [f"{us * per_min:.1f}", str(rank), str(len(agents)), f"{sum(base) / len(base) * per_min:.1f}" if base else ""]
except (ValueError, StopIteration, KeyError):
    result = ["NA", "", "", ""]
# our STATS lines: STATS window_ms=5000 steps=46 rejected=1 step_ms=101 idle_ms=240 waiting_ms=0 ...
windows = [dict(re.findall(r"(\w+)=(-?\d+)", line)) for line in open(log_file) if line.startswith("STATS ")]
total = sum(int(w["window_ms"]) for w in windows)
if total:
    s = lambda k: sum(int(w[k]) for w in windows)
    moves = s("steps") + s("rejected")
    step_ms = sum(int(w["step_ms"]) * (int(w["steps"]) + int(w["rejected"])) for w in windows) / moves if moves else 0
    result += [f"{100 * s('idle_ms') / total:.1f}", f"{100 * s('waiting_ms') / total:.1f}", f"{step_ms:.0f}", str(s("steps")), str(s("rejected"))]
else:
    result += [""] * 5
print(",".join([prefix, *result, tag]))
EOF
    done
  done
done
