"""Compile the C++ engine and run it."""
import json
import os
import shutil
import statistics
import subprocess
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NETWORK = ROOT / "data" / "network.txt"
PLAN = ROOT / "data" / "signal_plan.txt"
BINARY = ROOT / "engine" / ("engine.exe" if os.name == "nt" else "engine")
SEEDS = tuple(range(1, 7))
WORKERS = max(1, min(6, (os.cpu_count() or 2) // 2))


def compile_cpp(source, binary):
    newest = max(p.stat().st_mtime for p in (ROOT / "engine").glob("*.?pp"))
    if binary.exists() and binary.stat().st_mtime >= newest:
        return
    compiler = shutil.which("g++") or shutil.which("clang++")
    if not compiler:
        raise RuntimeError("METROPOLIS needs a C++17 compiler: install g++ or clang++")
    static = ["-static"] if os.name == "nt" else []
    subprocess.run([compiler, "-O2", "-std=c++17", "-Wall", "-Wextra", *static, "-pthread",
                    str(source), "-o", str(binary)], check=True)


def build():
    compile_cpp(ROOT / "engine" / "main.cpp", BINARY)


def arguments(mode, seed=1, demand=20000, signals="fixed", closed=(), plan=PLAN, seconds=None):
    command = [str(BINARY), str(NETWORK), mode, "--seed", str(seed), "--demand", str(demand),
               "--signals", signals]
    if closed:
        command += ["--closed", ",".join(map(str, closed))]
    if plan and Path(plan).exists():
        command += ["--plan", str(plan)]
    if seconds:
        command += ["--seconds", str(seconds)]
    return command


def simulate(**options):
    result = subprocess.run(arguments("batch", **options), capture_output=True, text=True, timeout=300)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "the engine stopped unexpectedly")
    return json.loads(result.stdout)


@lru_cache(maxsize=24)
def ordinary_day(seed, demand):
    return simulate(seed=seed, demand=demand)


def compare(closed, demand, signals, seeds=SEEDS):
    """Run the same trips through the ordinary city and the changed one."""
    with ThreadPoolExecutor(WORKERS) as pool:
        before = [pool.submit(ordinary_day, s, demand) for s in seeds]
        after = [pool.submit(simulate, seed=s, demand=demand, closed=tuple(closed), signals=signals) for s in seeds]
        pairs = [(b.result(), a.result()) for b, a in zip(before, after)]
    runs = []
    for seed, (b, a) in zip(seeds, pairs):
        # Only trips possible in both cities can be compared; the rest are reported separately.
        both = [(x, y) for x, y in zip(b["times"], a["times"]) if x >= 0 and y >= 0]
        if not both:
            raise ValueError("no trip is possible with these roads closed")
        runs.append({"seed": seed, "trips": a["trips"], "cut_off": a["unreachable"] - b["unreachable"],
                     "before": statistics.fmean(x for x, _ in both), "after": statistics.fmean(y for _, y in both),
                     "slower": sum(y > x + 30 for x, y in both) / len(both)})
    flows = [(statistics.fmean(b["flow"][e] for b, _ in pairs), statistics.fmean(a["flow"][e] for _, a in pairs))
             for e in range(len(pairs[0][0]["flow"]))]
    return runs, flows
