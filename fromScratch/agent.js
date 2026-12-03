import "dotenv/config";
import { DjsConnect } from "@unitn-asa/deliveroo-js-sdk/client";
import { attachBeliefs } from "./beliefs.js";
import { runCircle, startExecutor } from "./executor.js";

const token = process.env.TOKEN;
const socket = token
  ? DjsConnect(process.env.HOST, token, process.env.NAME)
  : DjsConnect(process.env.HOST, undefined, process.env.NAME);

attachBeliefs(socket);

if (process.env.CIRCLE === "1") runCircle(socket);
else startExecutor(socket);
