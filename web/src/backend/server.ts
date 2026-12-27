import type { Frame } from "../types";
import { LiveView, type Backend, type Controls, type Status } from "./types";

/** One simulation running on the server. Reconnects by itself and restores the controls. */
class ServerView extends LiveView {
  private socket?: WebSocket;
  private retry = 0;
  private stopped = false;

  constructor(controls: Controls, private onFrame: (f: Frame) => void, private onStatus: (s: Status) => void) {
    super(controls);
    this.connect();
  }

  private connect() {
    this.onStatus("connecting");
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = (this.socket = new WebSocket(`${scheme}://${location.host}/api/live?demand=${this.controls.demand}`));
    socket.onopen = () => this.sendAll();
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

  protected send(what: string, value: string | number | number[]) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ do: what, value }));
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.socket?.close();
  }
}

async function api<T>(path: string, options?: RequestInit): Promise<T> {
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

export const backend: Backend = {
  city: () => api("city"),
  live: (controls, onFrame, onStatus) => new ServerView(controls, onFrame, onStatus),
  list: () => api("experiments"),
  get: (id) => api(`experiments/${id}`),
  run: (request) => api("experiments", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request),
  }),
  remove: (id) => api(`experiments/${id}`, { method: "DELETE" }),
};
