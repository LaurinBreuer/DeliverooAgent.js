# Summarises bench.csv per map and latency: mean ± std over the runs of each label.
#   score/min   our score per minute
#   vs base     our score / the baseline copies' mean score in the same runs (1.00 = as good as the baseline)
#   rank        our mean rank among all agents (1 = best)
#   idle%       share of time standing still unintentionally (from our STATS lines)
# usage: python3 challenge1/test/summary.py challenge1/test/results/bench.csv [label ...]
import csv, statistics as st, sys
from collections import defaultdict

rows = [r for r in csv.DictReader(open(sys.argv[1])) if r["score_per_min"] != "NA"]
# implausible runs (machine asleep or overloaded, agents left over): wrong number of agents,
# or our steps much slower than the server move duration plus the simulated latency
usual_agents = st.mode(r["agents"] for r in rows) if rows else None
def plausible(r):
    slow = r["step_ms"] and float(r["step_ms"]) > int(r["latency_ms"]) + 300
    return r["agents"] == usual_agents and not slow
dropped = [r for r in rows if not plausible(r)]
if dropped:
    print(f"dropped {len(dropped)} implausible run(s): " + ", ".join(f"{r['label']} {r['game']} {r['latency_ms']}ms" for r in dropped))

runs = defaultdict(lambda: defaultdict(list))  # (game, latency) -> label -> rows
for r in rows:
    if plausible(r):
        runs[(r["game"], int(r["latency_ms"]))][r["label"]].append(r)
labels = sys.argv[2:] or list(dict.fromkeys(l for v in runs.values() for l in v))


def mean_std(xs, fmt="{:.0f}"):
    if not xs:
        return "-"
    return fmt.format(st.mean(xs)) + " ±" + fmt.format(st.stdev(xs) if len(xs) > 1 else 0)


def cells(rows):
    score = [float(r["score_per_min"]) for r in rows]
    ratio = [float(r["score_per_min"]) / float(r["baseline_score_per_min"]) for r in rows if float(r["baseline_score_per_min"] or 0) > 0]
    rank = [float(r["rank"]) for r in rows]
    idle = [float(r["idle_pct"]) for r in rows if r["idle_pct"]]
    return [mean_std(score), mean_std(ratio, "{:.2f}"), mean_std(rank, "{:.1f}"), mean_std(idle)]


HEAD = ["score/min", "vs base", "rank", "idle%"]
width = 13
print("map".ljust(26) + "lat".rjust(4) + "  " + "".join(f"{l[:width * len(HEAD) - 2]:^{width * len(HEAD)}}" for l in labels))
print(" " * 32 + "".join(h.rjust(width) for _ in labels for h in HEAD))
totals = defaultdict(list)
for (game, latency), by_label in sorted(runs.items(), key=lambda kv: (kv[0][1], kv[0][0])):
    row = f"{game[:25]:<26}{latency:>4}  "
    for l in labels:
        rows = by_label.get(l, [])
        totals[l] += rows
        row += "".join(c.rjust(width) for c in (cells(rows) if rows else ["-"] * len(HEAD)))
    print(row)
print("all".ljust(32) + "".join(c.rjust(width) for l in labels for c in (cells(totals[l]) if totals[l] else ["-"] * len(HEAD))))
