"""The online demo runs in the browser. It must agree with the server version."""
import json
import platform
import re
import shutil
import statistics
import subprocess

import pytest

from server import engine
from server.app import EDGES
from server.store import Store

TESTS = engine.ROOT / "tests"
NODE = shutil.which("node")


def node(script, *arguments, text=None):
    done = subprocess.run([NODE, str(TESTS / script), *map(str, arguments)], input=text, capture_output=True,
                          text=True, encoding="utf8", timeout=120)
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout)


def node_runs_typescript():
    if not NODE:
        return False
    major, minor = map(int, re.match(r"v(\d+)\.(\d+)", subprocess.check_output([NODE, "-v"], text=True)).groups())
    return (major, minor) >= (22, 18)


@pytest.mark.skipif(not node_runs_typescript(), reason="needs Node 22.18 or later")
def test_demo_and_server_compare_runs_alike(tmp_path):
    road = 700
    pairs = [(engine.simulate(seed=s, demand=3000, seconds=600),
              engine.simulate(seed=s, demand=3000, seconds=600, signals="adaptive", closed=[road])) for s in (1, 2)]
    found = node("compare_check.mjs", text=json.dumps({"pairs": pairs, "roads": EDGES}))

    # The server's own path, fed with the same runs.
    before = {s: p[0] for s, p in zip((1, 2), pairs)}
    after = {s: p[1] for s, p in zip((1, 2), pairs)}
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(engine, "ordinary_day", lambda seed, demand: before[seed])
        patch.setattr(engine, "simulate", lambda seed, **_: after[seed])
        runs, flows = engine.compare([road], 3000, "adaptive", seeds=(1, 2))
    expected = Store(tmp_path / "x.db", EDGES).save("x", [road], 3000, "adaptive", runs, flows)

    for key in ("runs", "trips", "cut_off", "before", "after", "low", "high", "slower"):
        assert found[key] == pytest.approx(expected[key]), key
    assert [s["street"] for s in found["streets"]] == [s["street"] for s in expected["streets"]]
    assert [s["change"] for s in found["streets"]] == pytest.approx([s["change"] for s in expected["streets"]])
    assert all(a == pytest.approx(b, abs=0.11) for a, b in zip(found["flow"], expected["flow"]))


@pytest.mark.skipif(not NODE or not (engine.ROOT / "web/src/wasm/engine.wasm").exists(), reason="run build_wasm.py first")
@pytest.mark.parametrize("seed, demand, adaptive, closed", [(1, 20000, 1, [700]), (5, 12000, 0, []), (9, 6000, 1, [12, 300])])
def test_browser_engine_agrees_with_the_native_engine(seed, demand, adaptive, closed):
    browser = node("wasm_batch.mjs", seed, demand, 900, adaptive, ",".join(map(str, closed)))
    native = engine.simulate(seed=seed, demand=demand, seconds=900, signals="adaptive" if adaptive else "fixed", closed=closed)
    assert browser["done"] + browser["unreachable"] == browser["trips"]
    if platform.machine().lower() in ("amd64", "x86_64"):
        for key in ("times", "flow", "served"):  # every trip, road and signal
            assert browser[key] == native[key]
    else:  # other processors may round differently, and small differences grow
        assert statistics.fmean(browser["times"]) == pytest.approx(statistics.fmean(native["times"]), rel=0.1)
