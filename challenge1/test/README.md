# challenge1 tests

Scripts to test `challenge1/agent.js` against a **local** Deliveroo.js server.
Run them from the repository root.

Requirements:
- a local server, by default on port 8080 (`PORT=8081 ...` to use another one)
- `ADMIN_TOKEN` in `.env`: the scripts restart the server and load maps
- the game files of the Deliveroo.js checkout next to this repository
  (`../../Deliveroo.js/packages/@unitn-asa/deliveroo-js-assets/assets/games`), or `DELIVEROO_GAMES=<folder>`

Every run first restarts the server: loading a map alone keeps the crates of the previous map.
Logs go to `logs/`, CSV results to `results/` (both git-ignored).

| Script | What it does |
|---|---|
| `bench.sh <script> <label> [reps=3] [secs=60]` | **the benchmark**: our agent vs 10 server NPCs + 4 copies of `challenge1/baseline.js`, on 5 maps (open, corridors, one-way, long corridors, capacity 1), at 0 and 50 ms latency → `results/bench.csv`. The crate maps are too small for 16 agents: check crates with `run.sh crates_maze 60 1` |
| `summary.py results/bench.csv [labels]` | per map and latency: our score/min, score vs the baseline copies, rank, idle %, mean ± std per label |
| `run.sh <game> [secs] [agents] [script]` | one scenario, with per-agent diagnostics (deliveries, pushes, blocks) |
| `ab.sh <game> <agents> <reps> label:script ...` | alternates versions on one scenario → `results/ab.csv` |
| `rtt.mjs [--no-move]` | measures the round trip to the server in `.env` (e.g. the course server): run it once on campus/VPN to pick `LATENCY_MS` |
| `latency.mjs` | preload simulating network latency: `LATENCY_MS=50 node --import ./challenge1/test/latency.mjs <agent>` (all scripts here use it); `LATENCY_JITTER_MS` adds random delay, messages kept in order. The course server (2026-12-07, VPN) is about `LATENCY_MS=190 LATENCY_JITTER_MS=80` |
| `diag.sh <script> [games] [secs]` | recorded games (benchmark setup, 50 ms): god view of the whole game, our timestamped DEBUG log, final scores; prints `<tag> <map>` per game |
| `analyze.py <diag output file>` | where the points go, per map: who picked up which parcels, distances at spawn, our time per intention, parcels per delivery |
| `observe.mjs` / `timestamps.mjs` | used by `diag.sh`: admin recorder of every parcel and agent; preload putting a timestamp on every log line |
| `swap.sh [script] [reps=3]` | scenario test for swapping when full: capacity 1, no decay, an admin places a parcel worth 10 for us to pick up, then one worth 40 (swap expected) or 15 (no swap) 2 steps away (`swap.mjs`) |
| `node dump.mjs` | prints the live map with the crates and agents in sight |
| `node offline.mjs <game.json> <x> <y>` | prints the agent's path costs from a position on a map, no server needed |

Benchmark settings (env): `MAPS`, `LATENCIES` (default `"0 50"`), `NPCS` (10), `BASELINES` (4), `BASELINE`, `CSV`,
`GAME_OVERRIDES` (JSON merged into each game, e.g. `'{"parcels":{"decaying_event":"infinite"}}'` for maps without decay).

Example, compare the working copy with the last recorded run:

```bash
challenge1/test/bench.sh challenge1/agent.js t02
python3 challenge1/test/summary.py challenge1/test/results/bench.csv t01 t02
```

The agent prints a `STATS` line every 5 s (steps, rejected steps, step time, pace, idle and waiting time, see `challenge1/stats.js`);
`DEBUG=1` adds the per-iteration deliberation logs. Environment variables reach every agent a script starts, e.g.
`PIPELINE=0 challenge1/test/bench.sh challenge1/agent.js nopipe` benchmarks without pipelined steps (default: automatic, on with latency; `PIPELINE=1` forces them; the baseline ignores it).

`offline.mjs` also takes `--opponent x,y` (repeatable), `--to x,y` (cost and first move to a tile) and `--explore`
(where Explore would go), e.g. to check congestion detours without a server.

Results vary a lot between runs (random spawns and parcels): compare means over several runs, not single runs.
"vs base" compares with the baseline copies **in the same runs**, so it is less noisy than score/min across runs.
