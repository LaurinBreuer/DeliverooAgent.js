/**
 * Revise: keep the current script unless it is invalid or the gain beats the margin.
 * The executor is not restarted. Only the direction queue is replaced.
 */

import { carried, rewardOf, state } from "./beliefs.js";
import { bestOption, FORGET_MS } from "./desires.js";
import { degree, fieldFromMe, pathDirs, MOVES } from "./planner.js";
import { key } from "./beliefs.js";

const MARGIN_IDLE = 6;
const MARGIN_WALK = 12;

export const control = {
  /** @type {{kind:string, dir?:string, ids?:string[]|null}[]} */
  script: [],
  id: "",
  utility: -Infinity,
  since: 0,
};

const fails = new Map();
const cooldown = new Map();

function cooled(id) {
  return (cooldown.get(id) ?? 0) > Date.now();
}

export function noteFail() {
  const id = control.id || "move";
  const n = (fails.get(id) ?? 0) + 1;
  fails.set(id, n);
  if (n >= 3) {
    cooldown.set(id, Date.now() + 5000);
    fails.set(id, 0);
    console.log("cooldown", id);
  }
  control.script = [];
  state.urgent = true;
}

export function noteProgress() {
  if (control.id) fails.set(control.id, 0);
}

function alive() {
  if (control.id.startsWith("go_pick_up:") || control.id.startsWith("go_swap:")) {
    const id = control.id.split(":")[1];
    const p = state.parcels.get(id);
    if (!p || p.carriedBy || rewardOf(p) <= 0 || Date.now() - p.seenAt >= FORGET_MS) return false;
    if (control.id.startsWith("go_pick_up:") && carried().length >= state.game.capacity) return false;
    return true;
  }
  if (control.id === "go_deliver") return carried().length > 0;
  return true;
}

function adopt(opt, why) {
  if (!opt) {
    control.script = [];
    control.id = "";
    control.utility = -Infinity;
    state.chaseId = "";
    return;
  }
  if (opt.id === control.id && control.script.length && why !== "tick" && why !== "fail") return;
  const changed = opt.id !== control.id;
  control.script = opt.script;
  control.id = opt.id;
  control.utility = opt.utility;
  control.since = Date.now();
  state.chaseId = opt.chaseId || "";
  if (changed || why === "fail") console.log("intend", why, opt.id, "u", opt.utility.toFixed(1), "steps", opt.script.length);
}

function yieldScript() {
  const step = control.script.find((s) => s.kind === "move");
  if (!step) return null;
  const dx = step.dir === "right" ? 1 : step.dir === "left" ? -1 : 0;
  const dy = step.dir === "up" ? 1 : step.dir === "down" ? -1 : 0;
  const nxt = { x: state.me.x + dx, y: state.me.y + dy };
  const here = key(state.me);
  const narrow = state.bottlenecks.has(here) || degree(here) <= 2;
  if (!narrow) return null;
  let blocker = false;
  for (const a of state.agents.values()) {
    if (!(a.id > state.me.id)) continue;
    if (Date.now() - a.seenAt > 1500) continue;
    const ax = Math.round(a.x);
    const ay = Math.round(a.y);
    if (ax === nxt.x && ay === nxt.y) blocker = true;
  }
  if (!blocker) return null;
  const dist = fieldFromMe().dist;
  let best = null;
  for (const [k, d] of dist) {
    if (d === 0 || d > 4) continue;
    if (state.bottlenecks.has(k)) continue;
    if (!best || d < best.d) best = { k, d };
  }
  if (!best) return null;
  const [x, y] = best.k.split("_").map(Number);
  const dirs = pathDirs(x, y);
  if (!dirs?.length) return null;
  return dirs.slice(0, 4).map((dir) => ({ kind: "move", dir }));
}

/** Called between moves, never from onSensing. */
export function think(why) {
  if (state.me.x < 0 || !state.walkable.size) return;
  const escape = yieldScript();
  if (escape) {
    adopt({ id: "yield", utility: 1e9, chaseId: "", script: escape }, "yield");
    return;
  }
  const opt = bestOption(cooled);
  if (!opt) {
    adopt(null, why);
    return;
  }
  const margin = control.script.length > 2 ? MARGIN_WALK : MARGIN_IDLE;
  const same = opt.id === control.id;
  const invalid = !control.id || !control.script.length || !alive();
  if (invalid || same || opt.utility > control.utility + margin) adopt(opt, why);
}

export { MOVES };
