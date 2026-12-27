// Runs the C++ engine in a background thread, so the page stays smooth.
import createEngine, { type EngineModule } from "../wasm/engine.js";

export type Job =
  | { kind: "map"; network: string; plan: string }
  | { kind: "live"; demand: number }
  | { kind: "command"; line: string }
  | { kind: "batch"; seed: number; demand: number; adaptive: boolean; closed: number[] };

const WARM_UP = 420, PERIOD = 1800, TICK = 100;
const loading = createEngine();
let network = "", plan = "";

function open(m: EngineModule, seed: number, demand: number, seconds: number, adaptive: boolean) {
  const roads = m.stringToNewUTF8(network), timings = m.stringToNewUTF8(plan);
  m._city_open(roads, timings, seed, demand, seconds, adaptive ? 1 : 0);
  m._free(roads);
  m._free(timings);
}

function pass(m: EngineModule, text: string, use: (pointer: number) => void) {
  const pointer = m.stringToNewUTF8(text);
  use(pointer);
  m._free(pointer);
}

async function handle(job: Job) {
  const m = await loading;
  if (job.kind === "map") ({ network, plan } = job);
  else if (job.kind === "command") pass(m, job.line, m._city_command);
  else if (job.kind === "batch") {
    open(m, job.seed, job.demand, PERIOD, job.adaptive);
    if (job.closed.length) pass(m, job.closed.join(","), m._city_close_roads);
    postMessage(JSON.parse(m.UTF8ToString(m._city_batch())));
  } else {
    open(m, 1, job.demand, WARM_UP, false);
    m._city_live();
    setInterval(() => postMessage(JSON.parse(m.UTF8ToString(m._city_frame(TICK / 1000)))), TICK);
  }
}

// Jobs run strictly in order. A failure is rethrown outside the promise so the page's onerror sees it.
let queue: Promise<void> = Promise.resolve();
onmessage = (e: MessageEvent<Job>) => {
  queue = queue.then(() => handle(e.data)).catch((error) => {
    setTimeout(() => { throw error; });
  });
};
