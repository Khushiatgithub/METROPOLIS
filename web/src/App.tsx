import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Experiments } from "./Experiments";
import { backend } from "#backend";
import type { Controls, LiveView, Status } from "./backend/types";
import { COLOURS, Scene } from "./scene";
import type { City, Frame, Result, Signals, Summary } from "./types";

const DEMANDS = [[6000, "Quiet"], [12000, "Busy"], [20000, "Rush hour"]] as const;
const SPEEDS = [[0, "Pause"], [1, "1×"], [4, "4×"], [12, "12×"]] as const;

export function App() {
  const [city, setCity] = useState<City | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    // Street names are drawn into the model, so their font has to be ready first.
    const font = document.fonts.load("600 34px Overpass").catch(() => {});
    Promise.all([backend.city(), font]).then(([c]) => setCity(c), (e: Error) => setError(e.message));
  }, []);
  if (error) return <p className="loading" role="alert">{error}</p>;
  if (!city) return <p className="loading">Building the city…</p>;
  return <Metropolis city={city} />;
}

function Metropolis({ city }: { city: City }) {
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<Scene | null>(null);
  const live = useRef<LiveView | null>(null);
  const [controls, setControls] = useState<Controls>({ closed: new Set(), signals: "fixed", demand: 12000, speed: 4 });
  const [status, setStatus] = useState<Status>("connecting");
  const [stats, setStats] = useState<Frame | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [hover, setHover] = useState<{ road: number; x: number; y: number } | null>(null);
  const [saved, setSaved] = useState<Summary[]>([]);
  const [result, setResult] = useState<Result | null>(null);
  const [view, setView] = useState<"live" | "effect">("live");
  const { closed } = controls;

  useEffect(() => {
    const drawing = new Scene(host.current!, city);
    scene.current = drawing;
    drawing.onPick = setPicked;
    drawing.onHover = (road, x, y) => setHover(road === null ? null : { road, x, y });
    let shown = 0;
    const connection = backend.live(controls, (frame) => {
      drawing.receive(frame);
      if (performance.now() - shown > 500) {
        shown = performance.now();
        setStats(frame);
      }
    }, setStatus);
    live.current = connection;
    backend.list().then(setSaved, () => {});
    return () => {
      connection.stop();
      drawing.dispose();
    };
    // The scene and the connection last as long as the page; later changes go through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [city]);

  useEffect(() => live.current?.update(controls), [controls]);
  useEffect(() => scene.current?.setClosed(closed), [closed]);
  useEffect(() => scene.current?.showEffect(view === "effect" && result ? result.flow : null), [view, result]);

  const block = useMemo(() => (picked === null ? [] : bothWays(city, [picked])), [city, picked]);
  const street = useMemo(() => {
    const name = picked === null ? "" : city.edges[picked].name;
    return name ? bothWays(city, city.edges.flatMap((e, i) => (e.name === name ? [i] : []))) : [];
  }, [city, picked]);
  useEffect(() => scene.current?.select(block), [block]);

  useEffect(() => {
    const escape = (e: KeyboardEvent) => e.key === "Escape" && setPicked(null);
    addEventListener("keydown", escape);
    return () => removeEventListener("keydown", escape);
  }, []);

  const change = (part: Partial<Controls>) => setControls((c) => ({ ...c, ...part }));
  const setRoads = (roads: number[], shut: boolean) => {
    const next = new Set(closed);
    roads.forEach((r) => (shut ? next.add(r) : next.delete(r)));
    change({ closed: next });
    setPicked(null);
  };
  const show = useCallback((r: Result | null) => {
    setResult(r);
    setView(r ? "effect" : "live");
    if (r) setControls((c) => ({ ...c, closed: new Set(r.closed), signals: r.signals, demand: r.demand }));
  }, []);

  const names = useMemo(() => closedNames(city, closed), [city, closed]);
  const road = picked === null ? null : city.edges[picked];

  return (
    <main>
      <div className="city" ref={host} />

      {hover && picked !== hover.road && (
        <div className="tip" style={{ left: hover.x + 14, top: hover.y + 14 }}>{city.edges[hover.road].name || "Unnamed road"}
          {view === "effect" && result && <span>{flowText(result.flow[hover.road])}</span>}
        </div>
      )}

      {road && (
        <section className="sign" aria-label="Selected road">
          <h2>{road.name || "Unnamed road"}</h2>
          <div>
            <button onClick={() => setRoads(block, !closed.has(picked!))}>{closed.has(picked!) ? "Reopen this block" : "Close this block"}</button>
            {street.length > block.length && (street.every((r) => closed.has(r))
              ? <button onClick={() => setRoads(street, false)}>Reopen the whole street</button>
              : <button onClick={() => setRoads(street, true)}>Close the whole street</button>)}
            <button className="quiet" onClick={() => setPicked(null)}>Cancel</button>
          </div>
        </section>
      )}

      <aside>
        <header>
          <h1>METROPOLIS</h1>
          <p>{city.name}, simulated car by car. Click a road to close it.</p>
        </header>

        <Now status={status} stats={stats} speed={controls.speed} onSpeed={(speed) => change({ speed })} />

        <fieldset>
          <legend>Traffic</legend>
          <Choice name="demand" options={DEMANDS} value={controls.demand} onChange={(demand) => change({ demand })} />
        </fieldset>
        <fieldset>
          <legend>Traffic signals</legend>
          <Choice name="signals" options={[["fixed", "Fixed timers"], ["adaptive", "Adaptive"]] as const}
            value={controls.signals} onChange={(signals: Signals) => change({ signals })} />
        </fieldset>
        <fieldset>
          <legend>Closed roads</legend>
          {names.length === 0 ? <p className="hint">None. Click a road in the model to close it.</p> : (
            <>
              <ul className="closed">
                {names.map(([name, roads]) => (
                  <li key={name}>{name}<button className="link" onClick={() => setRoads(roads, false)} aria-label={`Reopen ${name}`}>Reopen</button></li>
                ))}
              </ul>
            </>
          )}
        </fieldset>

        <Experiments controls={controls} names={names.map(([n]) => n)} saved={saved} setSaved={setSaved} result={result} show={show} />
      </aside>

      <Legend view={view} canCompare={!!result} setView={setView} />
      <footer>Map data © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>. <a href="https://github.com/Khushiatgithub/METROPOLIS">Source code</a></footer>
    </main>
  );
}

function Now({ status, stats, speed, onSpeed }: { status: Status; stats: Frame | null; speed: number; onSpeed: (s: number) => void }) {
  const problem = { lost: import.meta.env.MODE === "demo" ? "The simulation stopped. Reload the page to start it again."
    : "Lost the connection to the server. Trying again…", full: "Too many live views are open. Close another tab." };
  return (
    <section className="now" aria-label="Current traffic">
      {status === "lost" || status === "full" ? <p role="alert">{problem[status]}</p> : !stats ? <p>Filling the streets…</p> : (
        <dl>
          <div><dt>Cars on the road</dt><dd>{stats.n.toLocaleString()}</dd></div>
          <div><dt>Average speed</dt><dd>{Math.round(stats.kmh)} km/h</dd></div>
          <div><dt>Standing still</dt><dd>{stats.n ? Math.round((100 * stats.stopped) / stats.n) : 0}%</dd></div>
        </dl>
      )}
      <Choice name="speed" label="Playback speed" options={SPEEDS} value={speed} onChange={onSpeed} />
    </section>
  );
}

function Choice<T extends string | number>({ name, label, options, value, onChange }: {
  name: string; label?: string; options: readonly (readonly [T, string])[]; value: T; onChange: (v: T) => void;
}) {
  return (
    <div className="choice" role="radiogroup" aria-label={label ?? name}>
      {options.map(([v, text]) => (
        <label key={v}>
          <input type="radio" name={name} checked={v === value} onChange={() => onChange(v)} />
          <span>{text}</span>
        </label>
      ))}
    </div>
  );
}

function Legend({ view, canCompare, setView }: { view: "live" | "effect"; canCompare: boolean; setView: (v: "live" | "effect") => void }) {
  const live = view === "live";
  return (
    <div className="legend">
      {canCompare && <Choice name="view" label="Map colours" options={[["live", "Live speed"], ["effect", "Effect of the change"]] as const} value={view} onChange={setView} />}
      <div className="ramp" style={{ background: `linear-gradient(90deg, ${COLOURS[live ? "pace" : "effect"].join(", ")})` }} />
      <div className="ends"><span>{live ? "Flowing freely" : "Less traffic"}</span><span>{live ? "Jammed" : "More traffic"}</span></div>
    </div>
  );
}

function bothWays(city: City, roads: number[]) {
  return [...new Set(roads.flatMap((r) => (city.edges[r].rev >= 0 ? [r, city.edges[r].rev] : [r])))];
}

function closedNames(city: City, closed: Set<number>) {
  const names = new Map<string, number[]>();
  for (const e of closed) {
    const name = city.edges[e].name || "Unnamed road";
    names.set(name, [...(names.get(name) ?? []), e]);
  }
  return [...names];
}

function flowText([before, after]: [number, number]) {
  const change = Math.round(after - before);
  return `${Math.round(before)} cars before, ${Math.round(after)} after (${change > 0 ? "+" : ""}${change})`;
}
