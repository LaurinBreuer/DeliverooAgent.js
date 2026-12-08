/**
 * Built-in measurements of how the agent spends its time.
 *
 * Every STATS_INTERVAL_MS a single line is printed, parsed by the benchmark (challenge1/test/bench.sh):
 *   STATS window_ms=5000 steps=46 rejected=1 step_ms=101 idle_ms=240 waiting_ms=0 switches=2 pushes=0 score=120
 * - steps / rejected: moves acknowledged as done / refused by the server
 * - step_ms: mean time from sending a move to its acknowledgement
 * - pace_ms: mean time between two consecutive done steps while walking (gaps over 1 s are not walking):
 *   equal to step_ms when every step is awaited, shorter when steps are pipelined
 * - idle_ms: unintended standing still (blocked, waiting for perception, nothing to do)
 * - waiting_ms: deliberate standing still (e.g. on a waiting spot)
 * - deliveries / delivered: putdowns on a delivery tile, and the parcels they banked
 * - swaps: carried parcels put down for a better one
 */

const STATS_INTERVAL_MS = 5000;

const zero = () => ({ steps: 0, rejected: 0, stepMsSum: 0, paceMsSum: 0, paces: 0, idleMs: 0, waitingMs: 0, switches: 0, pushes: 0, deliveries: 0, delivered: 0, swaps: 0 });
let counters = zero();
let windowStart = Date.now();
/** when the last step was done, 0 if none */
let lastStepDoneAt = 0;
/** start of an open idle period (no intention to work on), 0 if none */
let idleSince = 0;
/** @type { () => number } */
let scoreOf = () => 0;

export const stats = {
  /** @param { () => number } getScore read when printing */
  start(getScore) {
    scoreOf = getScore;
    setInterval(() => stats.print(), STATS_INTERVAL_MS).unref();
    // the benchmark stops the agent with SIGTERM: report the last, partial window too
    for (const signal of /** @type {const} */ (["SIGTERM", "SIGINT"]))
      process.once(signal, () => {
        stats.print();
        process.exit(0);
      });
  },

  /** A move was acknowledged after `ms`, done or refused */
  step(ms, ok) {
    counters.stepMsSum += ms;
    if (ok) {
      counters.steps++;
      const now = Date.now();
      if (lastStepDoneAt && now - lastStepDoneAt < 1000) {
        counters.paceMsSum += now - lastStepDoneAt;
        counters.paces++;
      }
      lastStepDoneAt = now;
    } else counters.rejected++;
  },

  /** `ms` spent standing still unintentionally */
  idle(ms) {
    counters.idleMs += ms;
  },

  /** `ms` spent standing still deliberately */
  waiting(ms) {
    counters.waitingMs += ms;
  },

  /** Nothing to work on: idle until `busy()` */
  nothingToDo() {
    if (!idleSince) idleSince = Date.now();
  },
  busy() {
    if (idleSince) counters.idleMs += Date.now() - idleSince;
    idleSince = 0;
  },

  switched() {
    counters.switches++;
  },
  pushed() {
    counters.pushes++;
  },
  swapped() {
    counters.swaps++;
  },

  /** A putdown on a delivery tile banked `n` parcels */
  delivery(n) {
    counters.deliveries++;
    counters.delivered += n;
  },

  print() {
    const now = Date.now();
    if (idleSince) {
      counters.idleMs += now - idleSince;
      idleSince = now;
    }
    const c = counters;
    const moves = c.steps + c.rejected;
    console.log(
      `STATS window_ms=${now - windowStart} steps=${c.steps} rejected=${c.rejected}` +
        ` step_ms=${moves ? Math.round(c.stepMsSum / moves) : 0} pace_ms=${c.paces ? Math.round(c.paceMsSum / c.paces) : 0}` +
        ` idle_ms=${Math.round(c.idleMs)}` +
        ` waiting_ms=${Math.round(c.waitingMs)} switches=${c.switches} pushes=${c.pushes}` +
        ` deliveries=${c.deliveries} delivered=${c.delivered} swaps=${c.swaps} score=${scoreOf()}`
    );
    counters = zero();
    windowStart = now;
  },
};
