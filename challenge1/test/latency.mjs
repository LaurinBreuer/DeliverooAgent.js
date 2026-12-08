// Simulated network latency for any agent script, without changing it:
//   LATENCY_MS=50 node --import ./challenge1/test/latency.mjs challenge1/agent.js
// LATENCY_MS is the round trip: every action (move, pickup, putdown) waits LATENCY_MS/2 before it is sent
// and LATENCY_MS/2 after its acknowledgement arrives, and every 'sensing' event is delivered LATENCY_MS/2 late.
// Works by patching the SDK socket class before the agent connects (DjsConnect copies its methods onto the socket).
// Without LATENCY_MS (or 0) nothing is patched.
// LATENCY_JITTER_MS (default 0) adds a random delay to every message, exponential with a mean of LATENCY_JITTER_MS/2
// per direction, so LATENCY_MS is the shortest round trip. Messages stay in order in each direction, as on the one
// TCP connection of a real game. The course server (2026-12-07, VPN): round trip median 229 ms, p10 186, p90 457;
// LATENCY_MS=190 LATENCY_JITTER_MS=80 gives median ~250, p90 ~340.
import { DjsClientSocket } from "@unitn-asa/deliveroo-js-sdk/client/DjsClientSocket.js";

const latencyMs = Number(process.env.LATENCY_MS ?? 0);
const jitterMs = Number(process.env.LATENCY_JITTER_MS ?? 0);

if (latencyMs > 0) {
  const half = latencyMs / 2;
  const sleep = (/** @type {number} */ ms) => new Promise((res) => setTimeout(res, Math.max(0, ms)));
  /** one-way delay of a message sent now: never before the previous message in the same direction */
  const channel = () => {
    let lastAt = 0;
    return () => {
      const extra = jitterMs > 0 ? (-jitterMs / 2) * Math.log(1 - Math.random()) : 0;
      lastAt = Math.max(lastAt, Date.now() + half + extra);
      return lastAt - Date.now();
    };
  };
  const outgoing = channel();
  const incoming = channel(); // acknowledgements and sensing events share it
  const proto = /** @type {any} */ (DjsClientSocket.prototype);
  const base = Object.getPrototypeOf(proto); // socket.io-client Socket: the real on/off

  const emitAndResolveOnAck = proto.emitAndResolveOnAck;
  proto.emitAndResolveOnAck = async function (/** @type {any[]} */ ...args) {
    await sleep(outgoing());
    try {
      return await emitAndResolveOnAck.apply(this, args);
    } finally {
      await sleep(incoming());
    }
  };

  /** @type { WeakMap<Function, Function> } listener → its delayed wrapper, so that off() still finds it */
  const delayed = new WeakMap();
  proto.on = function (/** @type {string} */ event, /** @type {Function} */ listener) {
    if (event != "sensing") return base.on.call(this, event, listener);
    let wrapper = delayed.get(listener);
    if (!wrapper) {
      wrapper = (/** @type {any[]} */ ...args) => setTimeout(() => listener(...args), incoming());
      delayed.set(listener, wrapper);
    }
    return base.on.call(this, event, wrapper);
  };
  proto.off = function (/** @type {string} */ event, /** @type {Function} */ listener) {
    return base.off.call(this, event, (event == "sensing" && delayed.get(listener)) || listener);
  };

  console.log(`simulated latency: ${latencyMs} ms round trip` + (jitterMs ? ` + jitter ${jitterMs} ms` : ""));
}
