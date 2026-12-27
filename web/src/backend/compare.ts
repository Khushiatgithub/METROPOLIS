// The comparison made by server/engine.py and server/store.py, for the online demo.
import type { Result } from "../types";

export interface Batch { trips: number; unreachable: number; times: number[]; flow: number[] }
type Outcome = Omit<Result, "id" | "name" | "closed" | "demand" | "signals" | "created">;

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

export function compare(pairs: [Batch, Batch][], roads: { name: string; len: number }[]): Outcome {
  const runs = pairs.map(([b, a]) => {
    // Only trips possible in both cities can be compared; the rest are reported separately.
    const both = b.times.flatMap((t, i) => (t >= 0 && a.times[i] >= 0 ? [[t, a.times[i]]] : []));
    if (!both.length) throw new Error("No trip is possible with these roads closed.");
    return {
      trips: a.trips, cut: a.unreachable - b.unreachable, before: mean(both.map((p) => p[0])),
      after: mean(both.map((p) => p[1])), slower: both.filter(([x, y]) => y > x + 30).length / both.length,
    };
  });
  const changes = runs.map((r) => r.after - r.before);
  const flow = roads.map((_, e): [number, number] => [mean(pairs.map((p) => p[0].flow[e])), mean(pairs.map((p) => p[1].flow[e]))]);
  return {
    runs: runs.length, trips: runs.reduce((n, r) => n + r.trips, 0), cut_off: runs.reduce((n, r) => n + r.cut, 0),
    before: mean(runs.map((r) => r.before)), after: mean(runs.map((r) => r.after)),
    low: Math.min(...changes), high: Math.max(...changes), slower: mean(runs.map((r) => r.slower)),
    streets: streets(flow, roads), flow: flow.map(([b, a]) => [Math.round(b * 10) / 10, Math.round(a * 10) / 10]),
  };
}

/** Change in distance driven on each street: the five largest rises and three largest falls. */
function streets(flow: [number, number][], roads: { name: string; len: number }[]) {
  const totals = new Map<string, { street: string; before: number; after: number; change: number }>();
  roads.forEach((road, e) => {
    if (!road.name) return;
    const s = totals.get(road.name) ?? { street: road.name, before: 0, after: 0, change: 0 };
    s.before += (flow[e][0] * road.len) / 1000;
    s.after += (flow[e][1] * road.len) / 1000;
    s.change = s.after - s.before;
    totals.set(road.name, s);
  });
  const ranked = [...totals.values()].sort((a, b) => b.change - a.change);
  return [...ranked.slice(0, 5).filter((s) => s.change > 1), ...ranked.slice(-3).filter((s) => s.change < -1)];
}
