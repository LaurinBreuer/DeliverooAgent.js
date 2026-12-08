import "dotenv/config";
import { DjsConnect } from "@unitn-asa/deliveroo-js-sdk/client";
import { stats } from "./stats.js";

/**
 * BDI agent for the first challenge.
 * Forked from lab4-ControlLoopIntentionRevision/intention_revision.js
 *
 * Usage: node challenge1/agent.js [revise|replace|queue]   (default: revise)
 * Env: DEBUG=1 logs every deliberation step; a STATS line is printed every 5 s regardless (see stats.js).
 *      PIPELINE=auto (default) pipelines steps when there is network latency, PIPELINE=1 always, 0 never (see PathMove).
 *      PIPELINE_DEPTH=<n> forces how many steps may be in flight; default: enough to cover the acknowledgement time.
 *      KEEP_COLLECTING=0 delivers after every pickup instead of collecting more near the spawners (see keepCollecting).
 *      SPOT_MODE=stand / explore forces waiting on spots / exploring; auto (default) decides per map (see standOnSpots).
 *      SWAP=0 never swaps a carried parcel for a better one when full (see GoSwap).
 *
 * Changes w.r.t. the lab4 agent:
 * - capacity -1 means infinite (it used to disable pickups)
 * - one-way tiles (↑ → ↓ ←): directed BFS, and a reverse BFS for distances to delivery
 * - parcels and agents are remembered when out of sight
 * - opportunistic pickup / putdown while walking
 * - explore prefers spawners not seen for the longest time (any tile if no spawner is reachable)
 * - crates are pushed: walking into a crate moves it one tile, if it can slide there.
 *   Paths are planned with pushes as costlier steps; pushes that would block a bottleneck
 *   (corridor, doorway) cost much more, and a crate is never left stuck on a bottleneck.
 *   Crates are assumed on their '5!' spawn tiles until seen otherwise.
 * - no blind (map-ignoring) fallback move
 * - blocked targets (reachable only through opponents) are given up after 2 sensing events and not chosen
 *   again for a few seconds; no id-based giving way, other teams' agents do not reciprocate
 * - with nothing to do, options are generated again even without sensing events
 * - paths cost more next to opponents and in corridors with one inside: a short detour beats queueing
 * - explore avoids spawners an opponent is closer to
 * - with network latency, the next step is sent before the previous one is acknowledged, to hide the round trip
 * - with nothing worth taking, waits on a spot with many spawners in sight, near delivery and away from opponents,
 *   on maps where parcels spawn in sight of a spot often enough; explores otherwise
 * - without parcel decay, keeps collecting before delivering (carrying is free)
 */

const socket = DjsConnect();

/** Per-iteration logs, only with DEBUG=1 */
const debug = process.env.DEBUG ? console.log : () => {};

/** @type { function ({x:number, y:number}, {x:number, y:number}): number } */
function distance({ x: x1, y: y1 }, { x: x2, y: y2 }) {
  const dx = Math.abs(Math.round(x1) - Math.round(x2));
  const dy = Math.abs(Math.round(y1) - Math.round(y2));
  return dx + dy;
}

/** @type { function ({x:number, y:number}): string } */
const key = ({ x, y }) => `${Math.round(x)}_${Math.round(y)}`;

/** @typedef { 'up' | 'right' | 'left' | 'down' } Direction */
/** @type { {direction:Direction, dx:number, dy:number}[] } */
const MOVES = [
  { direction: "up", dx: 0, dy: 1 },
  { direction: "right", dx: 1, dy: 0 },
  { direction: "down", dx: 0, dy: -1 },
  { direction: "left", dx: -1, dy: 0 },
];

/** Switch intention only if the new one is better by at least this many points */
const SWITCH_MARGIN = 10;
/** Utility bonus of the options that empty or free a full bag (deliver, swap): when full, nothing else is worth more */
const FULL_BONUS = 1000;
/** SWAP=0 switches off swapping when full, to compare */
const SWAP = process.env.SWAP != "0";
/** Remembered agents are forgotten after this many ms */
const AGENT_MEMORY_MS = 2000;
/** Sensing events to wait when the only path is blocked by other agents, before giving up on the target */
const BLOCKED_WAIT_SENSINGS = 2;
/** A blocked target is not chosen again for this long */
const BLOCKED_COOLDOWN_MS = 2500;
/** Extra path cost of a congested tile: next to an opponent, or in a corridor with one (see congestion()) */
const CONGESTION_COST = 3;
/** How far along a corridor an opponent inside it congests the tiles */
const CONGESTION_CORRIDOR_TILES = 8;
/** Explore score multiplier of a spawner an opponent is closer to than me */
const EXPLORE_OPPONENT_CLOSER_FACTOR = 0.25;
/** Extra cost of pushing a crate: free paths are preferred, crates are moved only when it pays off */
const PUSH_COST = 2;
/** Extra cost of pushing a crate onto a bottleneck (corridor, doorway), where it blocks the way: a detour is usually better */
const BOTTLENECK_PUSH_COST = 15;

/**
 * Belief revision
 */

/**
 * @type { {id:string, name:string, x:number, y:number, score:number} }
 */
const me = { id: "", name: "", x: -1, y: -1, score: 0 };

socket.onSensing(({ self }) => {
  if (!self) return;
  const { id, name, x, y, score } = self;
  me.id = id;
  me.name = name;
  me.score = score;
  // While moving coordinates are fractional: keep the last integer tile.
  if (x !== undefined && y !== undefined && Number.isInteger(x) && Number.isInteger(y)) {
    me.x = x;
    me.y = y;
  }
});

/**
 * Game settings needed by the utility function
 */
const game = {
  /** ms for a parcel to lose 1 point */
  decayMs: 1000,
  /** max parcels I can carry */
  capacity: Infinity,
  observationDistance: 5,
  /** measured ms from sending a move to its acknowledgement, including network latency (updated by move()) */
  stepMs: 500,
  /**
   * measured ms between two done steps while walking (updated by move()). Equals stepMs when steps are awaited;
   * shorter with pipelined steps, which overlap their round trips. This is the time a step costs in decay
   */
  paceMs: 500,
  /** ms between two parcel spawns (on one of the spawner tiles, at random) */
  parcelGenMs: 2000,
  /** mean reward of a new parcel */
  rewardAvg: 30,
};

/** @type { Record<string, number> } */
const CLOCK_MS = { "1s": 1000, "2s": 2000, "5s": 5000, "10s": 10000, "1m": 60000, "1h": 3600000 };

socket.onConfig((config) => {
  const { parcels: parcelOptions, player } = config.GAME;
  const decay = parcelOptions?.decaying_event;
  game.decayMs =
    decay == "infinite" ? Infinity : decay == "frame" ? Number(config.CLOCK) : (CLOCK_MS[decay] ?? 1000);
  const capacity = player?.capacity;
  // -1 (or missing) means infinite
  game.capacity = capacity == null || capacity < 0 ? Infinity : capacity;
  game.observationDistance = player?.observation_distance ?? 5;
  if (player?.movement_duration) game.stepMs = game.paceMs = player.movement_duration;
  const generation = parcelOptions?.generation_event;
  game.parcelGenMs = generation == "frame" ? Number(config.CLOCK) : (CLOCK_MS[generation] ?? 2000);
  game.rewardAvg = parcelOptions?.reward_avg ?? 30;
  console.log("config: player", JSON.stringify(player), "| decay every", game.decayMs, "ms | a parcel every", game.parcelGenMs, "ms");
  recomputeSpots(); // the sight radius may have changed
});

/** Points lost by each carried parcel for every step I take */
const decayPerStep = () => game.paceMs / game.decayMs;

/**
 * Map
 */

/** @type { Map<string, string> } tile type by position */
const tiles = new Map();
/** @type { {x:number, y:number}[] } */
let deliveryTiles = [];
/** @type { {x:number, y:number}[] } */
let spawnerTiles = [];
/** Steps from every tile to its nearest delivery tile, and the first move to get there
 * @type { Map<string, {steps:number, first?:Direction}> } */
let toDelivery = new Map();

/**
 * Arrow tiles cannot be entered from the neighbour the arrow points to,
 * i.e. with the move opposite to the arrow. Leaving them is free.
 * @type { Record<string, Direction> }
 */
const FORBIDDEN_ENTRY = { "↑": "down", "↓": "up", "←": "right", "→": "left" };

/**
 * Can I step into `to` with move `direction`?
 * @param { {x:number, y:number} } to
 * @param { Direction } direction
 */
function canEnter(to, direction) {
  const type = tiles.get(key(to));
  if (type === undefined || type == "0") return false;
  return FORBIDDEN_ENTRY[type] != direction;
}

socket.onMap((width, height, mapTiles) => {
  tiles.clear();
  for (const t of mapTiles) tiles.set(key(t), String(t.type));
  deliveryTiles = mapTiles.filter((t) => ["2", "9"].includes(String(t.type))); // delivery, double delivery
  spawnerTiles = mapTiles.filter((t) => String(t.type) == "1");
  const arrows = mapTiles.filter((t) => FORBIDDEN_ENTRY[String(t.type)]).length;
  console.log("map", width, "x", height, "|", deliveryTiles.length, "delivery,", spawnerTiles.length, "spawners,", arrows, "arrows");
  // crates are created on '5!' tiles: assume they are still there until seen otherwise
  crates.clear();
  for (const t of mapTiles) if (String(t.type) == "5!") crates.add(key(t));
  recomputeCrateTiles();
  recomputeToDelivery();
  recomputeSpots();
  const unreachable = spawnerTiles.filter((t) => !toDelivery.has(key(t))).length;
  console.log(
    "steps to delivery from spawners:",
    spawnerTiles.map((t) => `${key(t)}=${toDelivery.get(key(t))?.steps ?? "∞"}`).join(" "),
    unreachable ? `(${unreachable} cannot reach a delivery tile)` : ""
  );
});

socket.onTile((t) => {
  if (t.x === undefined || t.y === undefined) return;
  tiles.set(key(t), String(t.type));
  deliveryTiles = Array.from(tiles).filter(([, type]) => ["2", "9"].includes(type)).map(([k]) => fromKey(k));
  spawnerTiles = Array.from(tiles).filter(([, type]) => type == "1").map(([k]) => fromKey(k));
  recomputeCrateTiles();
  recomputeToDelivery();
  recomputeSpots();
});

/** @type { function (string): {x:number, y:number} } */
const fromKey = (k) => {
  const [x, y] = k.split("_").map(Number);
  return { x, y };
};

/** Crates change delivery distances when they move */
let toDeliveryCrates = "";
/** Incremented whenever tiles or crates change: cached paths computed before are stale */
let mapVersion = 0;
function recomputeToDelivery() {
  mapVersion++;
  toDeliveryCrates = Array.from(crates).sort().join(",");
  toDelivery = bfs(deliveryTiles, new Set(), true);
}

/**
 * Walking into a crate pushes it one tile further, but crates only slide onto
 * free crate tiles ('5' sliding, '5!' spawner): no other crate, no agent.
 * @param { {x:number, y:number} } crate
 * @param { Direction } direction
 * @param { Set<string> } blocked tiles occupied by agents
 * @returns { number } extra cost of the push, Infinity if not possible
 */
function pushCost(crate, direction, blocked) {
  const { dx, dy } = /** @type { {dx:number, dy:number} } */ (MOVES.find((m) => m.direction == direction));
  const k = key({ x: crate.x + dx, y: crate.y + dy });
  if (!isCrateTile(k) || crates.has(k) || blocked.has(k)) return Infinity;
  if (!bottlenecks.has(k)) return PUSH_COST;
  // a crate on a bottleneck cuts the map in two: never leave it there for good
  return stuckTiles.has(k) ? Infinity : BOTTLENECK_PUSH_COST;
}

/** @type { function (string): boolean } */
const isCrateTile = (k) => (tiles.get(k) ?? "").startsWith("5");
/** @type { function (string): boolean } */
const isWalkable = (k) => tiles.has(k) && tiles.get(k) != "0";

/**
 * Crate tiles a crate could never leave again (e.g. the dead end of a corridor):
 * every push from there, if any, only leads to another stuck tile.
 * A push needs a crate tile on one side and a walkable tile to push from on the other.
 * @type { Set<string> }
 */
let stuckTiles = new Set();
/**
 * Bottleneck tiles (articulation points of the walkable map, e.g. 1-wide corridors and doorways):
 * blocking one of them with a crate disconnects part of the map.
 * @type { Set<string> }
 */
let bottlenecks = new Set();
function recomputeCrateTiles() {
  bottlenecks = articulationPoints();
  const crateTiles = Array.from(tiles.keys()).filter(isCrateTile);
  stuckTiles = new Set();
  for (let changed = true; changed; ) {
    changed = false;
    for (const k of crateTiles) {
      if (stuckTiles.has(k)) continue;
      const { x, y } = fromKey(k);
      const movable = MOVES.some(({ dx, dy }) => {
        const to = key({ x: x + dx, y: y + dy });
        return isCrateTile(to) && !stuckTiles.has(to) && isWalkable(key({ x: x - dx, y: y - dy }));
      });
      if (!movable) {
        stuckTiles.add(k);
        changed = true;
      }
    }
  }
}

/**
 * Articulation points of the undirected graph of walkable tiles (Tarjan's algorithm)
 * @returns { Set<string> }
 */
function articulationPoints() {
  /** @type { Map<string, number> } */ const depth = new Map();
  /** @type { Map<string, number> } */ const low = new Map();
  const points = new Set();
  /** @type { function (string, string | undefined): void } */
  const visit = (k, parent) => {
    depth.set(k, depth.size);
    low.set(k, /** @type {number} */ (depth.get(k)));
    const { x, y } = fromKey(k);
    let children = 0;
    for (const { dx, dy } of MOVES) {
      const n = key({ x: x + dx, y: y + dy });
      if (!isWalkable(n) || n == parent) continue;
      if (depth.has(n)) {
        low.set(k, Math.min(/** @type {number} */ (low.get(k)), /** @type {number} */ (depth.get(n))));
        continue;
      }
      children++;
      visit(n, k);
      low.set(k, Math.min(/** @type {number} */ (low.get(k)), /** @type {number} */ (low.get(n))));
      if (parent !== undefined && /** @type {number} */ (low.get(n)) >= /** @type {number} */ (depth.get(k))) points.add(k);
    }
    if (parent === undefined && children > 1) points.add(k);
  };
  for (const k of tiles.keys()) if (isWalkable(k) && !depth.has(k)) visit(k, undefined);
  return points;
}

/**
 * Cost of stepping into `to` with move `direction`: 1, plus the push cost if a crate is there,
 * Infinity if not possible.
 * @param { {x:number, y:number} } to
 * @param { Direction } direction
 * @param { Set<string> } blocked tiles occupied by agents
 * @param { boolean } crateThere
 */
function stepCost(to, direction, blocked, crateThere = crates.has(key(to))) {
  if (blocked.has(key(to)) || !canEnter(to, direction)) return Infinity;
  return 1 + (crateThere ? pushCost(to, direction, blocked) : 0);
}

/**
 * Shortest paths on the directed tile graph (Dijkstra with integer-cost buckets).
 * Crates are not walls: they can be pushed, at an extra cost. Going forward, a crate pushed
 * on the way is still ahead: the next step in the same direction pushes it again.
 * - forward (default): cost from the nearest source to every tile, and the first move from the source
 * - reverse: cost from every tile to the nearest source, and the first move from that tile
 * Entering a congested tile (forward only) costs CONGESTION_COST more: a short detour beats queueing.
 * @param { {x:number, y:number}[] } sources
 * @param { Set<string> } blocked tiles occupied by agents
 * @param { boolean } reverse
 * @param { Set<string> } congested tiles next to opponents, or in a corridor they are in
 * @returns { Map< string, {steps:number, first?:Direction, pushed?:Direction} > }
 */
function bfs(sources, blocked = new Set(), reverse = false, congested = new Set()) {
  /** @type { Map< string, {steps:number, first?:Direction, pushed?:Direction} > } */
  const found = new Map();
  /** @type { {x:number, y:number}[][] } tiles to expand, by cost */
  const buckets = [[]];
  for (const s of sources) {
    const k = key(s);
    if (found.has(k)) continue;
    found.set(k, { steps: 0 });
    buckets[0].push({ x: Math.round(s.x), y: Math.round(s.y) });
  }
  for (let cost = 0; cost < buckets.length; cost++) {
    for (const tile of buckets[cost] ?? []) {
      const here = /** @type { {steps:number, first?:Direction, pushed?:Direction} } */ (found.get(key(tile)));
      if (here.steps < cost) continue; // already expanded with a lower cost
      for (const { direction, dx, dy } of MOVES) {
        // forward: tile --direction--> next.  reverse: next --direction--> tile
        const next = reverse ? { x: tile.x - dx, y: tile.y - dy } : { x: tile.x + dx, y: tile.y + dy };
        const k = key(next);
        const nextType = tiles.get(k);
        if (nextType === undefined || nextType == "0" || blocked.has(k)) continue;
        const crateThere = !reverse && (crates.has(k) || here.pushed == direction);
        const step = reverse ? stepCost(tile, direction, blocked) : stepCost(next, direction, blocked, crateThere);
        const total = cost + step + (!reverse && congested.has(k) ? CONGESTION_COST : 0);
        if (total >= (found.get(k)?.steps ?? Infinity)) continue;
        found.set(k, {
          steps: total,
          first: reverse ? direction : here.first ?? direction,
          pushed: crateThere ? direction : undefined,
        });
        (buckets[total] ??= []).push(next);
      }
    }
  }
  return found;
}

/**
 * Parcels, agents and crates, remembered when out of sight
 */

/**
 * @type { Map< string, {id: string, carriedBy?: string, x:number, y:number, reward:number, seenAt:number} > }
 */
const parcels = new Map();

/** @type { Map< string, {id:string, x:number, y:number, seenAt:number} > } */
const agents = new Map();

/** @type { Set<string> } tiles with a crate (last seen position) */
const crates = new Set();

/** @type { Map<string, number> } last time each tile was in sight */
const tileSeenAt = new Map();

/** Incremented at every sensing event, used to cache path computations */
let sensingCount = 0;
let lastSensingAt = 0;

/**
 * Is a tile currently in my sight?
 * @type { function ({x:number, y:number}): boolean }
 */
let inSight = (t) => distance(me, t) < game.observationDistance;

socket.onSensing((sensing) => {
  sensingCount++;
  const now = Date.now();
  lastSensingAt = now;

  if (sensing.positions) {
    const visible = new Set(sensing.positions.map(key));
    inSight = (t) => visible.has(key(t));
  } else {
    inSight = (t) => distance(me, t) < game.observationDistance;
  }

  // parcels
  const sensedParcels = new Set();
  for (const p of sensing.parcels) {
    sensedParcels.add(p.id);
    if (!parcels.has(p.id) && !p.carriedBy && waitingLearn.standing) {
      // a parcel appeared in sight while I wait on a spot (learning how good waiting is)
      waitingLearn.seen++;
      waitingLearn.ids.add(p.id);
      waitingLearn.newsAt = now;
    }
    parcels.set(p.id, { ...p, seenAt: now });
  }
  for (const [id, p] of parcels) {
    if (sensedParcels.has(id)) continue;
    if (p.carriedBy) parcels.delete(id); // carried by someone out of sight (or delivered by me)
    else if (inSight(p)) parcels.delete(id); // should be visible but it is not
    else if (rewardOf(p) <= 0) parcels.delete(id); // expired
  }

  // agents
  for (const a of sensing.agents) {
    if (a.id == me.id || a.x === undefined || a.y === undefined) continue;
    agents.set(a.id, { id: a.id, x: a.x, y: a.y, seenAt: now });
  }
  for (const [id, a] of agents) {
    if (a.seenAt == now) continue;
    if (now - a.seenAt > AGENT_MEMORY_MS || inSight(a)) agents.delete(id);
  }

  // remembered free parcels whose tile was visited by another agent are probably gone
  for (const [id, p] of parcels) {
    if (p.seenAt == now || p.carriedBy) continue;
    for (const a of agents.values()) if (key(a) == key(p)) parcels.delete(id);
  }

  // crates: remembered where last seen, forgotten when their tile is in sight and empty
  const sensedCrates = new Set((sensing.crates ?? []).map(key));
  for (const k of crates) if (!sensedCrates.has(k) && inSight(fromKey(k))) crates.delete(k);
  for (const k of sensedCrates) crates.add(k);
  if (Array.from(crates).sort().join(",") != toDeliveryCrates) recomputeToDelivery();

  // tiles in sight
  for (const k of tiles.keys()) if (inSight(fromKey(k))) tileSeenAt.set(k, now);
});

/**
 * Estimated current reward of a parcel, accounting for the time since it was seen
 * @type { function ({reward:number, seenAt:number}): number }
 */
const rewardOf = (p) => p.reward - (Date.now() - p.seenAt) / game.decayMs;

/** @returns parcels I am carrying */
const carried = () => Array.from(parcels.values()).filter((p) => p.carriedBy == me.id);

/** Parcels I put down to swap them for a better one: ignored from then on, never swapped back */
const swappedAway = new Set();
/** Id of the parcel a swap in progress is heading to, once the worse one is put down */
let swapTarget = undefined;

/** @returns free parcels, except those I swapped away */
const freeParcels = () => Array.from(parcels.values()).filter((p) => !p.carriedBy && !swappedAway.has(p.id));

/** @returns the carried parcel with the lowest estimated reward, if any */
const worstCarried = () => carried().sort((a, b) => rewardOf(a) - rewardOf(b))[0];

/** @returns { Set<string> } tiles occupied by agents currently in sight (both tiles if moving) */
function obstacles() {
  const blocked = new Set();
  for (const a of agents.values()) {
    if (a.seenAt != lastSensingAt) continue;
    blocked.add(key({ x: Math.floor(a.x), y: Math.floor(a.y) }));
    blocked.add(key({ x: Math.ceil(a.x), y: Math.ceil(a.y) }));
  }
  return blocked;
}

/**
 * Congested tiles: next to an opponent in sight, or on the bottleneck
 * (corridor, doorway) an opponent is in, up to CONGESTION_CORRIDOR_TILES tiles along it: going through
 * means meeting it head-on.
 * @returns { Set<string> }
 */
function congestion() {
  const occupied = obstacles();
  const congested = new Set();
  for (const k of occupied) {
    const { x, y } = fromKey(k);
    for (const { dx, dy } of MOVES) congested.add(key({ x: x + dx, y: y + dy }));
    if (!bottlenecks.has(k)) continue;
    // flood along the bottleneck tiles connected to the opponent
    const queue = [k];
    const seen = new Set([k]);
    while (queue.length && seen.size <= CONGESTION_CORRIDOR_TILES) {
      const c = fromKey(/** @type {string} */ (queue.shift()));
      for (const { dx, dy } of MOVES) {
        const n = key({ x: c.x + dx, y: c.y + dy });
        if (seen.has(n) || !bottlenecks.has(n)) continue;
        seen.add(n);
        congested.add(n);
        queue.push(n);
      }
    }
  }
  for (const k of occupied) congested.delete(k); // impassable anyway
  return congested;
}

/**
 * Paths from a tile, avoiding agents in sight and preferring uncongested tiles (or ignoring agents altogether).
 * Cached per sensing event and map version.
 * @type { Map<string, Map< string, {steps:number, first?:Direction, pushed?:Direction} >> }
 */
let pathsCache = new Map();
let pathsCacheAt = "";
/**
 * @param { {x:number, y:number} } from
 * @param { boolean } ignoreAgents
 */
function pathsFrom(from, ignoreAgents = false) {
  // stale after new perceptions, and after crate pushes: planning ahead of a push (pipelined steps)
  // must not reuse paths that assume the crate where it was
  if (pathsCacheAt != `${sensingCount}_${mapVersion}`) {
    pathsCache = new Map();
    pathsCacheAt = `${sensingCount}_${mapVersion}`;
  }
  const k = `${key(from)}_${ignoreAgents}`;
  let paths = pathsCache.get(k);
  if (!paths) {
    paths = ignoreAgents ? bfs([from]) : bfs([from], obstacles(), false, congestion());
    pathsCache.set(k, paths);
  }
  return paths;
}

/** Paths from my position, see pathsFrom */
const pathsFromMe = (ignoreAgents = false) => pathsFrom(me, ignoreAgents);

/** @type { function ({x:number, y:number}): number } steps from me, Infinity if unreachable */
const steps = (tile) => pathsFromMe().get(key(tile))?.steps ?? Infinity;

/** Paths from other agents (ignoring agents), cached per sensing event */
let agentPathsCache = { at: "", paths: new Map() };
/** @type { function ({id:string, x:number, y:number}, {x:number, y:number}): number } */
function agentSteps(agent, tile) {
  const at = `${sensingCount}_${mapVersion}`;
  if (agentPathsCache.at != at) agentPathsCache = { at, paths: new Map() };
  let paths = agentPathsCache.paths.get(agent.id);
  if (!paths) {
    paths = bfs([agent]);
    agentPathsCache.paths.set(agent.id, paths);
  }
  return paths.get(key(tile))?.steps ?? Infinity;
}

/** @type { function ({x:number, y:number}): number } steps from a tile to the nearest delivery */
const stepsToDelivery = (tile) => toDelivery.get(key(tile))?.steps ?? Infinity;

/**
 * Blocked targets: reachable on the map, but only through tiles opponents occupy.
 * They are not chosen again until their cooldown expires, so we never stand in front of the same one for long.
 * @type { Map<string, number> } tile → time until which it is not chosen
 */
const blockedTargets = new Map();
/** @type { function ({x:number, y:number}): void } */
function blockTarget(tile) {
  blockedTargets.set(key(tile), Date.now() + BLOCKED_COOLDOWN_MS);
  console.log("blocked target", key(tile), "cooldown", BLOCKED_COOLDOWN_MS, "ms");
}
/** @type { function ({x:number, y:number}): boolean } */
function isBlockedTarget(tile) {
  const until = blockedTargets.get(key(tile));
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  blockedTargets.delete(key(tile));
  return false;
}

/** @returns nearest delivery tile reachable from me (if needed, once agents in the way move), with its distance */
function nearestDelivery() {
  let best = { tile: /** @type { {x:number, y:number} | undefined } */ (undefined), steps: Infinity };
  for (const paths of [pathsFromMe(), pathsFromMe(true)]) {
    for (const t of deliveryTiles) {
      if (isBlockedTarget(t)) continue;
      const s = paths.get(key(t))?.steps ?? Infinity;
      if (s < best.steps) best = { tile: t, steps: s };
    }
    if (best.tile) break;
  }
  return best;
}

/**
 * Utility of an option: reward I expect to bank at the delivery tile
 * @param { [string, ...any] } predicate
 * @returns { number }
 */
function utility(predicate) {
  const [type, x, y, id] = predicate;
  const bag = carried();
  const bagReward = bag.reduce((sum, p) => sum + rewardOf(p), 0);

  if (type == "go_pick_up") {
    const p = parcels.get(id);
    if (!p) return -Infinity;
    const trip = steps({ x, y }) + stepsToDelivery({ x, y });
    return bagReward + rewardOf(p) - (bag.length + 1) * decayPerStep() * trip;
  }

  if (type == "go_deliver") {
    const full = bag.length >= game.capacity;
    return bagReward - bag.length * decayPerStep() * nearestDelivery().steps + (full ? FULL_BONUS : 0);
  }

  if (type == "go_swap") {
    const p = parcels.get(id);
    if (!p) return -Infinity;
    const trip = steps({ x, y }) + stepsToDelivery({ x, y });
    // the worse one is already put down: now a plain pickup
    if (swapTarget == id) return bagReward + rewardOf(p) - (bag.length + 1) * decayPerStep() * trip;
    // delivering with the worst carried parcel replaced by this one, after the detour; full like go_deliver
    const worst = worstCarried();
    if (!worst) return -Infinity;
    return bagReward - rewardOf(worst) + rewardOf(p) - bag.length * decayPerStep() * trip + FULL_BONUS;
  }

  if (type == "explore" || type == "wait") return 0;

  return -Infinity;
}

/**
 * Is a free parcel worth heading to, capacity apart?
 * @param { {x:number, y:number, id:string, reward:number, seenAt:number} } p
 * @returns { boolean }
 */
function worthPickingUp(p) {
  if (isBlockedTarget(p)) return false; // opponents are in the way: try again after the cooldown
  const mine = pathsFromMe(true).get(key(p))?.steps ?? Infinity; // agents in the way move on
  if (mine == Infinity) return false; // unreachable
  // someone is clearly closer (positions of moving agents are rounded: a 1-step lead is noise)
  for (const a of agents.values()) if (agentSteps(a, p) + 1 < mine) return false;
  const trip = mine + stepsToDelivery(p);
  return rewardOf(p) - decayPerStep() * trip > 0; // it would not expire before delivery
}

/**
 * Is the intention still worth pursuing?
 * @param { [string, ...any] } predicate
 * @returns { boolean }
 */
function valid(predicate) {
  const [type, x, y, id] = predicate;

  if (type == "go_pick_up") {
    const p = parcels.get(id);
    if (!p || p.carriedBy) return false; // gone, or someone took it
    if (carried().length >= game.capacity) return false; // I am full
    return worthPickingUp(p);
  }

  if (type == "go_swap") {
    const p = parcels.get(id);
    if (!p || p.carriedBy || swappedAway.has(id)) return false;
    if (swapTarget == id) return carried().length < game.capacity && worthPickingUp(p); // worse one already put down
    if (carried().length < game.capacity) return false; // only when full
    if (!worthPickingUp(p)) return false;
    return utility(predicate) - utility(["go_deliver"]) >= SWITCH_MARGIN;
  }

  if (type == "go_deliver") {
    // agents move away: a delivery tile blocked only by agents is still worth heading to, unless it was blocked lately
    return carried().length > 0 && deliveryTiles.some((t) => !isBlockedTarget(t) && pathsFromMe(true).has(key(t)));
  }

  if (type == "wait") {
    // nothing worth taking, and either nothing to deliver or better to keep collecting
    if (!spotSpawners.size || !standOnSpots()) return false; // explore instead
    if (carried().length && !keepCollecting()) return false;
    return !freeParcels().some((p) => valid(["go_pick_up", p.x, p.y, p.id]));
  }

  if (type == "explore") {
    // also when carrying but no delivery tile is reachable (e.g. crates in the way): look around;
    // and when carrying while it pays to collect more first on maps where I do not stand on spots
    if (carried().length && valid(["go_deliver"]) && !keepCollecting()) return false;
    return !freeParcels().some((p) => valid(["go_pick_up", p.x, p.y, p.id]));
  }

  return true;
}

/** @type { function ([string, ...any], [string, ...any]): boolean } */
const same = (a, b) => a.join(" ") == b.join(" ");

/**
 * Options generation and filtering function
 */
/** Last time options were generated: also done without sensing events, when there is nothing to work on */
let optionsGeneratedAt = 0;
/** With no intention left, options are generated again after this long even if nothing was sensed */
const IDLE_REPLAN_MS = 200;

function optionsGeneration() {
  optionsGeneratedAt = Date.now();
  if (!me.id || me.x < 0 || !tiles.size) return;

  /**
   * Options generation
   * @type { Array< [string, ...any] > }
   */
  const options = [];
  for (const parcel of freeParcels()) options.push(["go_pick_up", parcel.x, parcel.y, parcel.id]);
  if (carried().length && !keepCollecting()) options.push(["go_deliver"]);
  if (SWAP && carried().length >= game.capacity) for (const p of freeParcels()) options.push(["go_swap", p.x, p.y, p.id]);

  /**
   * Options filtering: best valid option by utility
   */
  const best = options.filter(valid).sort((a, b) => utility(b) - utility(a))[0];

  /**
   * Best option is selected
   */
  if (best) myAgent.push(best);
  else if (valid(["wait"])) myAgent.push(["wait"]);
  else if (valid(["explore"])) myAgent.push(["explore"]);
}

/**
 * Generate options at every sensing event
 */
socket.onSensing(optionsGeneration);

/**
 * Intention revision loop
 */
class IntentionRevision {
  /** @type {IntentionDeliberation[]} */
  #intention_queue = new Array();
  get intention_queue() {
    return this.#intention_queue;
  }

  async loop() {
    while (true) {
      // Consumes intention_queue if not empty
      if (this.intention_queue.length > 0) {
        // Current intention
        const intention = this.intention_queue[0];

        // Is queued intention still valid? Do I still want to achieve it?
        stats.busy();
        if (!valid(intention.predicate)) {
          debug("Skipping intention because no more valid", ...intention.predicate);
        } else {
          debug("intentionRevision.loop", this.intention_queue.map((i) => i.predicate.join(" ")));
          // Start achieving intention
          await intention
            .achieve()
            // Catch eventual error and continue
            .catch((error) => {});
        }

        // Remove from the queue (also when skipped, otherwise the loop spins forever on it)
        this.intention_queue.shift();
      } else {
        stats.nothingToDo();
        // the server sends sensing only when something in sight changes: in a quiet spot,
        // waiting for it to deliberate again could leave me standing still for good
        if (Date.now() - optionsGeneratedAt > IDLE_REPLAN_MS) optionsGeneration();
      }
      // Postpone next iteration at setImmediate
      await new Promise((res) => setImmediate(res));
    }
  }

  /** @type { function(...any): void } */
  log(...args) {
    debug(...args);
  }

  /**
   * @abstract
   * @param { [string, ...any] } predicate is in the form ['go_to', x, y]
   */
  async push(predicate) {}
}

/**
 * Queue: commit to every intention in arrival order
 * @extends { IntentionRevision }
 */
class IntentionRevisionQueue extends IntentionRevision {
  /**
   * @param { [string, ...any] } predicate
   */
  async push(predicate) {
    if (this.intention_queue.find((i) => same(i.predicate, predicate))) return; // already queued
    debug("IntentionRevisionQueue.push", ...predicate);
    this.intention_queue.push(new IntentionDeliberation(this, predicate));
  }
}

/**
 * Replace: always drop the current intention for the newest best option
 * @extends { IntentionRevision }
 */
class IntentionRevisionReplace extends IntentionRevision {
  /**
   * @param { [string, ...any] } predicate
   */
  async push(predicate) {
    const last = this.intention_queue.at(this.intention_queue.length - 1);
    if (last && same(last.predicate, predicate)) return; // already being achieved
    debug("IntentionRevisionReplace.push", ...predicate);
    this.intention_queue.push(new IntentionDeliberation(this, predicate));
    if (last) last.stop(); // force current intention stop
  }
}

/**
 * Revise: keep waiting intentions ordered by utility, and stop the current one
 * only if it became invalid or a waiting one is clearly better (commitment)
 * @extends { IntentionRevision }
 */
class IntentionRevisionRevise extends IntentionRevision {
  /**
   * @param { [string, ...any] } predicate
   */
  async push(predicate) {
    const queue = this.intention_queue;
    if (!queue.some((i) => same(i.predicate, predicate))) {
      queue.push(new IntentionDeliberation(this, predicate));
    }

    // re-score waiting intentions: drop the ones no longer valid, keep the best first
    const [current, ...rest] = queue;
    const waiting = rest.filter((i) => valid(i.predicate)).sort((a, b) => utility(b.predicate) - utility(a.predicate));
    queue.splice(1, rest.length, ...waiting);

    const best = waiting[0];
    if (!best || current.stopped) return;

    if (!valid(current.predicate)) {
      debug("Revise: dropping", ...current.predicate, "(no more valid) for", ...best.predicate);
      stats.switched();
      current.stop(); // the loop's catch + shift() moves on to `best`
      return;
    }

    const gain = utility(best.predicate) - utility(current.predicate);
    if (gain > SWITCH_MARGIN) {
      debug("Revise: switching from", ...current.predicate, "to", ...best.predicate, "gain", gain.toFixed(1));
      stats.switched();
      current.stop();
    }
  }
}

/**
 * Start intention revision loop
 */

/** @type { Record<string, new () => IntentionRevision> } */
const STRATEGIES = {
  queue: IntentionRevisionQueue,
  replace: IntentionRevisionReplace,
  revise: IntentionRevisionRevise,
};
const strategy = process.argv[2] ?? "revise";
if (!STRATEGIES[strategy]) {
  console.error("Usage: node challenge1/agent.js [revise|replace|queue]");
  process.exit(1);
}
console.log("intention revision strategy:", strategy);
const myAgent = new STRATEGIES[strategy]();
myAgent.loop();
stats.start(() => me.score);

/**
 * IntentionDeliberation
 */
class IntentionDeliberation {
  /** @type { Plan | undefined } */
  #current_plan;

  #stopped = false;
  get stopped() {
    return this.#stopped;
  }
  stop() {
    this.#stopped = true;
    if (this.#current_plan) this.#current_plan.stop();
  }

  #parent;

  /** @type { [string, ...any] } */
  #predicate;
  get predicate() {
    return this.#predicate;
  }

  /**
   * @param { any } parent
   * @param { [string, ...any] } predicate
   */
  constructor(parent, predicate) {
    this.#parent = parent;
    this.#predicate = predicate;
  }

  /** @type { function(...any): void } */
  log(...args) {
    if (this.#parent && this.#parent.log) this.#parent.log("\t", ...args);
    else debug(...args);
  }

  #started = false;
  /**
   * Using the plan library to achieve an intention
   * @returns { Promise<boolean> } the result of the plan execution
   */
  async achieve() {
    if (this.#started) return false;
    else this.#started = true;

    for (const planClass of planLibrary) {
      if (this.stopped) throw ["stopped intention", ...this.predicate];
      if (planClass.isApplicableTo(...this.predicate)) {
        this.#current_plan = new planClass(this.#parent);
        this.log("achieving intention", ...this.predicate, "with plan", planClass.name);
        try {
          const plan_res = await this.#current_plan?.execute(...this.predicate);
          this.log("succesful intention", ...this.predicate, "with plan", planClass.name, "with result:", plan_res);
          return plan_res || false;
        } catch (error) {
          this.log("failed intention", ...this.predicate, "with plan", planClass.name, "with error:", error);
        }
      }
    }

    if (this.stopped) throw ["stopped intention", ...this.predicate];
    throw ["no plan satisfied the intention ", ...this.predicate];
  }
}

/**
 * @typedef { {
 *      stop: ()=>void,
 *      stopped: boolean,
 *      log: (...arg0: any[])=>void,
 *      subIntention: (predicate: any) => Promise<any>,
 *      execute: function (string, ...any) : Promise<boolean>
 * } } Plan
 */

/**
 * @typedef { {
 *      name: string,
 *      isApplicableTo: function (string, ...any) : boolean,
 *      prototype: Plan
 * } } PlanClass
 */

/**
 * Plan library
 * @type { PlanClass [] }
 */
const planLibrary = [];

/**
 * Resolves at the next sensing event, or after maxMs: the server only sends sensing
 * when something in sight changes, so waiting for it alone may never end.
 * @param { number } maxMs
 * @param { boolean } deliberate standing still on purpose (waiting time), not stuck (idle time)
 * @returns { Promise<void> }
 */
function nextSensing(maxMs = 1000, deliberate = false) {
  const start = Date.now();
  return new Promise((res) => {
    const done = () => {
      clearTimeout(timer);
      socket.off("sensing", done);
      if (deliberate) stats.waiting(Date.now() - start);
      else stats.idle(Date.now() - start);
      res();
    };
    const timer = setTimeout(done, maxMs);
    socket.onSensing(done);
  });
}

/** Gaps between done steps longer than this are stops, not walking: left out of game.paceMs (as in stats pace_ms) */
const PACE_MAX_GAP_MS = 1000;
let lastStepDoneAt = 0;

/**
 * Move one step, update my position and the measured step duration.
 * Failed moves are logged with the target tile type, to verify the arrow semantics.
 * @param { Direction } direction
 * @param { {x:number, y:number} } from where the step starts: my position, or where a step still in flight ends
 * @returns { Promise< {x:number, y:number} | false > }
 */
async function move(direction, from = me) {
  const start = Date.now();
  const { dx, dy } = /** @type { {dx:number, dy:number} } */ (MOVES.find((m) => m.direction == direction));
  const target = { x: from.x + dx, y: from.y + dy };
  try {
    const moved = await socket.emitMove(direction);
    stats.step(Date.now() - start, !!moved);
    if (moved) {
      me.x = moved.x;
      me.y = moved.y;
      game.stepMs = 0.8 * game.stepMs + 0.2 * (Date.now() - start);
      const now = Date.now();
      // gaps over PACE_MAX_GAP_MS are stops (pickup, delivery, waiting), not walking
      if (now - lastStepDoneAt < PACE_MAX_GAP_MS) game.paceMs = 0.8 * game.paceMs + 0.2 * (now - lastStepDoneAt);
      lastStepDoneAt = now;
      pipeline.measured++;
      // a crate believed on the tile I stepped onto slid one tile further: update beliefs now (sensing may have
      // done it already). Judged from where I actually arrived: a pipelined step may start elsewhere than planned
      if (crates.has(key(moved))) {
        const slid = { x: moved.x + dx, y: moved.y + dy };
        crates.delete(key(moved));
        crates.add(key(slid));
        recomputeToDelivery();
        stats.pushed();
        console.log("pushed crate", direction, "from", key(moved), "to", key(slid));
      }
    } else {
      const blockedBy = obstacles().has(key(target)) ? "agent" : crates.has(key(target)) ? "crate" : "?";
      console.log("move rejected:", direction, "into", key(target), "tile", tiles.get(key(target)), "blocked by", blockedBy);
    }
    return moved;
  } catch (e) {
    // no acknowledgement within the timeout: wait for a fresh perception of my position
    stats.step(Date.now() - start, false);
    await nextSensing();
    return false;
  }
}


/**
 * Pick up free parcels on my tile and/or put down on a delivery tile, if worth it
 */
async function opportunisticActions() {
  const here = key(me);
  // a pickup takes every parcel on the tile: never where a parcel I swapped away lies
  const swappedHere = Array.from(parcels.values()).some((p) => !p.carriedBy && swappedAway.has(p.id) && key(p) == here);
  if (freeParcels().some((p) => key(p) == here) && carried().length < game.capacity && !swappedHere) {
    const picked = await socket.emitPickup();
    for (const { id } of picked ?? []) {
      const p = parcels.get(id);
      if (p) p.carriedBy = me.id;
      if (waitingLearn.ids.delete(id)) waitingLearn.won++;
    }
    if (picked?.length) lastPickupAt = Date.now();
  }
  if (carried().length && deliveryTiles.some((t) => key(t) == here)) {
    const dropped = await socket.emitPutdown();
    for (const { id } of dropped ?? []) parcels.delete(id);
    if (dropped?.length) stats.delivery(dropped.length);
    if (dropped?.length) console.log("delivered", dropped.length, "parcels on the way, score", me.score);
  }
}

/**
 * @abstract
 */
class PlanBase {
  #stopped = false;
  stop() {
    this.#stopped = true;
    for (const i of this.#sub_intentions) i.stop();
  }
  get stopped() {
    return this.#stopped;
  }

  #parent;

  /**
   * @param { any } parent
   */
  constructor(parent) {
    this.#parent = parent;
  }

  /** @type { function(...any): void } */
  log(...args) {
    if (this.#parent && this.#parent.log) this.#parent.log("\t", ...args);
    else debug(...args);
  }

  /** @type { IntentionDeliberation [] } */
  #sub_intentions = [];

  /**
   * @param { [string, ...any] } predicate
   * @returns { Promise<boolean> }
   */
  async subIntention(predicate) {
    const sub_intention = new IntentionDeliberation(this, predicate);
    this.#sub_intentions.push(sub_intention);
    return sub_intention.achieve();
  }
}

/**
 * @implements { Plan }
 */
class GoPickUp extends PlanBase {
  /** @type { function( string, ...any ) : boolean } */
  static isApplicableTo(go_pick_up) {
    return go_pick_up == "go_pick_up";
  }

  /** @type { function( string, ...any ) : Promise<boolean> } */
  async execute(go_pick_up, x, y) {
    if (this.stopped) throw ["stopped"];
    await this.subIntention(["go_to", x, y]);
    if (this.stopped) throw ["stopped"];
    await opportunisticActions(); // picks up (already done on arrival by PathMove, harmless)
    if (this.stopped) throw ["stopped"];
    return true;
  }
}

/**
 * Swap when full: put down the lowest-reward carried parcel here, then go and pick up the better one.
 * Put down here, not on the target's tile: a pickup there would take the dropped parcel back too.
 * @implements { Plan }
 */
class GoSwap extends PlanBase {
  /** @type { function( string, ...any ) : boolean } */
  static isApplicableTo(go_swap) {
    return go_swap == "go_swap";
  }

  /** @type { function( string, ...any ) : Promise<boolean> } */
  async execute(go_swap, x, y, id) {
    if (this.stopped) throw ["stopped"];
    if (swapTarget != id) {
      const worst = worstCarried();
      if (!worst) throw ["nothing to swap"];
      const worth = rewardOf(worst);
      const dropped = await socket.emitPutdown([worst.id]);
      if (!dropped?.length) throw ["putdown failed"];
      for (const { id: droppedId } of dropped) {
        swappedAway.add(droppedId);
        const p = parcels.get(droppedId);
        if (p) Object.assign(p, { carriedBy: null, x: me.x, y: me.y });
      }
      swapTarget = id;
      stats.swapped();
      const target = parcels.get(id);
      console.log("swap: put down", worst.id, "worth", worth.toFixed(0), "for", id, "worth", target ? rewardOf(target).toFixed(0) : "?");
    }
    try {
      if (this.stopped) throw ["stopped"];
      await this.subIntention(["go_to", x, y]);
      if (this.stopped) throw ["stopped"];
      await opportunisticActions();
    } finally {
      swapTarget = undefined;
    }
    return true;
  }
}

/**
 * @implements { Plan }
 */
class GoDeliver extends PlanBase {
  /** @type { function( string, ...any ) : boolean } */
  static isApplicableTo(go_deliver) {
    return go_deliver == "go_deliver";
  }

  /** @type { function( string, ...any ) : Promise<boolean> } */
  async execute(go_deliver) {
    if (this.stopped) throw ["stopped"];
    const { tile } = nearestDelivery();
    if (!tile) throw ["no reachable delivery tile"];
    await this.subIntention(["go_to", tile.x, tile.y]);
    if (this.stopped) throw ["stopped"];
    if (carried().length) {
      const dropped = await socket.emitPutdown();
      for (const { id } of dropped ?? []) parcels.delete(id);
      if (dropped?.length) stats.delivery(dropped.length);
      this.log("delivered", dropped?.length ?? 0, "parcels, score", me.score);
    }
    return true;
  }
}

/**
 * @implements { Plan }
 */
class Explore extends PlanBase {
  /** @type { function( string, ...any ) : boolean } */
  static isApplicableTo(explore) {
    return explore == "explore";
  }

  /**
   * Go to the explore target (see exploreTarget), or wait for news if there is none.
   * @type { function( string, ...any ) : Promise<boolean> }
   */
  async execute(explore) {
    if (this.stopped) throw ["stopped"];
    const target = exploreTarget();
    if (!target) {
      // e.g. standing on the only spawner, or everything blocked: wait instead of spinning
      await nextSensing();
      return true;
    }
    await this.subIntention(["go_to", target.x, target.y]);
    return true;
  }
}

/**
 * Wait for parcels on a good spot: go there and stand, until a parcel is worth taking (deliberation
 * stops this intention), the spot gets congested, or no new parcel appeared in sight for SPOT_DWELL_MS.
 * Then the intention ends and a spot is chosen again: the same one, or a better one nearby.
 * @implements { Plan }
 */
class WaitAtSpot extends PlanBase {
  /** @type { function( string, ...any ) : boolean } */
  static isApplicableTo(wait) {
    return wait == "wait";
  }

  /** @type { function( string, ...any ) : Promise<boolean> } */
  async execute(wait) {
    if (this.stopped) throw ["stopped"];
    const spot = chooseSpot();
    if (!spot) {
      await nextSensing();
      return true;
    }
    if (!currentSpot || key(currentSpot) != key(spot)) debug("waiting spot", key(spot), "expected spawns in sight/s", spot.rate.toFixed(3));
    currentSpot = spot;
    if (key(me) != key(spot)) await this.subIntention(["go_to", spot.x, spot.y]);
    if (this.stopped) throw ["stopped"];

    // stand; learning counts the parcels appearing in sight meanwhile
    waitingLearn.standing = true;
    const since = Date.now();
    try {
      while (!this.stopped && !spotCongested(spot) && Date.now() - Math.max(since, waitingLearn.newsAt) < SPOT_DWELL_MS) {
        await nextSensing(500, true);
      }
    } finally {
      waitingLearn.standing = false;
      waitingLearn.expected += ((Date.now() - since) / 1000) * spot.rate;
    }
    if (this.stopped) throw ["stopped"];
    return true;
  }
}

/**
 * Where to explore: the reachable spawner not seen for the longest time, penalised by distance,
 * and much less attractive when an opponent is closer to it than I am (it will get there first,
 * and walking the same laps as the opponents finds nothing). If no spawner is reachable
 * (e.g. walled in by crates), any tile. Targets reachable without passing opponents come first;
 * blocked targets are skipped.
 * @returns { {x:number, y:number} | undefined }
 */
function exploreTarget() {
  /** @type { function ({x:number, y:number}): number } */
  let cost = () => Infinity;
  /** @type { {x:number, y:number}[] } */
  let reachable = [];
  for (const ignoreAgents of [false, true]) {
    cost = (t) => pathsFromMe(ignoreAgents).get(key(t))?.steps ?? Infinity;
    const isTarget = (/** @type {{x:number, y:number}} */ t) => key(t) != key(me) && !isBlockedTarget(t) && cost(t) < Infinity;
    reachable = spawnerTiles.filter(isTarget);
    if (!reachable.length) reachable = Array.from(tiles.keys()).map(fromKey).filter(isTarget);
    if (reachable.length) break;
  }
  if (!reachable.length) return undefined;
  const now = Date.now();
  const opponents = Array.from(agents.values()); // in sight or seen lately
  /** @type { function ({x:number, y:number}): number } */
  const score = (t) => {
    const unseenMs = now - (tileSeenAt.get(key(t)) ?? 0);
    const mine = cost(t);
    const opponentCloser = opponents.some((a) => agentSteps(a, t) < mine);
    return (Math.min(unseenMs, 60000) / (1 + mine)) * (opponentCloser ? EXPLORE_OPPONENT_CLOSER_FACTOR : 1);
  };
  let best = { tile: reachable[0], score: -Infinity };
  for (const t of reachable) {
    const s = score(t) + Math.random(); // random tie-break
    if (s > best.score) best = { tile: t, score: s };
  }
  return best.tile;
}

/**
 * Positioning on waiting spots. A parcel goes to whoever is near when it spawns, within 1-2 s,
 * so instead of crossing the map the agent stands where parcels spawn in sight, close to a delivery tile and
 * away from opponents, and moves between nearby spots as their spawners go unseen for a while.
 */

/** Spawner tiles in sight from each tile (sight: Manhattan distance <= observation distance, through walls)
 * @type { Map<string, {x:number, y:number}[]> } */
let spotSpawners = new Map();
/** Expected parcels spawning in sight per second on the best spot of the map */
let bestSpotRate = 0;
function recomputeSpots() {
  spotSpawners = new Map();
  const r = game.observationDistance;
  for (const s of spawnerTiles) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -(r - Math.abs(dx)); dy <= r - Math.abs(dx); dy++) {
        const k = key({ x: s.x + dx, y: s.y + dy });
        if (!isWalkable(k)) continue;
        let list = spotSpawners.get(k);
        if (!list) spotSpawners.set(k, (list = []));
        list.push(s);
      }
    }
  }
  bestSpotRate = Math.max(0, ...Array.from(spotSpawners.values(), (l) => l.length)) * spawnRatePerSpawner();
}

/** Score of a spot = sum of its spawner weights / (1 + this * steps to delivery) */
const SPOT_DELIVERY_WEIGHT = 0.05;
/** ... * 1 / (1 + steps from me / this): far spots cost the walk */
const SPOT_TRAVEL_SCALE = 20;
/** Weight of a spawner an opponent is nearer to than the spot is: it would get there first */
const SPOT_CONTESTED_WEIGHT = 0.3;
/** A spawner not seen for this long counts up to twice: a parcel may be lying there */
const SPOT_UNSEEN_MS = 10000;
/**
 * Stand on spots or explore? Standing pays only where parcels spawn in sight often: one spot sees few spawners,
 * while moving also finds parcels lying around for a while. In 16-agent benchmarks standing beat exploring clearly
 * on crossroads (about 12 spawns per minute in sight of the best spot) and lost on maps with 2-7.
 * SPOT_MODE=stand / explore forces one (to compare), auto (default) decides per map with STAND_MIN_SPAWNS_PER_MIN.
 */
const SPOT_MODE = process.env.SPOT_MODE ?? "auto";
const STAND_MIN_SPAWNS_PER_MIN = 10;
/** @returns { boolean } wait on spots (true) or explore (false) */
const standOnSpots = () =>
  SPOT_MODE == "stand" || (SPOT_MODE == "auto" && bestSpotRate * 60 >= STAND_MIN_SPAWNS_PER_MIN);
/** Keep the current spot unless another one scores this much better */
const SPOT_SWITCH_FACTOR = 1.2;
/** Leave the spot (and choose again) after this long without a new parcel in sight */
const SPOT_DWELL_MS = 5000;
/** Only the best spots by their static score are scored in full */
const SPOT_CANDIDATES = 60;

/** The spot I am heading to or standing on, with its expected spawns in sight per second
 * @type { {x:number, y:number, rate:number} | undefined } */
let currentSpot;

/** Opponents in sight right now, or seen lately */
const recentOpponents = () => Array.from(agents.values());

/** @type { function ({x:number, y:number}): boolean } an opponent on the spot or next to it */
function spotCongested(t) {
  return Array.from(agents.values()).some((a) => a.seenAt == lastSensingAt && distance(a, t) <= 1);
}

/**
 * Score of standing on tile t, and its expected parcels spawning in sight per second (before learning).
 * @param { {x:number, y:number} } t
 * @param { {x:number, y:number}[] } opponents
 * @param { number } now
 */
function spotScore(t, opponents, now) {
  const spawners = spotSpawners.get(key(t)) ?? [];
  let weight = 0;
  let uncontested = 0;
  for (const s of spawners) {
    const mine = distance(t, s);
    const contested = opponents.some((a) => distance(a, s) < mine);
    const unseen = Math.min(now - (tileSeenAt.get(key(s)) ?? 0), SPOT_UNSEEN_MS) / SPOT_UNSEEN_MS;
    weight += (contested ? SPOT_CONTESTED_WEIGHT : 1) * (1 + unseen);
    if (!contested) uncontested++;
  }
  const delivery = stepsToDelivery(t);
  const rate = (uncontested + SPOT_CONTESTED_WEIGHT * (spawners.length - uncontested)) * spawnRatePerSpawner();
  return { score: weight / (1 + SPOT_DELIVERY_WEIGHT * delivery), rate };
}

/** Parcels spawning per second on one spawner tile (spawns are spread over all spawners) */
const spawnRatePerSpawner = () => (spawnerTiles.length ? 1000 / game.parcelGenMs / spawnerTiles.length : 0);

/**
 * The best waiting spot from here, or undefined when no spawner can be seen from anywhere reachable.
 * @returns { {x:number, y:number, rate:number} | undefined }
 */
function chooseSpot() {
  const travel = pathsFromMe(true);
  const now = Date.now();
  const opponents = recentOpponents();
  /** @type { {t:{x:number, y:number}, s:number}[] } */
  const candidates = [];
  for (const [k, spawners] of spotSpawners) {
    const t = fromKey(k);
    const steps = travel.get(k)?.steps;
    const delivery = stepsToDelivery(t);
    if (steps === undefined || delivery == Infinity || isBlockedTarget(t) || crates.has(k)) continue;
    candidates.push({ t, s: spawners.length / (1 + SPOT_DELIVERY_WEIGHT * delivery) / (1 + steps / SPOT_TRAVEL_SCALE) });
  }
  candidates.sort((a, b) => b.s - a.s);
  let best = { t: /** @type { {x:number, y:number} | undefined } */ (undefined), score: -Infinity, rate: 0 };
  let current = { score: -Infinity, rate: 0 };
  for (const { t } of candidates.slice(0, SPOT_CANDIDATES)) {
    if (spotCongested(t)) continue;
    const { score, rate } = spotScore(t, opponents, now);
    const total = score / (1 + (travel.get(key(t))?.steps ?? 0) / SPOT_TRAVEL_SCALE);
    if (total > best.score) best = { t, score: total, rate };
  }
  if (currentSpot && !spotCongested(currentSpot) && travel.has(key(currentSpot))) {
    const { score, rate } = spotScore(currentSpot, opponents, now);
    current = { score: score / (1 + (travel.get(key(currentSpot))?.steps ?? 0) / SPOT_TRAVEL_SCALE), rate };
    if (current.score * SPOT_SWITCH_FACTOR >= best.score) return { ...currentSpot, rate };
  }
  return best.t && { ...best.t, rate: best.rate };
}

/**
 * Learning while waiting: how many parcels actually appear in sight per expected one, and the share of them I get.
 */
const waitingLearn = {
  /** standing on a spot right now */
  standing: false,
  /** expected and seen parcels appearing in sight while standing */
  expected: 0,
  seen: 0,
  /** of the parcels seen appearing while standing, the ones I picked up */
  won: 0,
  /** ids of the parcels seen appearing while standing */
  ids: new Set(),
  /** last time a new parcel appeared in sight while standing */
  newsAt: 0,
  /** seen per expected, kept between 0.2 and 3 (pessimistic prior: 1/2 until there is data) */
  rateFactor() {
    return Math.min(3, Math.max(0.2, (this.seen + 1) / (this.expected + 2)));
  },
  /** share of the parcels appearing in sight that I get (pessimistic prior: 1/4) */
  winShare() {
    return (this.won + 1) / (this.seen + 4);
  },
};

/** Deliver right away when a delivery tile is this close */
const DELIVER_NEAR_STEPS = 2;
/** Deliver anyway after holding parcels this long without picking up another one */
const MAX_HOLD_MS = 10000;
/** With decay, keep collecting only when the expected gain beats the decay by this factor... */
const KEEP_MARGIN = 1.5;
/** ...and only once this many parcels were seen appearing in sight (the estimate is learned, not assumed) */
const KEEP_MIN_SEEN = 5;
/** Deliver at this many parcels at the latest: whatever is carried when the game ends is lost (and capacity may be
 * infinite) */
const KEEP_MAX_PARCELS = 3;
/** Last time I picked up a parcel */
let lastPickupAt = 0;

/**
 * Delivery timing: with parcels in the bag, is it better to keep collecting near the spawners than to
 * deliver now? Without decay carrying is free: keep collecting until full, near a delivery tile, or no new pickup
 * for MAX_HOLD_MS. With decay, per second carried parcels lose 1 point each, while waiting is expected to win
 * (parcels spawning in sight) x (share I get) x (mean reward); measured with optimistic guesses, holding cost more
 * than it won (benchmark), so with decay it only keeps collecting on learned evidence.
 */
function keepCollecting() {
  const bag = carried();
  if (!bag.length) return true;
  if (process.env.KEEP_COLLECTING == "0") return false; // switched off: deliver after every pickup, to compare
  if (bag.length >= Math.min(game.capacity, KEEP_MAX_PARCELS)) return false;
  if (stepsToDelivery(me) <= DELIVER_NEAR_STEPS) return false;
  if (Date.now() - lastPickupAt > MAX_HOLD_MS) return false;
  const lossPerSec = (bag.length * 1000) / game.decayMs;
  if (lossPerSec == 0) return true;
  if (waitingLearn.seen < KEEP_MIN_SEEN) return false;
  const rate = (currentSpot?.rate ?? 0) * waitingLearn.rateFactor();
  const gainPerSec = rate * waitingLearn.winShare() * game.rewardAvg;
  return gainPerSec > KEEP_MARGIN * lossPerSec;
}

/**
 * Pipelined steps: the next step is sent while the previous one is
 * still in flight, so that it arrives at the server just as the previous one finishes, instead of one network
 * round trip after it. Both travel the same network delay, so the right gap between sending them is the
 * server's move duration, whatever the latency: it is learned from the steps the server rejects as too early.
 * Several steps may be in flight at once: enough to cover the acknowledgement time, which on the
 * course server (~480 ms) is several times the gap.
 */
const PIPELINE = process.env.PIPELINE ?? "auto";
const pipeline = {
  /** acknowledged steps so far: the step time is only trusted after a few */
  measured: 0,
  /** mode of the last path, to log changes */
  wasOn: false,
  /**
   * Is pipelining worth it now? PIPELINE=1 always, PIPELINE=0 never. By default ("auto") only when a network round
   * trip is added to every step, i.e. acknowledgements take clearly longer than the server's move duration: without
   * latency there is nothing to hide, and the steps sent too early would only cost time.
   */
  on() {
    if (PIPELINE == "1") return true;
    if (PIPELINE == "0") return false;
    return this.measured >= PIPELINE_MIN_MEASURED && game.stepMs > this.gapMs + PIPELINE_MIN_ROUND_TRIP_MS;
  },
  /** ms between sending two consecutive steps: starts at the movement duration plus one clock frame */
  gapMs: 100,
  /** a step rejected as too early (the previous one was still running): wait longer next time */
  early() {
    this.gapMs = Math.min(this.gapMs + PIPELINE_GAP_UP_MS, 1000);
  },
  /** a step accepted: try a little shorter next time */
  accepted() {
    this.gapMs = Math.max(this.gapMs - PIPELINE_GAP_DOWN_MS, 10);
  },
  /**
   * How many steps may be in flight: enough to keep sending one every gapMs until the first is acknowledged,
   * i.e. acknowledgement time / gap, plus one for acknowledgements later than average.
   * PIPELINE_DEPTH=<n> forces it (2 = at most one step ahead).
   */
  depth() {
    if (PIPELINE_DEPTH > 0) return PIPELINE_DEPTH;
    const needed = Math.ceil(game.stepMs / Math.max(this.gapMs, 1)) + 1;
    return Math.min(Math.max(needed, 2), PIPELINE_MAX_DEPTH);
  },
};
const PIPELINE_DEPTH = Number(process.env.PIPELINE_DEPTH ?? 0);
/** Most steps in flight: each one after a failure goes astray, so do not send more than needed */
const PIPELINE_MAX_DEPTH = 6;
/** Pipelined steps not done in a row before waiting for fresh beliefs (an unseen obstacle looks like "too early") */
const PIPELINE_MAX_REJECTED_IN_ROW = 3;
/** Pipeline only when acknowledgements take this much longer than the server's move duration (auto mode) */
const PIPELINE_MIN_ROUND_TRIP_MS = 20;
/** ...as measured over at least this many acknowledged steps */
const PIPELINE_MIN_MEASURED = 10;
/**
 * Gap adaptation: up after an early (rejected) step, down after an accepted one. The ratio is the share of early
 * steps it settles at (5%): an early step costs about one gap, as the steps after it go on
 */
const PIPELINE_GAP_UP_MS = 5;
const PIPELINE_GAP_DOWN_MS = 0.25;

/** @type { function (number): Promise<void> } */
const sleep = (ms) => new Promise((res) => setTimeout(res, Math.max(0, ms)));

/**
 * Would I stop on this tile to pick up or deliver? Steps are not pipelined across such stops.
 * @type { function ({x:number, y:number}): boolean }
 */
function stopsAt(tile) {
  const k = key(tile);
  const pickup = carried().length < game.capacity && freeParcels().some((p) => key(p) == k);
  const deliver = carried().length > 0 && deliveryTiles.some((t) => key(t) == k);
  return pickup || deliver;
}

/**
 * Move along a shortest path on the directed map, avoiding perceived agents and crates and preferring uncongested tiles.
 * The path is recomputed after every step, so it adapts to moving agents.
 * Free parcels on the way are picked up, and carried ones delivered when crossing a delivery tile.
 * @implements { Plan }
 * @extends { PlanBase }
 */
class PathMove extends PlanBase {
  /** @type { function( string, ...any ) : boolean } */
  static isApplicableTo(go_to) {
    return go_to == "go_to";
  }

  /** consecutive failed steps, and sensing events waited for a blocked path */
  #failures = 0;
  #waits = 0;

  /** @type { function( string, ...any ) : Promise<boolean> } */
  async execute(go_to, x, y) {
    const on = pipeline.on();
    if (on != pipeline.wasOn) {
      pipeline.wasOn = on;
      console.log(`pipelined steps ${on ? "on" : "off"}: step acknowledged after ${Math.round(game.stepMs)} ms, one done every ${Math.round(game.paceMs)} ms, gap ${Math.round(pipeline.gapMs)} ms, depth ${pipeline.depth()}`);
    }
    return on ? this.#pipelined({ x, y }) : this.#awaited({ x, y });
  }

  /**
   * The first step from `from` towards `goal`, or undefined when there is none right now.
   * Throws when the goal is unreachable, or blocked by agents for too long (then it becomes a blocked target).
   * @param { {x:number, y:number} } from
   * @param { {x:number, y:number} } goal
   * @returns { Promise<Direction | undefined> }
   */
  async #firstStep(from, goal) {
    const first = pathsFrom(from).get(key(goal))?.first;
    if (first) return first;
    // blocked only by agents (e.g. a narrow corridor)? wait briefly for them to move away,
    // then give up on the target for a while: deliberation picks something else meanwhile
    const reachableIgnoringAgents = pathsFrom(from, true).has(key(goal));
    if (reachableIgnoringAgents && this.#waits++ < BLOCKED_WAIT_SENSINGS) {
      await nextSensing();
      return undefined;
    }
    if (reachableIgnoringAgents) blockTarget(goal);
    throw [reachableIgnoringAgents ? "blocked by agents to" : "no path to", goal.x, goal.y];
  }

  /** A step failed: wait for fresh beliefs and re-plan, or give up after 3 in a row */
  async #failed() {
    if (++this.#failures >= 3) throw ["stucked"];
    await nextSensing();
  }

  /**
   * One step at a time: each step is sent after the previous one is acknowledged.
   * @param { {x:number, y:number} } goal
   */
  async #awaited(goal) {
    while (me.x != goal.x || me.y != goal.y) {
      if (this.stopped) throw ["stopped"];
      const first = await this.#firstStep(me, goal);
      if (!first) continue;
      if (await move(first)) {
        this.#failures = 0;
        await opportunisticActions();
      } else await this.#failed();
    }
    return true;
  }

  /**
   * Pipelined steps: up to pipeline.depth() steps are in flight, each sent pipeline.gapMs after the previous one and
   * planned from where the steps in flight are predicted to end. Not across stops (pick up, deliver) or crate pushes,
   * which go one at a time.
   * Acknowledgements arrive in order. A step rejected as too early (or one that, after it, started from another tile
   * than planned) does not stop the others: the prediction is redone from the acknowledged position, simulating the
   * remaining steps on the map. Only a step blocked by something in the way waits for all and re-plans (#failed).
   * @param { {x:number, y:number} } goal
   */
  async #pipelined(goal) {
    /**
     * @typedef { {direction: Direction, result: Promise<any>, sentAt: number, pushing: boolean, ahead: boolean,
     *   settled: boolean, ok: boolean, kind?: "early" | "astray" | "blocked"} } Step
     */
    /** @type { Step[] } steps sent and not yet handled, in sending order */
    const queue = [];
    /** where the server put me after the last acknowledged step */
    let confirmed = { x: me.x, y: me.y };
    /** steps not done in a row, whatever the reason: an unseen obstacle looks like "too early" */
    let rejectedInRow = 0;
    const drain = async () => {
      const steps = queue.splice(0);
      for (const step of steps) await step.result;
    };
    /** where I end up once the steps in flight are done, if each one does what the map allows */
    const predicted = () => {
      let at = confirmed;
      for (const step of queue) {
        if (step.settled) continue;
        const { dx, dy } = /** @type { {dx:number, dy:number} } */ (MOVES.find((m) => m.direction == step.direction));
        const to = { x: at.x + dx, y: at.y + dy };
        if (canEnter(to, step.direction)) at = to;
      }
      return at;
    };

    while (true) {
      if (this.stopped) {
        await drain(); // the next intention's first step would be rejected while these run
        throw ["stopped"];
      }
      // handle the acknowledged steps, in order
      let blocked = false;
      while (queue.length && queue[0].settled) {
        const step = /** @type { Step } */ (queue.shift());
        if (step.ok) {
          this.#failures = 0;
          rejectedInRow = 0;
        } else if (step.kind == "blocked" || ++rejectedInRow >= PIPELINE_MAX_REJECTED_IN_ROW) blocked = true;
      }
      if (blocked) {
        rejectedInRow = 0;
        await drain();
        await this.#failed();
        continue;
      }

      const last = queue.at(-1);
      if (!last) confirmed = { x: me.x, y: me.y };
      const at = last ? predicted() : me;
      if (last && (key(at) == key(goal) || stopsAt(at) || last.pushing)) {
        await queue[0].result; // the steps in flight end where I stop: let them finish
        continue;
      }
      if (!last) {
        await opportunisticActions();
        if (me.x == goal.x && me.y == goal.y) return true;
      }
      if (queue.length >= pipeline.depth()) {
        await queue[0].result;
        continue;
      }

      /** @type { Direction | undefined } */
      let first;
      try {
        first = await this.#firstStep(at, goal);
      } catch (error) {
        await drain(); // the next intention's first step would be rejected while these run
        throw error;
      }
      if (!first) continue;
      const { dx, dy } = /** @type { {dx:number, dy:number} } */ (MOVES.find((m) => m.direction == first));
      const to = { x: at.x + dx, y: at.y + dy };
      const pushing = crates.has(key(to));
      // with n steps in flight, this one may start up to n tiles from where it was planned if some of them do not
      // go as predicted: it must not push a crate from there. Pushes go one at a time: crate beliefs change with them
      if (last && (pushing || crateWithin(to, queue.length))) {
        await queue[0].result;
        continue;
      }
      if (last) {
        const wait = last.sentAt + pipeline.gapMs - Date.now();
        if (wait > 0) {
          await Promise.race([sleep(wait), queue[0].result]);
          continue; // re-plan: an acknowledgement or beliefs may have changed meanwhile
        }
      }

      /** @type { Step } */
      const step = { direction: first, result: move(first, at), sentAt: Date.now(), pushing, ahead: !!last, settled: false, ok: false };
      step.result = step.result.then((moved) => {
        const from = confirmed; // acknowledgements arrive in order: this is where the step really started
        if (moved) {
          confirmed = { x: moved.x, y: moved.y };
          if (step.ahead) pipeline.accepted();
        } else {
          const target = { x: from.x + dx, y: from.y + dy };
          if (!canEnter(target, first)) step.kind = "astray"; // started elsewhere than planned, into a wall
          else if (step.ahead && !obstacles().has(key(target)) && !crates.has(key(target))) {
            step.kind = "early"; // nothing in the way: it arrived while the previous step was still running
            pipeline.early();
          } else step.kind = "blocked";
        }
        step.settled = true;
        step.ok = !!moved;
        return moved;
      });
      queue.push(step);
      debug(`pipe sent ${first} inflight=${queue.length} depth=${pipeline.depth()} gap=${Math.round(pipeline.gapMs)} ack=${Math.round(game.stepMs)}`);
    }
  }
}

/**
 * Is a believed crate within `n` steps (Manhattan distance) of `tile`?
 * @type { function ({x:number, y:number}, number): boolean }
 */
function crateWithin(tile, n) {
  for (const k of crates) {
    const [x, y] = k.split("_").map(Number);
    if (Math.abs(x - tile.x) + Math.abs(y - tile.y) <= n) return true;
  }
  return false;
}

// plan classes are added to plan library, tried in this order.
// No blind fallback: moving while ignoring the map does not respect the arrows.
planLibrary.push(GoPickUp);
planLibrary.push(GoSwap);
planLibrary.push(GoDeliver);
planLibrary.push(Explore);
planLibrary.push(WaitAtSpot);
planLibrary.push(PathMove);
