/**
 * Solid but simpler opponents. They pathfind and deliver. They do not revise, swap, or remember
 * anything outside the current view. ARCHETYPE=greedy|value|patrol.
 */
import "dotenv/config";
import { DjsConnect } from "@unitn-asa/deliveroo-js-sdk/client";
import { nearest, pathTo } from "./nav.js";

const kind = process.env.ARCHETYPE || "greedy";
const token = process.env.TOKEN;
const socket = token
  ? DjsConnect(process.env.HOST, token, process.env.NAME)
  : DjsConnect(process.env.HOST, undefined, process.env.NAME);

const tiles = new Map();
const crates = new Set();
const me = { id: "", x: -1, y: -1 };
let parcels = [];
let agents = [];
let delivery = [];
let spawners = [];
const seen = new Map();
let decayMs = 1000;
let movementMs = 50;
let capacity = Infinity;

const key = ({ x, y }) => `${Math.round(x)}_${Math.round(y)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

socket.onConfig((config) => {
  const g = config?.GAME ?? config ?? {};
  const decay = g.parcels?.decaying_event;
  const clock = Number(config?.CLOCK ?? 50);
  const table = { "1s": 1000, "2s": 2000, "5s": 5000, "10s": 10000 };
  decayMs = decay === "infinite" ? Infinity : decay === "frame" ? clock : (table[decay] ?? 1000);
  movementMs = Number(g.player?.movement_duration) || movementMs;
  const cap = g.player?.capacity;
  capacity = cap == null || Number(cap) < 0 ? Infinity : Number(cap);
});

socket.onMap((_w, _h, list) => {
  tiles.clear();
  delivery = [];
  spawners = [];
  crates.clear();
  for (const t of list ?? []) {
    const type = String(t.type);
    const k = key(t);
    tiles.set(k, type);
    if (type === "2") delivery.push({ x: t.x, y: t.y });
    if (type === "1") spawners.push({ x: t.x, y: t.y });
    if (type === "5!") crates.add(k);
  }
});

socket.onSensing((s) => {
  if (Number.isInteger(s.self?.x) && Number.isInteger(s.self?.y)) {
    me.id = s.self.id;
    me.x = s.self.x;
    me.y = s.self.y;
  }
  parcels = (s.parcels ?? []).filter((p) => p.x != null).map((p) => ({ ...p, x: Math.round(p.x), y: Math.round(p.y) }));
  agents = (s.agents ?? []).filter((a) => a.id !== me.id && a.x != null);
  const visible = new Set((s.positions ?? []).map(key));
  const sensed = new Set((s.crates ?? []).map(key));
  for (const k of visible) {
    seen.set(k, Date.now());
    if (sensed.has(k)) crates.add(k);
    else crates.delete(k);
  }
});

function blocked() {
  const s = new Set();
  for (const a of agents) {
    s.add(`${Math.floor(a.x)}_${Math.floor(a.y)}`);
    s.add(`${Math.ceil(a.x)}_${Math.ceil(a.y)}`);
  }
  s.delete(key(me));
  return s;
}

function carrying() {
  return parcels.filter((p) => p.carriedBy === me.id);
}

function reward(p) {
  return Number(p.reward) || 0;
}

function choose() {
  const bag = carrying();
  const free = parcels.filter((p) => !p.carriedBy && reward(p) > 0);
  const block = blocked();
  const here = { x: me.x, y: me.y };

  const deliverNow = () => {
    const hit = nearest(tiles, crates, block, here, delivery);
    if (!hit) return null;
    return { dirs: hit.dirs, then: "putdown" };
  };

  if (kind === "greedy") {
    if (bag.length) return deliverNow();
    const hit = nearest(tiles, crates, block, here, free);
    if (!hit) return explore(block);
    return { dirs: hit.dirs, then: "pickup" };
  }

  if (kind === "value") {
    const dps = Number.isFinite(decayMs) && decayMs > 0 ? movementMs / decayMs : 0;
    let best = null;
    for (const p of free) {
      const there = pathTo(tiles, crates, block, here, p);
      if (!there) continue;
      const back = nearest(tiles, crates, block, p, delivery);
      if (!back) continue;
      const trip = there.length + back.dirs.length;
      const u = reward(p) - (bag.length + 1) * dps * trip;
      if (!best || u > best.u) best = { u, dirs: there, then: "pickup" };
    }
    const del = bag.length ? deliverNow() : null;
    const delU = bag.reduce((s, p) => s + reward(p), 0) - bag.length * dps * (del?.dirs.length ?? Infinity);
    if (del && (!best || delU >= best.u)) return del;
    if (best && best.u > 0) return best;
    if (bag.length >= capacity && del) return del;
    return explore(block);
  }

  if (bag.length >= Math.min(capacity, 2) || (bag.length && reward(bag[0]) < 8)) {
    const del = deliverNow();
    if (del) return del;
  }
  const ranked = [...spawners].sort((a, b) => (seen.get(key(a)) ?? 0) - (seen.get(key(b)) ?? 0));
  for (const t of ranked) {
    const dirs = pathTo(tiles, crates, block, here, t);
    if (dirs?.length) return { dirs, then: "pickup" };
  }
  return explore(block);
}

function explore(block) {
  if (!spawners.length) return null;
  const t = spawners[Math.floor(Math.random() * spawners.length)];
  const dirs = pathTo(tiles, crates, block, { x: me.x, y: me.y }, t);
  if (!dirs?.length) return null;
  return { dirs, then: "pickup" };
}

async function main() {
  while (me.x < 0 || !tiles.size) await sleep(30);
  let script = [];
  let then = "pickup";
  while (true) {
    if (!script.length) {
      const plan = choose();
      if (!plan) {
        await sleep(50);
        continue;
      }
      script = plan.dirs.slice();
      then = plan.then;
    }
    if (!script.length) {
      if (then === "putdown" && carrying().length) {
        try { await socket.emitPutdown(); } catch { /* retry next loop */ }
      } else if (then === "pickup") {
        try { await socket.emitPickup(); } catch { /* retry next loop */ }
      }
      await sleep(20);
      continue;
    }
    const dir = script[0];
    let moved = false;
    try {
      moved = await socket.emitMove(dir);
    } catch {
      moved = false;
    }
    if (!moved) {
      script = [];
      await sleep(40);
      continue;
    }
    script.shift();
    me.x = moved.x;
    me.y = moved.y;
  }
}

main();
