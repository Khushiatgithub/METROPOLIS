export type Point = [number, number];

export interface Road {
  p: Point[]; name: string; kind: string; lanes: number; len: number;
  rev: number; // the same road in the other direction, or -1
  sig: number; ph: number; // signal that controls the end of this road, or -1, and its phase
}

export interface City {
  name: string; half: Point; osm: string; edges: Road[]; parks: Point[][];
  buildings: { p: Point[]; h: number; holes: Point[][]; name: string }[];
}

export interface Frame {
  cars: number[]; // id, road, lane, decimetres along the road; repeated
  pace: number[]; // per road, how freely it flows: 100 is best
  lights: number[]; // per signal, the green phase, or 2 while changing
  t: number; n: number; stopped: number; kmh: number; done: number; lost: number;
}

export type Signals = "fixed" | "adaptive";

export interface Summary {
  id: number; name: string; closed: number[]; demand: number; signals: Signals; created: string;
  runs: number; trips: number; cut_off: number; before: number; after: number;
  low: number; high: number; slower: number;
}

export interface Result extends Summary {
  streets: { street: string; before: number; after: number; change: number }[];
  flow: Point[]; // per road, vehicles before and after
}
