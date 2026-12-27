import cityUrl from "../../../data/city.json?url";
import networkUrl from "../../../data/network.txt?url";
import planUrl from "../../../data/signal_plan.txt?url";
import type { City, Frame, Result } from "../types";
import { compare, type Batch } from "./compare";
import { LiveView, type Backend, type Controls, type Status } from "./types";
import type { Job } from "./worker";

const SEEDS = [1, 2, 3, 4, 5, 6];
const STORE = "metropolis-experiments";
const KEEP = 20;

const load = async (url: string) => {
  const reply = await fetch(url).catch(() => null);
  if (!reply?.ok) throw new Error("The city could not be downloaded. Check your connection and reload the page.");
  return reply;
};
let map: Promise<Job> | undefined;
const loadMap = () => (map ??= Promise.all([networkUrl, planUrl].map((u) => load(u).then((r) => r.text())))
  .then(([network, plan]) => ({ kind: "map", network, plan })));
let city: Promise<City> | undefined;
const loadCity = () => (city ??= load(cityUrl).then((r) => r.json()));

async function startWorker() {
  const text = await loadMap();
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  worker.postMessage(text);
  return worker;
}

class BrowserView extends LiveView {
  private worker?: Worker;
  private stopped = false;

  constructor(controls: Controls, onFrame: (f: Frame) => void, onStatus: (s: Status) => void) {
    super(controls);
    onStatus("connecting");
    startWorker().then((worker) => {
      if (this.stopped) return worker.terminate();
      this.worker = worker;
      worker.onmessage = (e: MessageEvent<Frame>) => {
        onStatus("live");
        onFrame(e.data);
      };
      worker.onerror = () => onStatus("lost");
      worker.postMessage({ kind: "live", demand: this.controls.demand } satisfies Job);
      this.sendAll();
    }).catch(() => onStatus("lost"));
  }

  protected send(what: string, value: string | number | number[]) {
    this.worker?.postMessage({ kind: "command", line: `${what} ${value}` } satisfies Job);
  }

  stop() {
    this.stopped = true;
    this.worker?.terminate();
  }
}

/** Share the runs between a few threads, leaving some of the processor for the live view. */
async function runAll(jobs: Job[], onDone: () => void) {
  const results: Batch[] = [];
  let next = 0;
  const threads = Math.min(4, jobs.length, Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
  const workers = await Promise.all(Array.from({ length: threads }, startWorker));
  try {
    await Promise.all(workers.map((worker) => new Promise<void>((resolve, reject) => {
      let current = 0;
      const more = () => {
        if (next >= jobs.length) return resolve();
        current = next++;
        worker.postMessage(jobs[current]);
      };
      worker.onmessage = (e: MessageEvent<Batch>) => {
        results[current] = e.data;
        onDone();
        more();
      };
      worker.onerror = () => reject(new Error("The simulation stopped unexpectedly. Reload the page and try again."));
      more();
    })));
  } finally {
    workers.forEach((w) => w.terminate());
  }
  return results;
}

const ordinary = new Map<string, Batch>(); // runs without any change, by demand and seed

function read(): Result[] {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? "[]");
  } catch {
    return [];
  }
}

function write(all: Result[]) {
  try {
    localStorage.setItem(STORE, JSON.stringify(all.slice(0, KEEP)));
  } catch {
    // Private windows may refuse storage; the result is still shown, just not kept.
  }
}

let recent: Result | undefined;

export const backend: Backend = {
  city: loadCity,
  live: (controls, onFrame, onStatus) => new BrowserView(controls, onFrame, onStatus),
  list: async () => read(),
  get: async (id) => {
    const found = recent?.id === id ? recent : read().find((r) => r.id === id);
    if (!found) throw new Error("This test is no longer stored in your browser.");
    return found;
  },
  run: async ({ name, closed, demand, signals }, onProgress) => {
    const missing = SEEDS.filter((s) => !ordinary.has(`${demand}/${s}`));
    const jobs: Job[] = [
      ...missing.map((seed) => ({ kind: "batch" as const, seed, demand, adaptive: false, closed: [] })),
      ...SEEDS.map((seed) => ({ kind: "batch" as const, seed, demand, adaptive: signals === "adaptive", closed })),
    ];
    let done = 0;
    const results = await runAll(jobs, () => onProgress(++done / jobs.length));
    missing.forEach((s, i) => ordinary.set(`${demand}/${s}`, results[i]));
    const changed = results.slice(missing.length);
    const { edges } = await loadCity();
    const saved = read();
    recent = {
      id: Date.now(), name, closed, demand, signals, created: new Date().toISOString(),
      ...compare(SEEDS.map((s, i) => [ordinary.get(`${demand}/${s}`)!, changed[i]]), edges),
    };
    write([recent, ...saved]);
    return recent;
  },
  remove: async (id) => write(read().filter((r) => r.id !== id)),
};
