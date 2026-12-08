// Records a game as seen by an admin ("god view"): every sensing event with all parcels and agents, one JSON
// line each, for offline analysis of who got which parcel and where everyone was (see analyze.py).
//   PORT=8080 ADMIN_TOKEN=... node challenge1/test/observe.mjs <out.jsonl>
// Lines: {"t": epoch ms, "parcels": [{id,x,y,carriedBy,reward}], "agents": [{id,name,x,y,score}]}
// The first line is {"t":...,"map":{width,height,tiles}} when the map arrives.
import { createWriteStream } from "fs";
import { DjsConnect } from "@unitn-asa/deliveroo-js-sdk/client";

const out = createWriteStream(process.argv[2] ?? "observe.jsonl");
const socket = DjsConnect(`http://localhost:${process.env.PORT ?? 8080}`, process.env.ADMIN_TOKEN);

socket.onMap((width, height, tiles) => out.write(JSON.stringify({ t: Date.now(), map: { width, height, tiles } }) + "\n"));

socket.onSensing(({ parcels = [], agents = [] }) => {
  out.write(
    JSON.stringify({
      t: Date.now(),
      parcels: parcels.map(({ id, x, y, carriedBy, reward }) => ({ id, x, y, carriedBy, reward })),
      agents: agents.map(({ id, name, x, y, score }) => ({ id, name, x, y, score })),
    }) + "\n"
  );
});

for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => out.end(() => process.exit(0)));
