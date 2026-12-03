/**
 * The only module that calls emitMove. Next move is the next loop turn after ack.
 * Thinking happens before a move is sent, never inside onSensing.
 */

import { carried, key, noteCarried, noteDropped, notePush, state } from "./beliefs.js";
import { control, noteFail, noteProgress, think } from "./intentions.js";

const acks = [];
const cycles = [];
let lastCall = 0;

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

export function speedSummary() {
  return {
    ack: median(acks),
    cycle: median(cycles),
    n: acks.length,
    limit: state.game.movementMs,
    score: state.me.score,
    intent: control.id,
  };
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function onDelivery() {
  return state.tiles.get(key(state.me)) === "2";
}

async function grab(socket) {
  try {
    const picked = (await socket.emitPickup()) ?? [];
    noteCarried(picked.map((p) => p.id));
  } catch {
    /* sensing will correct the bag */
  }
}

async function drop(socket, ids) {
  try {
    const dropped = (ids?.length ? await socket.emitPutdown(ids) : await socket.emitPutdown()) ?? [];
    noteDropped(
      dropped.map((p) => p.id),
      onDelivery(),
    );
  } catch {
    /* sensing will correct the bag */
  }
}

async function opportunistic(socket) {
  const here = key(state.me);
  const next = control.script[0];
  if (next?.kind === "pickup" || next?.kind === "putdown") return;
  const parcelHere = [...state.parcels.values()].some((p) => !p.carriedBy && key(p) === here);
  if (parcelHere && carried().length < state.game.capacity) await grab(socket);
}

export function startExecutor(socket) {
  setInterval(() => {
    const summary = speedSummary();
    if (!summary.n) return;
    console.log("SPEED", JSON.stringify(summary));
  }, 2000);
  const finish = () => {
    console.log("SPEED", JSON.stringify(speedSummary()));
    process.exit(0);
  };
  process.on("SIGTERM", finish);
  process.on("SIGINT", finish);
  loop(socket);
}

async function loop(socket) {
  let lastThink = 0;
  while (true) {
    try {
    if (state.me.x < 0 || !state.walkable.size) {
      await sleep(30);
      continue;
    }

    if (onDelivery() && carried().length) {
      await drop(socket, null);
      control.script = [];
      control.id = "";
      think("deliver");
      lastThink = Date.now();
      continue;
    }

    const stale = Date.now() - lastThink > state.game.movementMs * 4;
    if (!control.script.length || state.urgent || stale) {
      state.urgent = false;
      think(control.script.length ? "tick" : "empty");
      lastThink = Date.now();
    }

    const step = control.script[0];
    if (!step) {
      await sleep(state.game.movementMs);
      continue;
    }

    if (step.kind === "move") {
      const from = { x: state.me.x, y: state.me.y };
      const started = Date.now();
      if (lastCall) {
        cycles.push(started - lastCall);
        if (cycles.length > 80) cycles.shift();
      }
      lastCall = started;
      let moved = false;
      try {
        moved = await socket.emitMove(step.dir);
      } catch {
        moved = false;
      }
      if (moved) {
        acks.push(Date.now() - started);
        if (acks.length > 80) acks.shift();
        if (control.script[0] === step) control.script.shift();
        notePush(from, step.dir);
        state.me.x = moved.x;
        state.me.y = moved.y;
        noteProgress();
        await opportunistic(socket);
      } else {
        noteFail();
        think("fail");
        lastThink = Date.now();
        await sleep(state.game.movementMs);
      }
      continue;
    }

    if (step.kind === "putdown") {
      await drop(socket, step.ids);
      if (control.script[0] === step) control.script.shift();
      continue;
    }

    if (step.kind === "pickup") {
      await grab(socket);
      if (control.script[0] === step) control.script.shift();
      continue;
    }

    control.script.shift();
    } catch (err) {
      console.log("loop", err?.message ?? err);
      control.script = [];
      await sleep(state.game.movementMs || 50);
    }
  }
}

export async function runCircle(socket) {
  while (state.me.x < 0) await sleep(20);
  const dirs = ["right", "down", "left", "up"];
  const gaps = [];
  let prevAck = 0;
  for (let i = 0; i < 40 && acks.length < 12; i++) {
    const started = Date.now();
    if (prevAck) gaps.push(started - prevAck);
    let moved = false;
    try {
      moved = await socket.emitMove(dirs[i % 4]);
    } catch {
      moved = false;
    }
    if (moved) {
      prevAck = Date.now();
      acks.push(prevAck - started);
      state.me.x = moved.x;
      state.me.y = moved.y;
    }
  }
  console.log("CIRCLE", JSON.stringify({ ...speedSummary(), gap: median(gaps) }));
  process.exit(0);
}
