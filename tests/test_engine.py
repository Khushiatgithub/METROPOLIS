import json
import os
import subprocess

import pytest

from server import engine


@pytest.fixture(scope="module")
def check():
    binary = engine.ROOT / "engine" / ("check.exe" if os.name == "nt" else "check")
    engine.compile_cpp(engine.ROOT / "engine" / "check.cpp", binary)
    return json.loads(subprocess.run([str(binary), str(engine.NETWORK)], capture_output=True, check=True).stdout)


def test_queue_discharges_at_a_realistic_rate(check):
    assert 1600 < check["saturation"] < 2000  # cars per hour per lane; real roads reach about 1,900


def test_a_car_alone_drives_at_the_limit(check):
    assert check["alone"] == pytest.approx(1200 / 13.9, rel=0.03)


@pytest.mark.parametrize("fault", ["overlaps", "ran_red", "lost", "too_fast", "on_closed"])
def test_rush_hour_never_breaks_the_rules(check, fault):
    assert check["done"] > 1000
    assert check[fault] == 0


def test_same_seed_gives_the_same_city():
    a, b = (engine.simulate(seed=3, demand=6000, seconds=300) for _ in range(2))
    assert a["times"] == b["times"] and a["flow"] == b["flow"]
    assert engine.simulate(seed=4, demand=6000, seconds=300)["times"] != a["times"]


def test_closing_a_road_moves_its_traffic_elsewhere():
    before = engine.simulate(demand=6000, seconds=600)
    busiest = max(range(len(before["flow"])), key=before["flow"].__getitem__)
    after = engine.simulate(demand=6000, seconds=600, closed=[busiest])
    assert after["flow"][busiest] == 0
    assert after["trips"] == before["trips"]  # the same people still want to travel
    assert after["done"] + after["unreachable"] == after["trips"]


def test_bad_input_is_reported():
    with pytest.raises(RuntimeError, match="demand"):
        engine.simulate(demand=-1)
