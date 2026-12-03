/**
 * Local matches. Restarts the server between reps so crates do not leak across maps.
 *
 *   node fromScratch/bench/bench.mjs [seconds] [reps]
 *
 * Default is one 40s rep of every scenario. Raise both for a quieter mean.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, createWriteStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DjsConnect } from "@unitn-asa/deliveroo-js-sdk/client";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const PORT = process.env.PORT ?? 8080;
const BASE = `http://localhost:${PORT}`;
const GAMES =
  process.env.DELIVEROO_GAMES ??
  resolve(REPO, "../Deliveroo.js/packages/@unitn-asa/deliveroo-js-assets/assets/games");
const LOGS = join(HERE, "logs");
const RESULTS = join(HERE, "results.csv");
mkdirSync(LOGS, { recursive: true });

const SECS = Number(process.argv[2] ?? 40);
const REPS = Number(process.argv[3] ?? 1);
const ONLY = new Set((process.argv[4] ?? "").split(",").filter(Boolean));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SUITE = [
  { file: "circuit", name: "open" },
  { file: "circuit_directional", name: "oneway" },
  { file: "small_paths", name: "narrow" },
  { file: "crates_maze", name: "crates" },
  { file: "circuit", name: "fast20", patch: { player: { movement_duration: 20 } } },
  { file: "circuit", name: "cap3", patch: { player: { capacity: 3 } } },
  { file: "circuit", name: "fastdecay", patch: { parcels: { decaying_event: "frame", generation_event: "1s" } } },
];

const SCENARIOS = [
  {
    name: "vs-lab4",
    specs: [
      ["us", "fromScratch/agent.js", 1],
      ["lab4", "lab4-ControlLoopIntentionRevision/intention_revision.js", 1],
    ],
  },
  {
    name: "vs-old",
    specs: [
      ["us", "fromScratch/agent.js", 1],
      ["old", "challenge1/agent.js", 1],
    ],
  },
  {
    name: "crowd",
    specs: [
      ["us", "fromScratch/agent.js", 1],
      ["greedy", "fromScratch/bench/opp_greedy.js", 3],
      ["value", "fromScratch/bench/opp_value.js", 3],
      ["patrol", "fromScratch/bench/opp_patrol.js", 3],
    ],
  },
];

function loadGame(file, patch) {
  const game = JSON.parse(readFileSync(join(GAMES, `${file}.json`), "utf8"));
  game.npcs = [];
  if (patch?.player) game.player = { ...game.player, ...patch.player };
  if (patch?.parcels) game.parcels = { ...game.parcels, ...patch.parcels };
  return game;
}

async function adminToken() {
  const res = await fetch(`${BASE}/api/tokens?name=bench-admin`, {
    headers: { password: process.env.ADMIN_PASSWORD ?? "admin" },
  });
  if (!res.ok) throw new Error(`admin token HTTP ${res.status}`);
  const body = await res.json();
  return body.token;
}

async function restartAndLoad(token, game) {
  await new Promise((resolvePromise, reject) => {
    const socket = DjsConnect(BASE, token);
    const timer = setTimeout(() => reject(new Error("restart timeout")), 8000);
    socket.on("restart:complete", () => {
      clearTimeout(timer);
      socket.disconnect?.();
      resolvePromise();
    });
    socket.on("restart:error", (e) => reject(new Error(JSON.stringify(e))));
    socket.onConnect(() => socket.emit("restart"));
  });
  const res = await fetch(`${BASE}/api/configs`, {
    method: "PATCH",
    headers: { "x-token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ GAME: game }),
  });
  if (!res.ok) throw new Error(`load game HTTP ${res.status} ${await res.text()}`);
  await sleep(1500);
}

function spawnAgent(script, name) {
  const log = createWriteStream(join(LOGS, `${name}.log`));
  const child = spawn(process.execPath, [script], {
    cwd: REPO,
    env: {
      ...process.env,
      HOST: BASE,
      NAME: name,
      TOKEN: "",
      CIRCLE: "",
      DOTENV_CONFIG_PATH: join(HERE, ".no-env"),
    },
  });
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  return { child, logPath: join(LOGS, `${name}.log`) };
}

function lastSpeed(logPath) {
  if (!existsSync(logPath)) return null;
  const lines = readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter((l) => l.includes("SPEED"));
  if (!lines.length) return null;
  const raw = lines[lines.length - 1].split("SPEED").pop().trim();
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function match(token, scenario, game) {
  const tag = `m${Date.now().toString(36)}`;
  await restartAndLoad(token, game);
  const procs = [];
  let ourLog = "";
  for (const [label, script, count] of scenario.specs) {
    for (let i = 1; i <= count; i++) {
      const name = `${tag}_${label}_${i}`;
      const spawned = spawnAgent(script, name);
      if (label === "us" && i === 1) ourLog = spawned.logPath;
      procs.push(spawned.child);
    }
  }
  await sleep(SECS * 1000);
  let agents = [];
  try {
    const body = await (await fetch(`${BASE}/api/agents`)).json();
    agents = Array.isArray(body) ? body : (body.agents ?? []);
  } catch {
    agents = [];
  }
  for (const p of procs) p.kill();
  await sleep(400);
  const scores = {};
  for (const [label] of scenario.specs) {
    scores[label] = agents
      .filter((a) => String(a.name ?? "").startsWith(`${tag}_${label}_`))
      .reduce((sum, a) => sum + (a.score ?? 0), 0);
  }
  return { scores, speed: lastSpeed(ourLog) };
}

if (!existsSync(RESULTS)) appendFileSync(RESULTS, "date,scenario,game,secs,rep,label,score,ack,cycle,limit\n");

const token = await adminToken();
const suite = ONLY.size ? SUITE.filter((spec) => ONLY.has(spec.name)) : SUITE;
for (const scenario of SCENARIOS) {
  for (const spec of suite) {
    const game = loadGame(spec.file, spec.patch);
    for (let rep = 1; rep <= REPS; rep++) {
      const { scores, speed } = await match(token, scenario, game);
      const line = `${scenario.name} ${spec.name} rep ${rep}: ${JSON.stringify(scores)} speed ${JSON.stringify(speed)}`;
      console.log(line);
      for (const [label, score] of Object.entries(scores)) {
        appendFileSync(
          RESULTS,
          `${new Date().toISOString()},${scenario.name},${spec.name},${SECS},${rep},${label},${score},${speed?.ack ?? ""},${speed?.cycle ?? ""},${speed?.limit ?? game.player?.movement_duration ?? ""}\n`,
        );
      }
    }
  }
}
console.log("wrote", RESULTS);
process.exit(0);
