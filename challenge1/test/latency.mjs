// Simulated network latency for any agent script, without changing it:
//   LATENCY_MS=50 node --import ./challenge1/test/latency.mjs challenge1/agent.js
// LATENCY_MS is the round trip: every action (move, pickup, putdown) waits LATENCY_MS/2 before it is sent
// and LATENCY_MS/2 after its acknowledgement arrives, and every 'sensing' event is delivered LATENCY_MS/2 late.
// Works by patching the SDK socket class before the agent connects (DjsConnect copies its methods onto the socket).
// Without LATENCY_MS (or 0) nothing is patched.
import { DjsClientSocket } from "@unitn-asa/deliveroo-js-sdk/client/DjsClientSocket.js";

const latencyMs = Number(process.env.LATENCY_MS ?? 0);

if (latencyMs > 0) {
  const half = latencyMs / 2;
  const sleep = (/** @type {number} */ ms) => new Promise((res) => setTimeout(res, ms));
  const proto = /** @type {any} */ (DjsClientSocket.prototype);
  const base = Object.getPrototypeOf(proto); // socket.io-client Socket: the real on/off

  const emitAndResolveOnAck = proto.emitAndResolveOnAck;
  proto.emitAndResolveOnAck = async function (/** @type {any[]} */ ...args) {
    await sleep(half);
    try {
      return await emitAndResolveOnAck.apply(this, args);
    } finally {
      await sleep(half);
    }
  };

  /** @type { WeakMap<Function, Function> } listener → its delayed wrapper, so that off() still finds it */
  const delayed = new WeakMap();
  proto.on = function (/** @type {string} */ event, /** @type {Function} */ listener) {
    if (event != "sensing") return base.on.call(this, event, listener);
    let wrapper = delayed.get(listener);
    if (!wrapper) {
      wrapper = (/** @type {any[]} */ ...args) => setTimeout(() => listener(...args), half);
      delayed.set(listener, wrapper);
    }
    return base.on.call(this, event, wrapper);
  };
  proto.off = function (/** @type {string} */ event, /** @type {Function} */ listener) {
    return base.off.call(this, event, (event == "sensing" && delayed.get(listener)) || listener);
  };

  console.log(`simulated latency: ${latencyMs} ms round trip`);
}
