/**
 * Options and utility. decayPerStep comes from the server config, never from measured lag.
 */

import { carried, decayPerStep, freeParcels, key, rewardOf, state } from "./beliefs.js";
import { deliveryField, distFrom, fieldFromMe, nearestDelivery, nearestDeliverySteps, openingPush, pathDirs, stepsTo, MOVES, canEnter } from "./planner.js";

const RIVAL_SHARE = 0.4;
const CLUSTER_BONUS = 0.3;
const CLUSTER_RADIUS = 3;
const PICK_MARGIN = 4;
const SWAP_MARGIN = 8;
const MEMORY_MS = 8000;
const FORGET_MS = 15000;
const VIEW_MS = 1500;
const DELAY_DIV = 100;

export { FORGET_MS };

function manhattan(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function moves(dirs) {
  return (dirs ?? []).map((dir) => ({ kind: "move", dir }));
}

function remembered(p) {
  const age = Date.now() - p.seenAt;
  if (age >= FORGET_MS) return 0;
  return rewardOf(p) * Math.exp(-age / MEMORY_MS);
}

function inView(p) {
  return Date.now() - p.seenAt < VIEW_MS;
}

/** 0 = a rival's real path is clearly shorter, skip. 0.4 = tied. 1 = I am closer. */
function rivalShare(p, steps, rivalDist) {
  let share = 1;
  for (const [, dist] of rivalDist) {
    const d = dist.get(key(p));
    if (d == null || !Number.isFinite(d)) continue;
    if (d + 1 < steps) return 0;
    if (d <= steps) share = RIVAL_SHARE;
  }
  return share;
}

function delayCost(bagSum, detour) {
  return (bagSum / DELAY_DIV) * detour * (state.game.movementMs / 50);
}

function clusterBonus(p) {
  if (carried().length + 1 >= state.game.capacity) return 0;
  let extra = 0;
  for (const o of freeParcels()) {
    if (o.id === p.id || remembered(o) <= 0) continue;
    if (manhattan(p, o) <= CLUSTER_RADIUS) extra += CLUSTER_BONUS * remembered(o);
  }
  return extra;
}

export function bestOption(cooled) {
  if (state.me.x < 0 || !state.walkable.size) return null;
  fieldFromMe();
  const deliv = deliveryField();
  const dps = decayPerStep();
  const bag = carried();
  const bagSum = bag.reduce((s, p) => s + rewardOf(p), 0);
  /** @type {{id:string, utility:number, script:any[]}[]} */
  const opts = [];

  const deliverSteps = nearestDeliverySteps();
  const deliverU = bag.length && deliverSteps < Infinity ? bagSum - bag.length * dps * deliverSteps : -Infinity;
  if (deliverU > -Infinity) {
    const tile = nearestDelivery();
    if (tile) {
      const dirs = pathDirs(tile.tile.x, tile.tile.y);
      if (dirs) {
        opts.push({
          id: "go_deliver",
          utility: deliverU,
          script: [...moves(dirs), { kind: "putdown", ids: null }],
        });
      }
    }
  }

  const full = bag.length >= state.game.capacity;
  const fair = distFrom(state.me.x, state.me.y);
  const rivalDist = [];
  for (const a of state.agents.values()) rivalDist.push([a.id, distFrom(a.x, a.y)]);
  for (const p of freeParcels()) {
    if (cooled?.(p.id) || remembered(p) <= 0) continue;
    if (full && !inView(p)) continue;
    const steps = stepsTo(p);
    if (!Number.isFinite(steps)) continue;
    const after = deliv.get(key(p)) ?? Infinity;
    if (!Number.isFinite(after)) continue;
    const fairSteps = fair.get(key(p)) ?? steps;
    const share = rivalShare(p, fairSteps, rivalDist);
    if (share === 0) continue;
    const r = share * remembered(p);
    const room = !full;
    if (room) {
      const carrying = bag.length > 0 && Number.isFinite(deliverSteps);
      const detour = carrying ? Math.max(0, steps + after - deliverSteps) : 0;
      const delay = delayCost(bagSum, detour);
      const marginal = carrying
        ? r + clusterBonus(p) - (bag.length + 1) * dps * (steps + after) + bag.length * dps * deliverSteps - delay
        : r + clusterBonus(p) - dps * (steps + after);
      if (carrying ? marginal <= PICK_MARGIN : marginal <= 0) continue;
      const dirs = pathDirs(p.x, p.y);
      if (!dirs) continue;
      opts.push({
        id: `go_pick_up:${p.id}`,
        utility: Number.isFinite(deliverU) ? deliverU + marginal : marginal,
        chaseId: p.id,
        script: [...moves(dirs), { kind: "pickup" }],
      });
      continue;
    }
    if (!bag.length || !Number.isFinite(deliverSteps)) continue;
    const worst = [...bag].sort((a, b) => rewardOf(a) - rewardOf(b))[0];
    const putExtra = steps === 0 ? 2 : 1;
    const detour = Math.max(0, steps + putExtra + after - deliverSteps);
    const swapMarginal = r - rewardOf(worst) - bag.length * dps * detour - delayCost(bagSum, detour);
    if (swapMarginal <= SWAP_MARGIN) continue;
    const script = swapScript(p, worst.id, steps);
    if (!script) continue;
    opts.push({ id: `go_swap:${p.id}`, utility: deliverU + swapMarginal, chaseId: p.id, script });
  }

  if (!Number.isFinite(deliverSteps)) {
    const open = openingPush();
    if (open) {
      opts.push({ id: open.id, utility: 0.2, chaseId: "", script: moves(open.dirs) });
    }
  }

  opts.sort((a, b) => b.utility - a.utility);
  if (opts.length) return opts[0];
  return exploreOption();
}

function swapScript(p, worstId, steps) {
  if (steps === 0) {
    const side = aside();
    if (!side) return null;
    const back = { up: "down", down: "up", left: "right", right: "left" }[side];
    return [
      { kind: "move", dir: side },
      { kind: "putdown", ids: [worstId] },
      { kind: "move", dir: back },
      { kind: "pickup" },
    ];
  }
  const dirs = pathDirs(p.x, p.y);
  if (!dirs || !dirs.length) return null;
  return [
    ...moves(dirs.slice(0, -1)),
    { kind: "putdown", ids: [worstId] },
    { kind: "move", dir: dirs[dirs.length - 1] },
    { kind: "pickup" },
  ];
}

function aside() {
  for (const m of MOVES) {
    const nxt = { x: state.me.x + m.dx, y: state.me.y + m.dy };
    const k = key(nxt);
    if (!state.walkable.has(k) || state.crates.has(k)) continue;
    if (!canEnter(state.me, nxt)) continue;
    return m.direction;
  }
  return null;
}

function exploreOption() {
  const now = Date.now();
  let best = null;
  let bestScore = -Infinity;
  const pool = state.spawners.length ? state.spawners : [];
  for (const t of pool) {
    const steps = stepsTo(t);
    if (!Number.isFinite(steps) || steps === 0) continue;
    const k = key(t);
    const stale = now - (state.seenAt.get(k) ?? 0);
    const score = stale + (state.heat.get(k) ?? 0) * 15000 - steps * 100;
    if (score > bestScore) {
      bestScore = score;
      best = t;
    }
  }
  if (!best) return null;
  const dirs = pathDirs(best.x, best.y);
  if (!dirs?.length) return null;
  return { id: `explore:${key(best)}`, utility: 0.05, chaseId: "", script: moves(dirs) };
}
