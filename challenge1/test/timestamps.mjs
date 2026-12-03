// Preload: prefixes every console.log line with the epoch time in ms, to line agent logs up with observe.mjs.
//   node --import ./challenge1/test/timestamps.mjs <agent>
const log = console.log.bind(console);
console.log = (...args) => log(Date.now(), ...args);
