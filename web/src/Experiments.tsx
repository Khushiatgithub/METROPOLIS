import { useState } from "react";
import { backend } from "#backend";
import type { Controls } from "./backend/types";
import type { Result, Summary } from "./types";

interface Props {
  controls: Controls; names: string[]; saved: Summary[]; setSaved: (s: Summary[]) => void;
  result: Result | null; show: (r: Result | null) => void;
}

export function Experiments({ controls, names, saved, setSaved, result, show }: Props) {
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const nothing = controls.closed.size === 0 && controls.signals === "fixed";

  const attempt = async (work: () => Promise<void>) => {
    setError("");
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const run = () => attempt(async () => {
    setRunning(true);
    setProgress(0);
    try {
      const r = await backend.run({
        name: title(names, controls), closed: [...controls.closed], demand: controls.demand, signals: controls.signals,
      }, setProgress);
      show(r);
      setSaved([r, ...saved]);
    } finally {
      setRunning(false);
    }
  });
  const open = (id: number) => attempt(async () => show(await backend.get(id)));
  const remove = (id: number) => attempt(async () => {
    await backend.remove(id);
    setSaved(saved.filter((s) => s.id !== id));
    if (result?.id === id) show(null);
  });

  return (
    <>
      <section className="test">
        <button className="primary" onClick={run} disabled={running || nothing}>{running ? `Simulating both cities…${progress ? ` ${Math.round(progress * 100)}%` : ""}` : "Test this change"}</button>
        <p className="hint" aria-live="polite">
          {error ? <strong role="alert">{error}</strong> : nothing
            ? "Close a road or switch on adaptive signals, then test it."
            : "Sends the same trips through the city with and without your change, six times."}
        </p>
      </section>
      {result && <Outcome r={result} />}
      {saved.length > 0 && (
        <section>
          <h2>Past tests</h2>
          <ul className="past">
            {saved.map((s) => (
              <li key={s.id} aria-current={s.id === result?.id || undefined}>
                <button className="link" onClick={() => open(s.id)}>{s.name}</button>
                <span>{verdict(s) === "unclear" ? "no clear effect" : signed(s.after - s.before)}</span>
                <button className="link" onClick={() => remove(s.id)} aria-label={`Delete ${s.name}`}>Delete</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function Outcome({ r }: { r: Result }) {
  const change = r.after - r.before, kind = verdict(r);
  const most = Math.max(1, ...r.streets.map((s) => Math.abs(s.change)));
  return (
    <section className="outcome" aria-live="polite">
      <h2>{kind === "unclear" ? "No clear effect on trip times"
        : `Trips take ${Math.abs(Math.round(change))} seconds ${kind === "slower" ? "longer" : "less"}`}</h2>
      <p>
        The average trip went from {clock(r.before)} to {clock(r.after)}. Across {r.runs} simulated periods the change
        ranged from {signed(r.low)} to {signed(r.high)}.
        {r.slower >= 0.005 && ` ${Math.round(r.slower * 100)}% of trips lost more than 30 seconds.`}
        {r.cut_off > 0 && ` ${((100 * r.cut_off) / r.trips).toFixed(1)}% of trips had no route left and are not in the average.`}
      </p>
      {r.streets.length > 0 && (
        <table>
          <caption>Where the traffic went</caption>
          <thead><tr><th scope="col">Street</th><th scope="col" className="number">Change in km driven</th></tr></thead>
          <tbody>
            {r.streets.map((s) => (
              <tr key={s.street} title={`${Math.round(s.before)} km before, ${Math.round(s.after)} km after`}>
                <th scope="row">{s.street}</th>
                <td>
                  <div className={s.change > 0 ? "bar more" : "bar less"}><i style={{ width: `${(Math.abs(s.change) / most) * 50}%` }} /></div>
                  <span>{s.change > 0 ? "+" : "−"}{Math.abs(Math.round(s.change)).toLocaleString()}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function title(names: string[], c: Controls) {
  const parts = names.length ? [`Close ${names.slice(0, 2).join(" and ")}${names.length > 2 ? ` and ${names.length - 2} more` : ""}`] : [];
  if (c.signals === "adaptive") parts.push(parts.length ? "adaptive signals" : "Adaptive signals");
  return parts.join(", ").slice(0, 80);
}

/** Only call it a change when every simulated period agrees on the direction. */
function verdict(s: Summary) {
  return s.low > 0 ? "slower" : s.high < 0 ? "faster" : "unclear";
}

function signed(seconds: number) {
  return `${seconds > 0 ? "+" : "−"}${Math.abs(seconds).toFixed(Math.abs(seconds) < 10 ? 1 : 0)} s`;
}

function clock(seconds: number) {
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)} min ${s % 60} s`;
}
