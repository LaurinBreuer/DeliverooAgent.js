// Offline check of the agent's planner, without a server: loads agent.js with a stub socket,
// feeds it a game map and prints the path costs from a position.
// Legend: @ me, O opponent, C crate, B crate on a bottleneck, X crate on a stuck tile; the number is the path cost.
// usage: node challenge1/test/offline.mjs <game.json> <x> <y> [agent.js] [--opponent x,y]... [--to x,y]
//   --opponent  an opponent in sight on that tile (repeatable)
//   --to        also print the cost and first move to that tile
//   --explore   also print where Explore would go
//   --spot      also print the waiting spot (spawners in sight, steps to delivery)
import { readFileSync } from "fs";
import { fileURLToPath, pathToFileURL } from "url";

/** @type { function (string): {x:number, y:number}[] } values of a repeatable `--flag x,y` */
const flag = (name) =>
  process.argv.flatMap((a, i) => (a == name ? [process.argv[i + 1]] : [])).map((v) => {
    const [x, y] = v.split(",").map(Number);
    return { x, y };
  });
const SWITCHES = ["--explore", "--spot"];
const positional = process.argv
  .slice(2)
  .filter((a, i, all) => !a.startsWith("--") && !(all[i - 1]?.startsWith("--") && !SWITCHES.includes(all[i - 1])));
const [gameFile, mx, my, agentFile = fileURLToPath(new URL("../agent.js", import.meta.url))] = positional;
if (!gameFile) {
  console.log("usage: node challenge1/test/offline.mjs <game.json> <x> <y> [agent.js] [--opponent x,y]... [--to x,y]");
  process.exit(1);
}

// agent source without connection and control loop, with its internals exposed
const src =
  readFileSync(agentFile, "utf8")
    .replace('import "dotenv/config";', "")
    .replace(/import \{ DjsConnect \}.*\n/, "")
    .replace('from "./stats.js"', `from "${new URL("stats.js", pathToFileURL(agentFile))}"`)
    .replace("const socket = DjsConnect();", "const socket = globalThis.__stub;")
    .replace("myAgent.loop();", "")
    .replace("process.argv[2] ??", "") +
  "\nglobalThis.__api = { me, crates, stuckTiles: () => stuckTiles, bottlenecks: () => bottlenecks, key, fromKey, pathsFromMe, nearestDelivery, exploreTarget, chooseSpot, spotSpawners: () => spotSpawners, toDelivery: () => toDelivery, tiles };";
/** @type { Record<string, Function[]> } */
const handlers = {};
// every socket.onX(fn) registers fn under 'onX'
// @ts-ignore
globalThis.__stub = new Proxy({}, { get: (_, name) => (/** @type {Function} */ fn) => (handlers[String(name)] ??= []).push(fn) });
await import("data:text/javascript;base64," + Buffer.from(src).toString("base64"));
// @ts-ignore
const api = globalThis.__api;

// map rows are stored top to bottom, 2 characters per tile
const rows = JSON.parse(readFileSync(gameFile, "utf8")).map.tiles;
const H = rows.length;
const W = rows[0].length / 2;
const tiles = [];
rows.forEach((/** @type {string} */ r, /** @type {number} */ i) => {
  for (let x = 0; x < W; x++) tiles.push({ x, y: H - 1 - i, type: r.slice(2 * x, 2 * x + 2).trim() });
});
handlers.onMap.forEach((f) => f(W, H, tiles));

Object.assign(api.me, { x: Number(mx), y: Number(my), id: "me" });
const opponents = flag("--opponent");
if (opponents.length) {
  // one sensing event with the opponents in sight (and the crates where they are believed to be)
  const sensing = {
    agents: opponents.map((o, i) => ({ id: `opponent${i}`, ...o })),
    parcels: [],
    crates: Array.from(api.crates).map(api.fromKey),
  };
  handlers.onSensing.forEach((f) => f(sensing));
}
const opponentAt = new Set(opponents.map(api.key));
const paths = api.pathsFromMe();
console.log("nearest delivery", JSON.stringify(api.nearestDelivery()));
for (let y = H - 1; y >= 0; y--) {
  let row = "";
  for (let x = 0; x < W; x++) {
    const k = api.key({ x, y });
    const crate = api.stuckTiles().has(k) ? "X" : api.bottlenecks().has(k) ? "B" : "C";
    const symbol = k == api.key(api.me) ? "@" : opponentAt.has(k) ? "O" : api.crates.has(k) ? crate : (api.tiles.get(k) ?? " ")[0];
    row += symbol + (paths.has(k) ? String(paths.get(k).steps).padStart(3) : "   ") + " ";
  }
  console.log(row);
}
for (const to of flag("--to")) {
  const p = paths.get(api.key(to));
  console.log(`to ${api.key(to)}: cost ${p?.steps ?? "unreachable"}, first move ${p?.first ?? "-"}`);
}
if (process.argv.includes("--explore")) {
  const t = api.exploreTarget();
  console.log(`explore: ${t ? api.key(t) : "nothing"}`);
}
if (process.argv.includes("--spot")) {
  const t = api.chooseSpot();
  if (!t) console.log("spot: none");
  else {
    const k = api.key(t);
    const seen = api.spotSpawners().get(k)?.length ?? 0;
    const best = Math.max(0, ...Array.from(api.spotSpawners().values(), (l) => l.length));
    console.log(`spot: ${k}, ${seen} spawners in sight (most from any tile: ${best}), ${api.toDelivery().get(k)?.steps} steps to delivery, expected spawns in sight ${(t.rate * 60).toFixed(1)}/min`);
  }
}
