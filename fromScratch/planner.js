/**
 * One Dijkstra from me, directed (arrows block entry against the arrow).
 * Result is a parent map, so a full direction list is a walk, not a new search.
 */

import { key, state } from "./beliefs.js";

const MOVES = [
  { direction: "up", dx: 0, dy: 1 },
  { direction: "right", dx: 1, dy: 0 },
  { direction: "down", dx: 0, dy: -1 },
  { direction: "left", dx: -1, dy: 0 },
];

/** Forbidden entry delta: cannot step onto the arrow against its direction. */
const BAN = {
  "→": { dx: -1, dy: 0 },
  "←": { dx: 1, dy: 0 },
  "↑": { dx: 0, dy: -1 },
  "↓": { dx: 0, dy: 1 },
};

export function canEnter(from, to) {
  const ban = BAN[state.tiles.get(key(to))];
  if (!ban) return true;
  return to.x - from.x !== ban.dx || to.y - from.y !== ban.dy;
}

function sliding(k) {
  return String(state.tiles.get(k) ?? "").startsWith("5");
}

let stuckCache = { rev: -1, tiles: new Set() };

/** Crate tiles a crate can never leave (dead end of a sliding corridor). */
function stuckTiles() {
  if (stuckCache.rev === state.mapRev) return stuckCache.tiles;
  const crateTiles = [];
  for (const [k, type] of state.tiles) if (String(type).startsWith("5")) crateTiles.push(k);
  const stuck = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const k of crateTiles) {
      if (stuck.has(k)) continue;
      const [x, y] = k.split("_").map(Number);
      const movable = MOVES.some((m) => {
        const to = `${x + m.dx}_${y + m.dy}`;
        const stand = `${x - m.dx}_${y - m.dy}`;
        return sliding(to) && !stuck.has(to) && state.walkable.has(stand);
      });
      if (!movable) {
        stuck.add(k);
        changed = true;
      }
    }
  }
  stuckCache = { rev: state.mapRev, tiles: stuck };
  return stuck;
}

function occupied() {
  const blocked = new Set();
  const now = Date.now();
  for (const a of state.agents.values()) {
    if (now - a.seenAt > 2000) continue;
    blocked.add(`${Math.floor(a.x)}_${Math.floor(a.y)}`);
    blocked.add(`${Math.ceil(a.x)}_${Math.ceil(a.y)}`);
  }
  blocked.delete(key(state.me));
  return blocked;
}

function search(sources, { reverse = false, avoidAgents = true } = {}) {
  /** @type {Map<string, number>} */
  const dist = new Map();
  /** @type {Map<string, {dir:string, from:string}>} */
  const parent = new Map();
  /** @type {{x:number,y:number}[][]} */
  const buckets = [[]];
  const ahead = new Map();
  const blocked = avoidAgents ? occupied() : new Set();
  const stuck = stuckTiles();
  for (const s of sources) {
    const k = key(s);
    if (!state.walkable.has(k) && !state.delivery.some((d) => key(d) === k)) continue;
    dist.set(k, 0);
    buckets[0].push({ x: s.x, y: s.y });
  }
  for (let cost = 0; cost < buckets.length; cost++) {
    const bucket = buckets[cost];
    if (!bucket) continue;
    for (const cur of bucket) {
      if (dist.get(key(cur)) !== cost) continue;
      for (const m of MOVES) {
        const nxt = reverse
          ? { x: cur.x - m.dx, y: cur.y - m.dy }
          : { x: cur.x + m.dx, y: cur.y + m.dy };
        const from = reverse ? nxt : cur;
        const to = reverse ? cur : nxt;
        const nk = key(nxt);
        if (!state.walkable.has(nk)) continue;
        if (!canEnter(from, to)) continue;
        let step = blocked.has(nk) ? 5 : 1;
        const pushedDir = reverse ? undefined : ahead.get(key(cur));
        const crateOnTo = state.crates.has(key(to)) || pushedDir === m.direction;
        if (crateOnTo) {
          const beyond = { x: to.x + m.dx, y: to.y + m.dy };
          const bk = key(beyond);
          if (!sliding(bk) || state.crates.has(bk) || blocked.has(bk) || stuck.has(bk)) continue;
          step = state.bottlenecks.has(bk) ? 16 : 4;
        }
        const nd = cost + step;
        if (nd < (dist.get(nk) ?? Infinity)) {
          dist.set(nk, nd);
          if (!reverse) {
            parent.set(nk, { dir: m.direction, from: key(cur) });
            if (crateOnTo) ahead.set(nk, m.direction);
            else ahead.delete(nk);
          }
          (buckets[nd] ??= []).push(nxt);
        }
      }
    }
  }
  return { dist, parent };
}

let fwd = { sig: "", dist: new Map(), parent: new Map() };
let back = { sig: "", dist: new Map() };

/** Steps from a tile with crates and arrows, ignoring other agents. */
export function distFrom(x, y) {
  return search([{ x: Math.round(x), y: Math.round(y) }], { avoidAgents: false }).dist;
}

export function fieldFromMe() {
  const sig = `${state.me.x},${state.me.y},${state.blockRev}`;
  if (fwd.sig !== sig && state.me.x >= 0) {
    const found = search([state.me], { avoidAgents: true });
    fwd = { sig, ...found };
  }
  return fwd;
}

export function deliveryField() {
  const sig = `${state.mapRev},${state.blockRev}`;
  if (back.sig !== sig) {
    back = { sig, dist: search(state.delivery, { reverse: true, avoidAgents: false }).dist };
  }
  return back.dist;
}

export function stepsTo(tile) {
  return fieldFromMe().dist.get(key(tile)) ?? Infinity;
}

export function pathDirs(x, y) {
  const field = fieldFromMe();
  const dirs = [];
  let k = key({ x, y });
  const start = key(state.me);
  for (let n = 0; k !== start && n < 5000; n++) {
    const p = field.parent.get(k);
    if (!p) return null;
    dirs.push(p.dir);
    k = p.from;
  }
  if (k !== start) return null;
  dirs.reverse();
  return dirs;
}

function floodCrates(startKey, boxes) {
  const seen = new Set();
  if (!state.walkable.has(startKey) || boxes.has(startKey)) return seen;
  const q = [startKey];
  seen.add(startKey);
  for (let i = 0; i < q.length; i++) {
    const [x, y] = q[i].split("_").map(Number);
    for (const m of MOVES) {
      const k = `${x + m.dx}_${y + m.dy}`;
      if (!state.walkable.has(k) || boxes.has(k) || seen.has(k)) continue;
      if (!canEnter({ x, y }, { x: x + m.dx, y: y + m.dy })) continue;
      seen.add(k);
      q.push(k);
    }
  }
  return seen;
}

function walkAroundCrates(x, y, boxes) {
  const start = key(state.me);
  const goal = `${x}_${y}`;
  const parent = new Map([[start, ""]]);
  const dirOf = new Map();
  const q = [start];
  for (let i = 0; i < q.length; i++) {
    const [cx, cy] = q[i].split("_").map(Number);
    for (const m of MOVES) {
      const k = `${cx + m.dx}_${cy + m.dy}`;
      if (!state.walkable.has(k) || boxes.has(k) || parent.has(k)) continue;
      if (!canEnter({ x: cx, y: cy }, { x: cx + m.dx, y: cy + m.dy })) continue;
      parent.set(k, q[i]);
      dirOf.set(k, m.direction);
      q.push(k);
    }
  }
  if (start !== goal && !parent.has(goal)) return null;
  const dirs = [];
  let k = goal;
  while (k !== start) {
    dirs.push(dirOf.get(k));
    k = parent.get(k);
  }
  dirs.reverse();
  return dirs;
}

/** First push of a short search that clears a corridor to delivery. Crates are walls until pushed. */
export function openingPush() {
  if (state.me.x < 0 || !state.delivery.length) return null;
  const goal = key(state.delivery[0]);
  const boxes0 = new Set(state.crates);
  const me0 = key(state.me);
  if (floodCrates(me0, boxes0).has(goal)) return null;
  const corridor = new Set();
  const parent = new Map([[me0, ""]]);
  const q = [me0];
  for (let i = 0; i < q.length; i++) {
    const [x, y] = q[i].split("_").map(Number);
    for (const m of MOVES) {
      const k = `${x + m.dx}_${y + m.dy}`;
      if (!state.walkable.has(k) || parent.has(k)) continue;
      parent.set(k, q[i]);
      q.push(k);
    }
  }
  let c = parent.has(goal) ? goal : "";
  while (c) {
    corridor.add(c);
    c = parent.get(c);
  }
  const queue = [{ boxes: boxes0, me: me0, first: null, score: 0 }];
  const seen = new Set([[...boxes0].sort().join(",")]);
  let progress = null;
  for (let expanded = 0; queue.length && expanded < 80; expanded++) {
    let bi = 0;
    for (let i = 1; i < queue.length; i++) if (queue[i].score > queue[bi].score) bi = i;
    const cur = queue.splice(bi, 1)[0];
    const area = floodCrates(cur.me, cur.boxes);
    if (cur.first && area.has(goal)) {
      progress = cur.first;
      break;
    }
    for (const ck of cur.boxes) {
      const [x, y] = ck.split("_").map(Number);
      for (const m of MOVES) {
        const beyond = `${x + m.dx}_${y + m.dy}`;
        const stand = `${x - m.dx}_${y - m.dy}`;
        if (!sliding(beyond) || cur.boxes.has(beyond) || !area.has(stand)) continue;
        const next = new Set(cur.boxes);
        next.delete(ck);
        next.add(beyond);
        const sig = [...next].sort().join(",");
        if (seen.has(sig)) continue;
        seen.add(sig);
        const area2 = floodCrates(ck, next);
        let score = 0;
        for (const t of area2) if (corridor.has(t)) score++;
        if (area2.has(goal)) score += 100;
        const dirs = cur.first ? null : walkAroundCrates(stand.split("_")[0], stand.split("_")[1], cur.boxes);
        const first = cur.first || (dirs && { id: `open:${ck}`, dirs: [...dirs, m.direction] });
        if (first && (!progress || score > progress.score)) progress = { ...first, score };
        queue.push({ boxes: next, me: ck, first, score });
      }
    }
  }
  if (!progress?.dirs?.length) return null;
  return { id: progress.id, dirs: progress.dirs };
}

export function nearestDeliverySteps() {
  const dist = fieldFromMe().dist;
  let best = Infinity;
  for (const t of state.delivery) {
    const s = dist.get(key(t));
    if (s != null && s < best) best = s;
  }
  return best;
}

export function nearestDelivery() {
  const dist = fieldFromMe().dist;
  let best = null;
  let bestS = Infinity;
  for (const t of state.delivery) {
    const s = dist.get(key(t));
    if (s != null && s < bestS) {
      bestS = s;
      best = t;
    }
  }
  return best ? { tile: best, steps: bestS } : null;
}

export function degree(k) {
  const [x, y] = k.split("_").map(Number);
  let n = 0;
  for (const m of MOVES) {
    const nxt = { x: x + m.dx, y: y + m.dy };
    if (state.walkable.has(key(nxt)) && canEnter({ x, y }, nxt)) n++;
  }
  return n;
}

export { MOVES };
