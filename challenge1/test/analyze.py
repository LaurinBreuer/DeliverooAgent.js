# Where do the points go? Analyses games recorded by diag.sh (god view + our timestamped DEBUG log).
# usage: python3 challenge1/test/analyze.py <file with diag.sh output> | <tag>:<map> ...   (grouped by map)
#
# Per parcel (god view): when and where it spawned, who picked it up and when, how it ended (delivered, expired).
# Per agent: distances at spawn (walking distance on the map, ignoring arrows and other agents).
# Per intention of ours (DEBUG log): time spent per kind (explore, go_pick_up, go_deliver), and what happened to
# the parcels we gave up on.
import json, re, sys, statistics as st
from collections import defaultdict, deque
from pathlib import Path

LOGS = Path(__file__).parent / "logs"


def bfs_all(walkable, src):
    """walking distance from src to every walkable tile (4-neighbourhood, arrows and agents ignored)"""
    dist = {src: 0}
    q = deque([src])
    while q:
        x, y = q.popleft()
        for n in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
            if n in walkable and n not in dist:
                dist[n] = dist[(x, y)] + 1
                q.append(n)
    return dist


def analyze(tag):
    lines = [json.loads(l) for l in open(LOGS / f"{tag}-obs.jsonl")]
    mapline = next(l for l in lines if "map" in l)
    snaps = [l for l in lines if "parcels" in l]
    walkable = {(t["x"], t["y"]) for t in mapline["map"]["tiles"] if str(t["type"]) != "0"}
    dcache = {}

    def dist(a, b):
        a = (round(a[0]), round(a[1]))
        if a not in dcache:
            dcache[a] = bfs_all(walkable, a)
        return dcache[a].get((round(b[0]), round(b[1])), 999)

    names = {}
    for s in snaps:
        for a in s["agents"]:
            names[a["id"]] = a["name"]
    kind = {i: ("us" if n == f"{tag}_us" else "base" if n.startswith(f"{tag}_base") else "npc") for i, n in names.items()}
    us = next((i for i, k in kind.items() if k == "us"), None)
    t_end = snaps[-1]["t"]

    # parcel lifecycles
    P = {}
    for s in snaps:
        pos = {a["id"]: (a["x"], a["y"]) for a in s["agents"]}
        for p in s["parcels"]:
            q = P.get(p["id"])
            if q is None:
                q = P[p["id"]] = dict(spawn=s["t"], at=(p["x"], p["y"]), reward0=p["reward"], picked=None, by=None,
                                      last=s["t"], carried=False, reward_last=p["reward"], agents_at_spawn=pos)
            q["last"] = s["t"]
            q["reward_last"] = p["reward"]
            q["carried"] = bool(p["carriedBy"])
            if p["carriedBy"] and q["picked"] is None:
                q["picked"], q["by"] = s["t"], p["carriedBy"]
    first_t = snaps[0]["t"]
    for q in P.values():
        q["gone"] = q["last"] < t_end - 500  # disappeared before the end of the recording
        q["fate"] = ("delivered" if q["carried"] else "expired") if q["gone"] else ("carried" if q["carried"] else "free")
        q["spawned_in_game"] = q["spawn"] > first_t + 300  # not already there when recording started

    # distances at spawn
    for q in P.values():
        ds = {i: dist(a, q["at"]) for i, a in q["agents_at_spawn"].items()}
        q["d_us"] = ds.get(us, 999)
        q["nearest"] = min(ds, key=ds.get) if ds else None
        q["d_nearest"] = ds.get(q["nearest"], 999)
        q["rank_us"] = 1 + sum(d < q["d_us"] for i, d in ds.items() if i != us)
        q["d_winner"] = ds.get(q["by"]) if q["by"] else None

    # our intentions (top level: one tab of indentation)
    log = open(LOGS / f"{tag}-us.log").read().splitlines()
    spans, open_ = [], None
    give_ups = []
    for l in log:
        m = re.match(r"(\d+) \t (achieving|succesful|failed) intention (\S+)(.*?)( with plan|$)", l)
        if m:
            t, what, typ, rest = int(m.group(1)), m.group(2), m.group(3), m.group(4).strip()
            if what == "achieving":
                open_ = (t, typ, rest)
            elif open_ and open_[1] == typ:
                outcome = "ok" if what == "succesful" else ("stopped" if "stopped" in l else "failed")
                spans.append((open_[0], t, typ, open_[2], outcome))
                open_ = None
        m = re.match(r"(\d+) Revise: (dropping|switching from) go_pick_up \S+ \S+ (\S+)", l)
        if m:
            give_ups.append((int(m.group(1)), m.group(3), m.group(2)))
    t0 = int(log[0].split()[0]) if log and log[0].split()[0].isdigit() else first_t
    busy = defaultdict(float)
    for a, b, typ, _, _ in spans:
        busy[typ] += (b - a) / 1000
    total_s = (t_end - max(t0, first_t)) / 1000

    # what happened to the parcels we gave up on
    gave = defaultdict(int)
    for t, pid, how in give_ups:
        q = P.get(pid)
        if not q:
            gave["unknown"] += 1
        elif q["by"] and q["by"] != us and q["picked"] <= t + 500:
            gave["taken by " + kind.get(q["by"], "?")] += 1
        elif q["by"] == us:
            gave["we got it later"] += 1
        elif q["fate"] == "expired":
            gave["expired later"] += 1
        else:
            gave["still free afterwards" + (", taken by " + kind.get(q["by"], "?") if q["by"] else "")] += 1

    # our pursuits of a parcel: how did they end
    pursuits = defaultdict(int)
    for a, b, typ, rest, outcome in spans:
        if typ == "go_pick_up":
            pursuits[outcome] += 1

    new = [q for q in P.values() if q["spawned_in_game"]]
    ours = [q for q in P.values() if q["by"] == us]
    scores = {}
    for a in snaps[-1]["agents"]:
        scores[a["id"]] = a["score"]
    return dict(
        tag=tag, total_s=total_s, busy=busy, spans=spans, gave=gave, pursuits=pursuits, parcels=P, new=new, ours=ours,
        us=us, kind=kind, score_us=scores.get(us, 0), scores=scores,
    )


def summarize(games):
    n = len(games)
    pct = lambda a, b: f"{100 * a / b:.0f}%" if b else "-"
    new = [q for g in games for q in g["new"]]
    by = defaultdict(int)
    for g in games:
        for q in g["new"]:
            by["us" if q["by"] == g["us"] else g["kind"].get(q["by"], "nobody") if q["by"] else "nobody"] += 1
    print(f"  games {n}, parcels spawned {len(new)} ({len(new) / n:.0f} per game)")
    print(f"  picked up by: " + ", ".join(f"{k} {v} ({pct(v, len(new))})" for k, v in sorted(by.items(), key=lambda kv: -kv[1])))
    print(f"    (15 agents: 1 us, 4 baseline copies, 10 NPCs; a fair share would be {100 / 15:.0f}% each)")
    exp = [q for q in new if q["fate"] == "expired"]
    print(f"  expired without anyone picking them up: {len(exp)} ({pct(len(exp), len(new))})")

    # was I the nearest at spawn, and did I get it
    near = [(g, q) for g in games for q in g["new"] if q["rank_us"] == 1]
    got_near = sum(q["by"] == g["us"] for g, q in near)
    print(f"  parcels where we were the nearest agent at spawn: {len(near)} ({pct(len(near), len(new))}); we got {got_near} of them ({pct(got_near, len(near))})")
    lost_near = defaultdict(int)
    for g, q in near:
        if q["by"] != g["us"]:
            lost_near["taken by " + g["kind"].get(q["by"], "?") if q["by"] else q["fate"]] += 1
    print(f"    the others: " + ", ".join(f"{k} {v}" for k, v in lost_near.items()))
    ds = [q["d_us"] for q in new if q["d_us"] < 999]
    print(f"  our distance to a new parcel at spawn: median {st.median(ds):.0f} steps; within our sight (< 5): {pct(sum(d < 5 for d in ds), len(ds))}")
    lat_us = [(q["picked"] - q["spawn"]) / 1000 for g in games for q in g["new"] if q["by"] == g["us"]]
    lat_oth = [(q["picked"] - q["spawn"]) / 1000 for g in games for q in g["new"] if q["by"] and q["by"] != g["us"]]
    if lat_us and lat_oth:
        print(f"  time from spawn to pickup: ours median {st.median(lat_us):.1f} s, others {st.median(lat_oth):.1f} s")
    ours = [q for g in games for q in g["ours"]]
    deliv = [q for q in ours if q["fate"] == "delivered"]
    if ours:
        lost = [q["reward0"] - q["reward_last"] for q in deliv]
        print(f"  our parcels: {len(ours)}, delivered {len(deliv)}; reward lost to decay from spawn to delivery: mean {st.mean(lost) if lost else 0:.0f} of {st.mean(q['reward0'] for q in ours):.0f}")
    tot = sum(g["total_s"] for g in games)
    busy = defaultdict(float)
    for g in games:
        for k, v in g["busy"].items():
            busy[k] += v
    rest = tot - sum(busy.values())
    print(f"  our time: " + ", ".join(f"{k} {pct(v, tot)}" for k, v in sorted(busy.items(), key=lambda kv: -kv[1])) + f", no intention {pct(rest, tot)}")
    pur = defaultdict(int)
    gave = defaultdict(int)
    for g in games:
        for k, v in g["pursuits"].items():
            pur[k] += v
        for k, v in g["gave"].items():
            gave[k] += v
    print(f"  our go_pick_up intentions: " + ", ".join(f"{k} {v}" for k, v in pur.items()) + f" ({sum(pur.values()) / n:.0f} per game)")
    print(f"  parcels we gave up on (Revise): " + (", ".join(f"{k} {v}" for k, v in sorted(gave.items(), key=lambda kv: -kv[1])) or "none"))
    # explore while free parcels existed that we were nearest to
    print(f"  our score per game: {st.mean(g['score_us'] for g in games):.0f}; best other: {st.mean(max(v for k, v in g['scores'].items() if k != g['us']) for g in games):.0f}")


if __name__ == "__main__":
    # arguments: files with the lines diag.sh prints ("<tag> <map> latency=<ms>"), or "<tag>:<map>"
    runs = []
    for arg in sys.argv[1:]:
        if Path(arg).is_file():
            runs += [l.split()[:2] for l in open(arg) if l.strip() and not l.startswith("benchmarking")]
        else:
            runs.append(arg.split(":", 1))
    games = defaultdict(list)
    for tag, game in runs:
        try:
            games[game].append(analyze(tag))
        except FileNotFoundError as e:
            print("missing", e)
    for m, gs in games.items():
        print(f"\n== {m}")
        summarize(gs)
