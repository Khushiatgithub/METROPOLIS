import type { Frame, Signals } from "./types";

export interface Controls { closed: Set<number>; signals: Signals; demand: number; speed: number }
export type Status = "connecting" | "live" | "lost" | "full";

/** One simulation running on the server. Reconnects by itself and restores the controls. */
export class Live {
  private socket?: WebSocket;
  private retry = 0;
  private stopped = false;

  constructor(private controls: Controls, private onFrame: (f: Frame) => void, private onStatus: (s: Status) => void) {
    this.connect();
  }

  private connect() {
    this.onStatus("connecting");
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = (this.socket = new WebSocket(`${scheme}://${location.host}/api/live?demand=${this.controls.demand}`));
    socket.onopen = () => {
      const { closed, signals, speed, demand } = this.controls;
      if (closed.size) this.send("close", [...closed]);
      this.send("signals", signals);
      this.send("speed", speed);
      this.send("demand", demand);
    };
    socket.onmessage = (e) => {
      this.onStatus("live");
      this.onFrame(JSON.parse(e.data));
    };
    socket.onclose = (e) => {
      if (this.stopped) return;
      this.onStatus(e.code === 1013 ? "full" : "lost");
      this.retry = window.setTimeout(() => this.connect(), 2000);
    };
  }

  private send(what: string, value: unknown) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ do: what, value }));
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

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.socket?.close();
  }
}

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  let reply: Response;
  try {
    reply = await fetch(`/api/${path}`, options);
  } catch {
    throw new Error("Cannot reach the METROPOLIS server. Check that it is still running.");
  }
  if (!reply.ok) {
    const detail = await reply.json().then((b) => b.detail, () => null);
    throw new Error(typeof detail === "string" ? detail : `The server returned an error (${reply.status}).`);
  }
  return reply.status === 204 ? (undefined as T) : reply.json();
}
