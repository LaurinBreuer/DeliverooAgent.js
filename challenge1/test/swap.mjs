// Scenario test for swapping when full, run by swap.sh: an admin places parcels next to our agent.
//   node challenge1/test/swap.mjs <agent name> <first reward> <second reward>
// 1. a parcel worth <first> is placed 1–2 steps from the agent, and picked up (capacity 1: full)
// 2. a parcel worth <second> is placed 2 steps from the agent
// Prints what happened in the next seconds, one JSON line: whether the first was put down, the second picked up,
// and how often the first was picked up again (back-and-forth swaps).
import { DjsConnect } from "@unitn-asa/deliveroo-js-sdk/client";

const [name, firstReward, secondReward] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])];
const socket = DjsConnect(`http://localhost:${process.env.PORT ?? 8080}`, process.env.ADMIN_TOKEN);
const sleep = (/** @type {number} */ ms) => new Promise((res) => setTimeout(res, ms));

/** @type { Map<string, string> } */
const tiles = new Map();
socket.onMap((w, h, ts) => ts.forEach((t) => tiles.set(`${t.x}_${t.y}`, String(t.type))));
/** @type { any[] } */
let agents = [];
/** @type { any[] } */
let parcels = [];
socket.onSensing((s) => {
  agents = s.agents ?? agents;
  parcels = s.parcels ?? parcels;
});

/** walkable tiles, not delivery, at exactly `n` steps (Manhattan) from `from` */
function tilesAt(/** @type {{x:number,y:number}} */ from, /** @type {number} */ n) {
  return Array.from(tiles.entries())
    .filter(([, type]) => type != "0" && type != "2")
    .map(([k]) => k.split("_").map(Number))
    .filter(([x, y]) => Math.abs(x - Math.round(from.x)) + Math.abs(y - Math.round(from.y)) == n)
    .map(([x, y]) => ({ x, y }));
}

/** @type { function ({x:number,y:number,reward:number}): Promise<any> } */
const create = (p) => new Promise((res) => socket.emit("parcel", "create", p, res));

async function waitFor(/** @type {() => any} */ condition, /** @type {number} */ ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const v = condition();
    if (v) return v;
  }
}

const me = await waitFor(() => agents.find((a) => a.name == name && a.x !== undefined), 10000);
if (!me) throw new Error("agent not found: " + name);
await sleep(1500); // let the agent settle (it may start exploring)
const at1 = agents.find((a) => a.id == me.id) ?? me;
const first = (await create({ ...tilesAt(at1, 1)[0], reward: firstReward })).parcel;
const carriedFirst = await waitFor(() => parcels.find((p) => p.id == first.id && p.carriedBy == me.id), 5000);
if (!carriedFirst) throw new Error("first parcel not picked up");
const at2 = agents.find((a) => a.id == me.id) ?? me;
const second = (await create({ ...tilesAt(at2, 2)[0], reward: secondReward })).parcel;

let firstPutDown = false, firstPickedAgain = 0, secondPickedUp = false, wasCarried = true;
for (const end = Date.now() + 6000; Date.now() < end; await sleep(50)) {
  const f = parcels.find((p) => p.id == first.id);
  const carried = f?.carriedBy == me.id;
  if (f && !carried && wasCarried) firstPutDown = true; // put down without delivering (it is still there)
  if (carried && !wasCarried) firstPickedAgain++;
  wasCarried = carried;
  if (parcels.find((p) => p.id == second.id)?.carriedBy == me.id) secondPickedUp = true;
}
console.log(JSON.stringify({ first: firstReward, second: secondReward, firstPutDown, secondPickedUp, firstPickedAgain }));
process.exit(0);
