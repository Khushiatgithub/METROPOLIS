import type { City, Frame, Result, Signals, Summary } from "../types";

export interface Controls { closed: Set<number>; signals: Signals; demand: number; speed: number }
export type Status = "connecting" | "live" | "lost" | "full";
export interface Request { name: string; closed: number[]; demand: number; signals: Signals }

/** Where the simulation runs: on the METROPOLIS server, or inside this browser (the online demo). */
export interface Backend {
  city(): Promise<City>;
  live(controls: Controls, onFrame: (f: Frame) => void, onStatus: (s: Status) => void): LiveView;
  list(): Promise<Summary[]>;
  get(id: number): Promise<Result>;
  run(request: Request, onProgress: (share: number) => void): Promise<Result>;
  remove(id: number): Promise<void>;
}

/** A running city. Turns changed controls into commands for the engine. */
export abstract class LiveView {
  constructor(protected controls: Controls) {}

  protected abstract send(what: string, value: string | number | number[]): void;
  abstract stop(): void;

  protected sendAll() {
    const { closed, signals, speed, demand } = this.controls;
    if (closed.size) this.send("close", [...closed]);
    this.send("signals", signals);
    this.send("speed", speed);
    this.send("demand", demand);
  }

  update(next: Controls) {
    const old = this.controls;
    this.controls = next;
    const shut = [...next.closed].filter((e) => !old.closed.has(e));
    const opened = [...old.closed].filter((e) => !next.closed.has(e));
    if (shut.length) this.send("close", shut);
    if (opened.length) this.send("open", opened);
    if (next.signals !== old.signals) this.send("signals", next.signals);
    if (next.speed !== old.speed) this.send("speed", next.speed);
    if (next.demand !== old.demand) this.send("demand", next.demand);
  }
}
