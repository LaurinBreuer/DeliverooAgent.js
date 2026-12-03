// Measures the round trip to a Deliveroo.js server, to pick a realistic LATENCY_MS for the benchmark.
//   node challenge1/test/rtt.mjs             uses HOST and TOKEN from .env (e.g. the course server)
//   HOST=http://localhost:8080 TOKEN= NAME=rtt node challenge1/test/rtt.mjs
//   add --no-move to only measure pickups (the agent then does not move at all)
// Pickups on an empty tile are answered at once: their round trip is the network round trip.
// Moves are answered when the move is done: their round trip is the server move duration plus the network.
// The agent joins the game for a few seconds; moves go back and forth around its spawn tile.
import "dotenv/config";
import { DjsConnect } from "@unitn-asa/deliveroo-js-sdk/client";

const SAMPLES = 20;
const moving = !process.argv.includes("--no-move");
const socket = DjsConnect();

/** @type { function (number[]): string } median, 10th and 90th percentile */
function summary(ms) {
  const s = [...ms].sort((a, b) => a - b);
  const at = (/** @type {number} */ q) => s[Math.min(s.length - 1, Math.floor(q * s.length))].toFixed(0);
  return `median ${at(0.5)} ms (p10 ${at(0.1)}, p90 ${at(0.9)}, n=${s.length})`;
}

/** @type { function (() => Promise<any>): Promise<number> } */
async function timed(action) {
  const start = performance.now();
  await action();
  return performance.now() - start;
}

socket.onConnect(async () => {
  await socket.me;
  await new Promise((res) => setTimeout(res, 1000)); // let the map and first sensing arrive

  const pickups = [];
  for (let i = 0; i < SAMPLES; i++) pickups.push(await timed(() => socket.emitPickup()));
  console.log("pickup round trip (network):", summary(pickups));

  if (moving) {
    /** @type { Array<['up','down'] | ['right','left']> } */
    const pairs = [["up", "down"], ["right", "left"]];
    const moves = [];
    for (const [there, back] of pairs) {
      for (let i = 0; moves.length < SAMPLES && i < SAMPLES; i++) {
        let ok = false;
        moves.push(await timed(async () => (ok = !!(await socket.emitMove(there)))));
        if (!ok) break; // blocked this way: try the other axis
        moves.push(await timed(() => socket.emitMove(back)));
      }
    }
    if (moves.length) {
      console.log("move round trip (server move + network):", summary(moves));
      const median = (/** @type {number[]} */ xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
      console.log("server move duration ≈", (median(moves) - median(pickups)).toFixed(0), "ms");
    } else console.log("could not move from the spawn tile: no move samples");
  }

  console.log(`→ benchmark with LATENCY_MS=${Math.round([...pickups].sort((a, b) => a - b)[SAMPLES >> 1])}`);
  process.exit(0);
});

setTimeout(() => {
  console.error("timed out: is the server reachable (VPN / campus network)?");
  process.exit(1);
}, 20000);
