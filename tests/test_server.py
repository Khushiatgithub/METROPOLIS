import json

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from server import app as module
from server import engine
from server.store import Store


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("METROPOLIS_DB", str(tmp_path / "test.db"))
    monkeypatch.setattr(engine, "SEEDS", (1, 2))
    monkeypatch.setattr(engine.compare, "__defaults__", ((1, 2),))
    with TestClient(module.app) as c:
        yield c


def busiest():
    flow = engine.ordinary_day(1, 2000)["flow"]
    return max(range(len(flow)), key=flow.__getitem__)


def test_experiment_is_run_saved_and_deleted(client):
    road = busiest()
    made = client.post("/api/experiments", json={"name": "Shut", "closed": [road, road], "demand": 2000})
    assert made.status_code == 201
    r = made.json()
    assert r["closed"] == [road] and r["runs"] == 2
    assert r["flow"][road][0] > 0 and r["flow"][road][1] == 0
    assert r["low"] <= r["after"] - r["before"] <= r["high"]
    assert client.get("/api/experiments").json()[0]["name"] == "Shut"
    assert client.get(f"/api/experiments/{r['id']}").json() == r
    assert client.delete(f"/api/experiments/{r['id']}").status_code == 204
    assert client.get("/api/experiments").json() == []


@pytest.mark.parametrize("body", [
    {"name": "Nothing changed"},
    {"name": "No such road", "closed": [10 ** 6]},
    {"name": "", "signals": "adaptive"},
    {"name": "Too much", "signals": "adaptive", "demand": 10 ** 9},
])
def test_bad_experiments_are_refused(client, body):
    assert client.post("/api/experiments", json=body).status_code == 422


def test_other_websites_are_refused(client):
    evil = {"origin": "https://evil.example"}
    body = {"name": "x", "signals": "adaptive"}
    assert client.post("/api/experiments", json=body, headers=evil).status_code == 403
    assert client.get("/api/city", headers={"host": "evil.example"}).status_code == 400
    with pytest.raises(WebSocketDisconnect), client.websocket_connect("/api/live", headers=evil) as socket:
        socket.receive_text()


def test_live_view_obeys_commands(client):
    road = busiest()
    with client.websocket_connect("/api/live?demand=6000") as socket:
        first = json.loads(socket.receive_text())
        assert first["n"] > 0 and len(first["cars"]) == 4 * first["n"]
        socket.send_text("not json")  # ignored
        socket.send_text(json.dumps({"do": "close", "value": [road]}))
        socket.send_text(json.dumps({"do": "speed", "value": 20}))
        for _ in range(60):
            frame = json.loads(socket.receive_text())
        assert frame["t"] > first["t"] + 30
        assert road not in frame["cars"][1::4]  # everyone already on it has left


def test_engine_commands_cannot_be_injected():
    assert module.engine_line('{"do": "signals", "value": "adaptive\\nclose 1"}') is None
    assert module.engine_line('{"do": "close", "value": [-1]}') is None
    assert module.engine_line('{"do": "close", "value": [3, 4]}') == "close 3,4\n"


def test_street_changes_are_ranked_in_sql(tmp_path):
    edges = [{"name": n, "kind": "secondary", "len": 1000} for n in ("Janpath", "Janpath", "Tolstoy Marg", "")]
    store = Store(tmp_path / "s.db", edges)
    runs = [{"seed": 1, "trips": 10, "cut_off": 0, "before": 100, "after": 130, "slower": 0.5}]
    r = store.save("Test", [0], 1000, "fixed", runs, [(50, 0), (10, 0), (5, 45), (0, 99)])
    assert [(s["street"], s["change"]) for s in r["streets"]] == [("Tolstoy Marg", 40), ("Janpath", -60)]
    Store(tmp_path / "s.db", edges)  # reopening the same map keeps the results
    assert len(store.all()) == 1
    Store(tmp_path / "s.db", edges[:2])  # a different map does not
    assert store.all() == []
