"""Measure adaptive signals against fixed timers, on seeds that were never used for tuning.

    python benchmark.py [first_seed] [seeds]     default 1 10; writes results/benchmark.json
"""
import json
import statistics
import sys
from concurrent.futures import ThreadPoolExecutor

from server import engine

DEMANDS = (6000, 12000, 20000, 25000)
POLICIES = {"untuned timers": {"plan": None}, "tuned timers": {}, "adaptive": {"signals": "adaptive"}}


def main():
    first, count = (int(a) for a in (sys.argv[1:] + ["1", "10"][len(sys.argv) - 1:]))
    engine.build()
    seeds = range(first, first + count)
    with ThreadPoolExecutor(engine.WORKERS) as pool:
        jobs = {(d, p, s): pool.submit(engine.simulate, seed=s, demand=d, **options)
                for d in DEMANDS for p, options in POLICIES.items() for s in seeds}
        done = {k: j.result() for k, j in jobs.items()}
    trip = {k: statistics.fmean(t for t in r["times"] if t >= 0) for k, r in done.items()}
    rows = []
    print("trips/h   untuned     tuned  adaptive   change vs tuned (range over seeds)")
    for d in DEMANDS:
        average = {p: statistics.fmean(trip[d, p, s] for s in seeds) for p in POLICIES}
        change = [100 * (trip[d, "adaptive", s] / trip[d, "tuned timers", s] - 1) for s in seeds]
        rows.append({"demand": d, "seconds_per_trip": average, "change_percent": statistics.fmean(change),
                     "low": min(change), "high": max(change),
                     "unfinished": sum(r["trips"] - r["done"] - r["unreachable"] for k, r in done.items() if k[0] == d),
                     "peak_cars": max(r["peak"] for k, r in done.items() if k[0] == d)})
        print(f"{d:7} {average['untuned timers']:9.1f} {average['tuned timers']:9.1f} {average['adaptive']:9.1f}"
              f"   {statistics.fmean(change):+.1f}% ({min(change):+.1f} to {max(change):+.1f})")
    alone = engine.simulate(seed=first, demand=20000)  # nothing else running
    speed = alone["simulated"] / alone["wall"]
    print(f"speed at rush hour: {speed:,.0f} times real time, {alone['peak']:,} cars at the peak")
    out = engine.ROOT / "results" / "benchmark.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps({"seeds": list(seeds), "rows": rows, "times_real_time": speed}, indent=1) + "\n")


if __name__ == "__main__":
    main()
