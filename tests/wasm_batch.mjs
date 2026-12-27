// Runs the browser build of the engine under Node: node wasm_batch.mjs SEED DEMAND SECONDS ADAPTIVE [CLOSED]
import { readFileSync } from "node:fs";
import createEngine from "../web/src/wasm/engine.js";

const [seed, demand, seconds, adaptive, closed] = process.argv.slice(2);
const m = await createEngine();
const text = (name) => m.stringToNewUTF8(readFileSync(new URL(`../data/${name}`, import.meta.url), "utf8"));
m._city_open(text("network.txt"), text("signal_plan.txt"), +seed, +demand, +seconds, +adaptive);
if (closed) m._city_close_roads(m.stringToNewUTF8(closed));
console.log(m.UTF8ToString(m._city_batch()));
