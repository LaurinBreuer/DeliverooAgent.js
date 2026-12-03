/**
 * Belief revision (lab 2). Sensing only writes facts. No path search here.
 * Absence of a percept matters only inside sensing.positions.
 */

export const state = {
  me: { id: "", name: "", x: -1, y: -1, score: 0 },
  game: {
    decayMs: 1000,
    movementMs: 50,
    capacity: Infinity,
    observationDistance: 5,
    clock: 50,
  },
  /** @type {Map<string, string>} */
  tiles: new Map(),
  /** @type {Set<string>} */
  walkable: new Set(),
  /** @type {{x:number,y:number}[]} */
  delivery: [],
  /** @type {{x:number,y:number}[]} */
  spawners: [],
  /** @type {Set<string>} */
  crates: new Set(),
  /** @type {Set<string>} */
  bottlenecks: new Set(),
  /** @type {Map<string, {id:string,x:number,y:number,carriedBy?:string,rewardAtSeen:number,seenAt:number}>} */
  parcels: new Map(),
  /** @type {Map<string, {id:string,x:number,y:number,seenAt:number}>} */
  agents: new Map(),
  /** @type {Map<string, number>} */
  seenAt: new Map(),
  /** @type {Map<string, number>} */
  heat: new Map(),
  heatTick: 0,
  blockRev: 0,
  blockSig: "",
  mapRev: 0,
  chaseId: "",
  urgent: false,
  ready: false,
};

const CLOCK_MS = { "1s": 1000, "2s": 2000, "5s": 5000, "10s": 10000, "1m": 60000, "1h": 3600000 };

export const key = ({ x, y }) => `${Math.round(x)}_${Math.round(y)}`;

export function rewardOf(p) {
  if (!Number.isFinite(state.game.decayMs)) return p.rewardAtSeen;
  const lost = (Date.now() - p.seenAt) / state.game.decayMs;
  return Math.max(0, p.rewardAtSeen - lost);
}

export function decayPerStep() {
  if (!Number.isFinite(state.game.decayMs) || state.game.decayMs <= 0) return 0;
  return state.game.movementMs / state.game.decayMs;
}

export function carried() {
  return [...state.parcels.values()].filter((p) => p.carriedBy === state.me.id && rewardOf(p) > 0);
}

export function freeParcels() {
  return [...state.parcels.values()].filter((p) => !p.carriedBy && rewardOf(p) > 0);
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function applyConfig(config) {
  const g = config?.GAME ?? config ?? {};
  const parcels = g.parcels ?? {};
  const player = g.player ?? {};
  const decay = parcels.decaying_event;
  const clock = num(config?.CLOCK ?? g.clock ?? g.CLOCK, state.game.clock);
  state.game.clock = clock;
  state.game.decayMs = decay === "infinite" ? Infinity : decay === "frame" ? clock : (CLOCK_MS[decay] ?? 1000);
  state.game.movementMs = num(player.movement_duration, state.game.movementMs);
  const cap = player.capacity;
  state.game.capacity = cap == null || Number(cap) < 0 ? Infinity : Number(cap);
  state.game.observationDistance = num(player.observation_distance, state.game.observationDistance);
  console.log(
    "config",
    JSON.stringify({
      movementMs: state.game.movementMs,
      decayMs: state.game.decayMs,
      capacity: state.game.capacity,
      observationDistance: state.game.observationDistance,
    }),
  );
}

function tileType(raw) {
  return String(raw ?? "0");
}

function rebuildStatic() {
  state.walkable.clear();
  state.delivery = [];
  state.spawners = [];
  for (const [k, type] of state.tiles) {
    if (type === "0") continue;
    state.walkable.add(k);
    const [x, y] = k.split("_").map(Number);
    if (type === "2") state.delivery.push({ x, y });
    if (type === "1") state.spawners.push({ x, y });
  }
  state.bottlenecks = articulations();
  state.mapRev++;
  state.blockRev++;
}

/** Undirected articulation points: removing the tile splits the walkable graph. */
function articulations() {
  const nodes = [...state.walkable];
  const adj = new Map(nodes.map((k) => [k, []]));
  for (const k of nodes) {
    const [x, y] = k.split("_").map(Number);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const n = `${x + dx}_${y + dy}`;
      if (n > k && adj.has(n)) {
        adj.get(k).push(n);
        adj.get(n).push(k);
      }
    }
  }
  let time = 0;
  const disc = new Map();
  const low = new Map();
  const parent = new Map();
  const ap = new Set();
  const dfs = (u) => {
    disc.set(u, time);
    low.set(u, time);
    time++;
    let children = 0;
    for (const v of adj.get(u)) {
      if (!disc.has(v)) {
        children++;
        parent.set(v, u);
        dfs(v);
        low.set(u, Math.min(low.get(u), low.get(v)));
        if (!parent.has(u) && children > 1) ap.add(u);
        if (parent.has(u) && low.get(v) >= disc.get(u)) ap.add(u);
      } else if (v !== parent.get(u)) {
        low.set(u, Math.min(low.get(u), disc.get(v)));
      }
    }
  };
  for (const k of nodes) if (!disc.has(k)) dfs(k);
  return ap;
}

function ingestTiles(tiles) {
  let cratesChanged = false;
  for (const t of tiles) {
    const type = tileType(t.type);
    const k = key(t);
    state.tiles.set(k, type);
    if (type === "5!" || type === "5!") {
      if (!state.crates.has(k)) {
        state.crates.add(k);
        cratesChanged = true;
      }
    }
  }
  rebuildStatic();
  if (cratesChanged) state.blockRev++;
}

function bumpBlocks() {
  const parts = [];
  for (const a of state.agents.values()) {
    parts.push(`${a.id}:${Math.floor(a.x)}:${Math.floor(a.y)}:${Math.ceil(a.x)}:${Math.ceil(a.y)}`);
  }
  parts.sort();
  const crates = [...state.crates].sort().join(",");
  const sig = `${parts.join("|")}#${crates}`;
  if (sig !== state.blockSig) {
    state.blockSig = sig;
    state.blockRev++;
  }
}

function onSensing(sensing) {
  const now = Date.now();
  if (sensing.self) {
    const s = sensing.self;
    if (s.id) state.me.id = s.id;
    if (s.name) state.me.name = s.name;
    if (s.score != null) state.me.score = s.score;
    if (Number.isInteger(s.x) && Number.isInteger(s.y)) {
      state.me.x = s.x;
      state.me.y = s.y;
      state.ready = state.walkable.size > 0;
    }
  }

  const visible = new Set((sensing.positions ?? []).map((p) => key(p)));
  for (const k of visible) state.seenAt.set(k, now);

  const seenParcels = new Set();
  for (const p of sensing.parcels ?? []) {
    if (p?.id == null || p.x == null || p.y == null) continue;
    seenParcels.add(p.id);
    const prev = state.parcels.get(p.id);
    const x = Math.round(p.x);
    const y = Math.round(p.y);
    state.parcels.set(p.id, {
      id: p.id,
      x,
      y,
      carriedBy: p.carriedBy || undefined,
      rewardAtSeen: Number(p.reward) || 0,
      seenAt: now,
    });
    if (!p.carriedBy && state.tiles.get(key({ x, y })) === "1" && !prev) {
      state.heat.set(key({ x, y }), (state.heat.get(key({ x, y })) ?? 0) + 1);
    }
  }
  for (const [id, p] of state.parcels) {
    if (p.carriedBy === state.me.id) continue;
    if (rewardOf(p) <= 0) {
      state.parcels.delete(id);
      if (id === state.chaseId) state.urgent = true;
      continue;
    }
    if (visible.has(key(p)) && !seenParcels.has(id)) {
      state.parcels.delete(id);
      if (id === state.chaseId) state.urgent = true;
    }
  }

  const seenAgents = new Set();
  for (const a of sensing.agents ?? []) {
    if (!a?.id || a.id === state.me.id || a.x == null || a.y == null) continue;
    seenAgents.add(a.id);
    state.agents.set(a.id, { id: a.id, x: a.x, y: a.y, seenAt: now });
  }
  const memory = (sensing.agents ?? []).length >= 3 ? 1000 : 2000;
  for (const [id, a] of state.agents) {
    const cells = [`${Math.floor(a.x)}_${Math.floor(a.y)}`, `${Math.ceil(a.x)}_${Math.ceil(a.y)}`];
    const covered = cells.every((k) => visible.has(k));
    if (now - a.seenAt > memory || (covered && !seenAgents.has(id))) state.agents.delete(id);
  }

  const sensedCrates = new Set((sensing.crates ?? []).map((c) => key(c)));
  for (const k of visible) {
    if (sensedCrates.has(k)) state.crates.add(k);
    else if (state.crates.delete(k)) state.urgent = true;
  }
  for (const k of sensedCrates) state.crates.add(k);

  if (now - state.heatTick > 60000) {
    state.heatTick = now;
    for (const [k, v] of state.heat) state.heat.set(k, v / 2);
  }
  bumpBlocks();
}

export function noteCarried(ids) {
  const now = Date.now();
  for (const id of ids) {
    const p = state.parcels.get(id);
    if (p) {
      p.carriedBy = state.me.id;
      p.x = state.me.x;
      p.y = state.me.y;
    } else {
      state.parcels.set(id, {
        id,
        x: state.me.x,
        y: state.me.y,
        carriedBy: state.me.id,
        rewardAtSeen: 1,
        seenAt: now,
      });
    }
  }
}

export function noteDropped(ids, delivered) {
  for (const id of ids) {
    const p = state.parcels.get(id);
    if (!p) continue;
    if (delivered) state.parcels.delete(id);
    else {
      p.carriedBy = undefined;
      p.x = state.me.x;
      p.y = state.me.y;
    }
  }
}

/** Crate slid one step because we walked into it. */
export function notePush(from, dir) {
  const dx = dir === "right" ? 1 : dir === "left" ? -1 : 0;
  const dy = dir === "up" ? 1 : dir === "down" ? -1 : 0;
  const at = key({ x: from.x + dx, y: from.y + dy });
  if (!state.crates.has(at)) return false;
  state.crates.delete(at);
  state.crates.add(key({ x: from.x + 2 * dx, y: from.y + 2 * dy }));
  state.urgent = true;
  bumpBlocks();
  return true;
}

export function attachBeliefs(socket) {
  socket.onConfig(applyConfig);
  socket.onMap((_w, _h, tiles) => {
    state.tiles.clear();
    state.crates.clear();
    ingestTiles(tiles ?? []);
    console.log("map", state.walkable.size, "walkable", state.delivery.length, "delivery", state.crates.size, "crates", state.bottlenecks.size, "bottlenecks");
  });
  socket.onTile((t) => {
    if (t?.x == null) return;
    ingestTiles([t]);
  });
  socket.onSensing(onSensing);
  socket.me?.then((m) => {
    if (!m) return;
    state.me.id = m.id;
    state.me.name = m.name;
  });
}
