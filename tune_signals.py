"""Find good fixed signal timings, so the adaptive signals are compared with a fair opponent.

For each cycle length, green time is shared in proportion to the traffic each phase carried,
and the cycle with the shortest average trip wins. Tuning uses its own seeds (101 to 103), never the
ones used for results.  Writes data/signal_plan.txt.
"""
import statistics
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from server import engine

SEEDS, DEMAND, CLEARANCE = (101, 102, 103), 20000, 4


def make_plan(served, cycle):
    lines = []
    for a, b in served:
        green = cycle - 2 * CLEARANCE
        first = min(max(green * a / max(a + b, 1), 8), green - 8)
        lines.append(f"{first:.1f} {green - first:.1f} 0")
    return "\n".join(lines) + "\n"


def main():
    engine.build()
    with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(engine.WORKERS) as pool:
        first = list(pool.map(lambda s: engine.simulate(seed=s, demand=DEMAND, plan=None), SEEDS))
        served = [(sum(r["served"][i][0] for r in first), sum(r["served"][i][1] for r in first))
                  for i in range(len(first[0]["served"]))]
        plans = {}
        for cycle in (30, 40, 50, 60, 75, 90, 120, 150):
            plans[cycle] = Path(folder) / f"{cycle}.txt"
            plans[cycle].write_text(make_plan(served, cycle))
        jobs = {c: [pool.submit(engine.simulate, seed=s, demand=DEMAND, plan=p) for s in SEEDS]
                for c, p in plans.items()}
        score = {c: statistics.fmean(statistics.fmean(j.result()["times"]) for j in js) for c, js in jobs.items()}
        untuned = statistics.fmean(statistics.fmean(r["times"]) for r in first)
        print(f"untuned 68 s cycle, equal greens: {untuned:.1f} s per trip")
        for cycle, seconds in score.items():
            print(f"{cycle:4} s cycle: {seconds:.1f} s per trip")
        best = min(score, key=score.get)
        engine.PLAN.write_text(plans[best].read_text(), newline="\n")
        print(f"kept the {best} s cycle")


if __name__ == "__main__":
    main()
