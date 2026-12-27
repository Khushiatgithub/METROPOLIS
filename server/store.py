"""Experiments and their results, in SQLite."""
import json
import sqlite3
from contextlib import closing

SCHEMA = """
CREATE TABLE IF NOT EXISTS road (
    id INTEGER PRIMARY KEY, street TEXT NOT NULL, kind TEXT NOT NULL, metres REAL NOT NULL);
CREATE TABLE IF NOT EXISTS experiment (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, closed TEXT NOT NULL, demand INTEGER NOT NULL,
    signals TEXT NOT NULL CHECK (signals IN ('fixed', 'adaptive')),
    created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')));
CREATE TABLE IF NOT EXISTS run (
    experiment INTEGER NOT NULL REFERENCES experiment ON DELETE CASCADE,
    seed INTEGER NOT NULL, trips INTEGER NOT NULL, cut_off INTEGER NOT NULL,
    before REAL NOT NULL, after REAL NOT NULL, slower REAL NOT NULL,
    PRIMARY KEY (experiment, seed)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS flow (
    experiment INTEGER NOT NULL REFERENCES experiment ON DELETE CASCADE,
    road INTEGER NOT NULL REFERENCES road, before REAL NOT NULL, after REAL NOT NULL,
    PRIMARY KEY (experiment, road)) WITHOUT ROWID;
"""

SUMMARY = """
SELECT e.id, e.name, e.closed, e.demand, e.signals, e.created, count(*) AS runs, sum(r.trips) AS trips,
       sum(r.cut_off) AS cut_off, avg(r.before) AS before, avg(r.after) AS after,
       min(r.after - r.before) AS low, max(r.after - r.before) AS high, avg(r.slower) AS slower
FROM experiment e JOIN run r ON r.experiment = e.id
"""

# Change in distance driven on each street, so that long and short segments count fairly.
STREETS = """
WITH street AS (
    SELECT r.street, sum(f.before * r.metres) / 1000 AS before, sum(f.after * r.metres) / 1000 AS after
    FROM flow f JOIN road r ON r.id = f.road
    WHERE f.experiment = :id AND r.street <> ''
    GROUP BY r.street),
ranked AS (
    SELECT *, after - before AS change,
           row_number() OVER (ORDER BY after - before DESC) AS up,
           row_number() OVER (ORDER BY after - before) AS down
    FROM street)
SELECT street, before, after, change FROM ranked
WHERE (up <= 5 AND change > 1) OR (down <= 3 AND change < -1)
ORDER BY change DESC
"""


class Store:
    def __init__(self, path, edges):
        self.path = str(path)
        with closing(self.connect()) as db, db:
            db.executescript(SCHEMA)
            wanted = [(i, e["name"], e["kind"], e["len"]) for i, e in enumerate(edges)]
            stored = [tuple(r) for r in db.execute("SELECT id, street, kind, metres FROM road ORDER BY id")]
            if stored != wanted:  # a rebuilt map renumbers its roads, so old results no longer apply
                db.execute("DELETE FROM experiment")
                db.execute("DELETE FROM road")
                db.executemany("INSERT INTO road VALUES (?, ?, ?, ?)", wanted)

    def connect(self):
        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        return db

    def save(self, name, closed, demand, signals, runs, flows):
        with closing(self.connect()) as db, db:
            key = db.execute("INSERT INTO experiment (name, closed, demand, signals) VALUES (?, ?, ?, ?)",
                             (name, json.dumps(closed), demand, signals)).lastrowid
            db.executemany("INSERT INTO run VALUES (:key, :seed, :trips, :cut_off, :before, :after, :slower)",
                           [{"key": key, **r} for r in runs])
            db.executemany("INSERT INTO flow VALUES (?, ?, ?, ?)",
                           [(key, road, b, a) for road, (b, a) in enumerate(flows)])
        return self.get(key)

    def all(self):
        with closing(self.connect()) as db:
            return [self.row(r) for r in db.execute(SUMMARY + "GROUP BY e.id ORDER BY e.id DESC LIMIT 50")]

    def get(self, key):
        with closing(self.connect()) as db:
            found = db.execute(SUMMARY + "WHERE e.id = ? GROUP BY e.id", (key,)).fetchone()
            if not found:
                return None
            streets = [dict(r) for r in db.execute(STREETS, {"id": key})]
            flows = db.execute("SELECT before, after FROM flow WHERE experiment = ? ORDER BY road", (key,))
            return self.row(found) | {"streets": streets, "flow": [[round(b, 1), round(a, 1)] for b, a in flows]}

    def delete(self, key):
        with closing(self.connect()) as db, db:
            return db.execute("DELETE FROM experiment WHERE id = ?", (key,)).rowcount > 0

    @staticmethod
    def row(r):
        return dict(r) | {"closed": json.loads(r["closed"])}
