"""Turn an OpenStreetMap extract into a drivable road network and a 3D scene.

    python build_city.py             use data/osm_raw.json
    python build_city.py --download  fetch a fresh extract first

Writes data/network.txt (read by the C++ engine) and data/city.json (read by the browser).
"""
import json
import math
import re
import sys
import urllib.parse
import urllib.request
from collections import defaultdict
from pathlib import Path

DATA = Path(__file__).parent / "data"
SOUTH, WEST, NORTH, EAST = 28.6200, 77.2050, 28.6430, 77.2320

# class: (priority at junctions, km/h, lanes if one-way, lanes per direction if two-way).
# OSM gives lanes for about one road in eight, so the rest use these assumptions.
ROADS = {
    "secondary": (4, 50, 3, 2), "secondary_link": (3, 40, 1, 1),
    "tertiary": (3, 40, 2, 1), "tertiary_link": (2, 30, 1, 1),
    "unclassified": (2, 30, 1, 1), "residential": (1, 25, 1, 1),
    "primary": (5, 50, 3, 2), "primary_link": (4, 40, 1, 1),
    "trunk": (6, 60, 3, 3), "trunk_link": (5, 40, 1, 1),
    "motorway": (7, 80, 3, 3), "motorway_link": (6, 50, 1, 1),
}
ROUNDABOUT = 9
STOREY = 3.5
DEFAULT_HEIGHT = 9.0


def download():
    body = urllib.parse.urlencode({"data": (DATA / "query.overpassql").read_text()}).encode()
    request = urllib.request.Request("https://overpass-api.de/api/interpreter", body,
                                     {"User-Agent": "osm-extract/1.0"})
    with urllib.request.urlopen(request, timeout=90) as reply:
        raw = reply.read()
    json.loads(raw)  # do not replace a good file with an error page
    (DATA / "osm_raw.json").write_bytes(raw)


def project(lat, lon):
    """Metres east and north of the centre of the map."""
    lat0, lon0 = (SOUTH + NORTH) / 2, (WEST + EAST) / 2
    return ((lon - lon0) * 111320 * math.cos(math.radians(lat0)), (lat - lat0) * 110574)


def length(points):
    return sum(math.dist(a, b) for a, b in zip(points, points[1:]))


def number(text):
    found = re.match(r"\s*(\d+(\.\d+)?)", text or "")
    return float(found.group(1)) if found else None


class Edge:
    __slots__ = ("nodes", "name", "kind", "lanes", "speed", "priority")

    def __init__(self, nodes, name, kind, lanes, speed, priority):
        self.nodes, self.name, self.kind = nodes, name, kind
        self.lanes, self.speed, self.priority = lanes, speed, priority

    a = property(lambda self: self.nodes[0])
    b = property(lambda self: self.nodes[-1])
    style = property(lambda self: (self.name, self.kind, self.lanes, self.speed, self.priority))


def read_roads(ways, inside):
    """Directed road pieces, cut where they leave the map. Also returns the cut points."""
    pieces, gates = [], set()
    for way in ways:
        tags = way["tags"]
        kind = tags["highway"]
        priority, speed, lanes_one, lanes_two = ROADS[kind]
        circle = tags.get("junction") in ("roundabout", "circular")
        oneway = tags.get("oneway")
        directions = [1] if oneway in ("yes", "1", "true") or (circle and oneway != "no") else (
            [-1] if oneway == "-1" else [1, -1])
        tagged = number(tags.get("lanes"))
        if tagged:
            lanes = max(1, int(tagged) // len(directions))
        else:
            lanes = lanes_one if len(directions) == 1 else lanes_two
        speed = number(tags.get("maxspeed")) or speed
        run = []
        for node in way["nodes"] + [None]:
            if node is not None and inside(node):
                run.append(node)
                continue
            if len(run) > 1:
                for direction in directions:
                    pieces.append(Edge(run[::direction], tags.get("name", ""), kind, min(lanes, 4),
                                       speed / 3.6, ROUNDABOUT if circle else priority))
            if run and node is not None:
                gates.add(run[-1])
            if node is not None:
                run = []
        outside_first = [a for a, b in zip(way["nodes"][1:], way["nodes"]) if inside(a) and not inside(b)]
        gates.update(outside_first)
    return pieces, gates


def split_at_junctions(pieces, signals):
    uses = defaultdict(set)
    for piece in pieces:
        for i, node in enumerate(piece.nodes):
            uses[node].update(piece.nodes[max(0, i - 1):i] + piece.nodes[i + 1:i + 2])
    edges = []
    for piece in pieces:
        start = 0
        for i in range(1, len(piece.nodes)):
            if i == len(piece.nodes) - 1 or len(uses[piece.nodes[i]]) > 2 or piece.nodes[i] in signals:
                edges.append(Edge(piece.nodes[start:i + 1], *piece.style))
                start = i
    return edges


def join_simple_nodes(edges, keep):
    """Remove nodes where nothing happens: the same road simply carries on."""
    edges = set(edges)
    ins, outs = defaultdict(set), defaultdict(set)
    for edge in edges:
        ins[edge.b].add(edge)
        outs[edge.a].add(edge)
    for node in list(ins):
        if node in keep:
            continue
        pairs = [(i, o) for i in ins[node] for o in outs[node] if i.a != o.b]
        if len(ins[node]) != len(pairs) or len(outs[node]) != len(pairs) or len(pairs) not in (1, 2):
            continue
        if any(i.style != o.style for i, o in pairs) or len({i for i, _ in pairs}) != len(pairs):
            continue
        for i, o in pairs:
            joined = Edge(i.nodes + o.nodes[1:], *i.style)
            for old in (i, o):
                edges.discard(old)
                ins[old.b].discard(old)
                outs[old.a].discard(old)
            edges.add(joined)
            ins[joined.b].add(joined)
            outs[joined.a].add(joined)
    return edges


def usable(edges, gates):
    """Keep roads that can be both reached and left, treating the outside world as one place."""
    forward, backward = defaultdict(list), defaultdict(list)
    for edge in edges:
        forward[edge.a].append(edge.b)
        backward[edge.b].append(edge.a)

    def reach(links):
        seen, stack = set(gates), list(gates)
        while stack:
            for node in links[stack.pop()]:
                if node not in seen:
                    seen.add(node)
                    stack.append(node)
        return seen

    good = reach(forward) & reach(backward)
    return [e for e in edges if e.a in good and e.b in good]


def find_signals(edges, signals, xy):
    """Group signal nodes into junctions and give each approach one of two phases.

    OSM maps one junction as several nodes (one per stop line or carriageway), so nodes close
    together, plus the junction nodes between them, form one controller.
    """
    degree = defaultdict(set)
    for edge in edges:
        degree[edge.a].add(edge.b)
        degree[edge.b].add(edge.a)
    tagged = [n for n in signals if n in degree]
    members = set(tagged) | {n for n in degree if len(degree[n]) > 2
                             and any(math.dist(xy[n], xy[s]) < 30 for s in tagged)}
    group = {}
    for start in sorted(members):
        if start in group:
            continue
        group[start], stack = start, [start]
        while stack:
            here = stack.pop()
            for other in members:
                if other not in group and math.dist(xy[here], xy[other]) < 32:
                    group[other] = start
                    stack.append(other)
    approaches = defaultdict(list)
    for edge in edges:
        if edge.b in group and group.get(edge.a) != group[edge.b]:
            approaches[group[edge.b]].append(edge)
    controller, phase = {}, {}
    count = 0
    for key, arms in sorted(approaches.items()):
        def axis(edge):
            (x1, y1), (x2, y2) = xy[edge.nodes[-2]], xy[edge.nodes[-1]]
            return math.atan2(y2 - y1, x2 - x1) * 2  # doubled, so opposite directions match

        main = axis(max(arms, key=lambda e: (e.priority, e.lanes, length([xy[n] for n in e.nodes]))))
        phases = [0 if math.cos(axis(e) - main) > 0 else 1 for e in arms]
        if len(set(phases)) < 2:
            continue  # nothing to share: a pedestrian light, not modelled
        for edge, p in zip(arms, phases):
            controller[edge], phase[edge] = count, p
        for node in [n for n in group if group[n] == key]:
            group[node] = ("on", count)
        count += 1
    inner = {n: g[1] for n, g in group.items() if isinstance(g, tuple)}
    return controller, phase, inner, count


def read_buildings(elements, ways, points):
    buildings, guessed = [], 0
    for item in elements:
        tags = item.get("tags", {})
        if "building" not in tags or (number(tags.get("layer", "").lstrip("-")) and tags["layer"].startswith("-")):  # skip what is underground
            continue
        rings, holes = [], []
        if item["type"] == "way":
            rings = [item["nodes"]]
        elif item["type"] == "relation":
            for role, target in (("outer", rings), ("inner", holes)):
                parts = [list(ways[m["ref"]]["nodes"]) for m in item["members"]
                         if m["type"] == "way" and m["role"] == role and m["ref"] in ways]
                target.extend(close_rings(parts))
        height = number(tags.get("height"))
        if height is None and number(tags.get("building:levels")):
            height = number(tags["building:levels"]) * STOREY
        if height is None:
            height, guessed = DEFAULT_HEIGHT, guessed + 1
        for ring in rings:
            if len(ring) > 3 and all(n in points for n in ring):
                outline = [points[n] for n in ring[:-1]]
                inside = [[points[n] for n in hole[:-1]] for hole in holes if len(rings) == 1]
                buildings.append({"p": rounded(outline), "h": round(height, 1), "holes": [rounded(h) for h in inside],
                                  "name": tags.get("name", "")})
    return buildings, guessed


def close_rings(parts):
    rings = []
    while parts:
        ring = parts.pop()
        while ring[0] != ring[-1]:
            for part in parts:
                if ring[-1] in (part[0], part[-1]):
                    parts.remove(part)
                    ring += (part if part[0] == ring[-1] else part[::-1])[1:]
                    break
            else:
                break
        if ring[0] == ring[-1]:
            rings.append(ring)
    return rings


def rounded(points):
    return [[round(x, 1), round(y, 1)] for x, y in points]


def build():
    raw = json.loads((DATA / "osm_raw.json").read_text(encoding="utf8"))
    elements = raw["elements"]
    place = {e["id"]: (e["lat"], e["lon"]) for e in elements if e["type"] == "node"}
    xy = {n: project(*p) for n, p in place.items()}
    ways = {e["id"]: e for e in elements if e["type"] == "way"}
    signals = {e["id"] for e in elements
               if e["type"] == "node" and e.get("tags", {}).get("highway") == "traffic_signals"}

    def inside(node):
        lat, lon = place[node]
        return SOUTH <= lat <= NORTH and WEST <= lon <= EAST

    roads = [w for w in ways.values() if w.get("tags", {}).get("highway") in ROADS
             and w["tags"].get("access") not in ("private", "no")]
    pieces, gates = read_roads(roads, inside)
    edges = split_at_junctions(pieces, signals)
    edges = usable(edges, gates)
    edges = join_simple_nodes(edges, signals | gates)
    edges = sorted(edges, key=lambda e: (e.nodes[0], e.nodes[-1], e.nodes[1]))
    controller, phase, inner, signal_count = find_signals(edges, signals, xy)

    node_ids = {n: i for i, n in enumerate(sorted({n for e in edges for n in (e.a, e.b)}))}
    twin = {tuple(e.nodes): i for i, e in enumerate(edges)}
    lines = [f"{len(node_ids)} {len(edges)} {signal_count}"]
    out = []
    for i, e in enumerate(edges):
        shape = [xy[n] for n in e.nodes]
        metres = max(length(shape), 1.0)
        reverse = twin.get(tuple(e.nodes[::-1]), -1)
        if reverse == i:
            reverse = -1
        within = inner.get(e.a) is not None and inner.get(e.a) == inner.get(e.b)
        lines.append(" ".join(map(str, (
            node_ids[e.a], node_ids[e.b], round(metres, 2), e.lanes, round(e.speed, 2), e.priority,
            controller.get(e, -1), phase.get(e, 0), int(within), reverse,
            int(e.a in gates), int(e.b in gates)))))
        out.append({"p": rounded(shape), "name": e.name, "kind": e.kind, "lanes": e.lanes, "rev": reverse,
                    "len": round(metres, 1), "sig": controller.get(e, -1), "ph": phase.get(e, 0)})
    (DATA / "network.txt").write_text("\n".join(lines) + "\n", newline="\n")

    buildings, guessed = read_buildings(elements, ways, xy)
    parks = [rounded([xy[n] for n in w["nodes"][:-1]]) for w in ways.values()
             if w.get("tags", {}).get("leisure") in ("park", "garden") and w["nodes"][0] == w["nodes"][-1]]
    corner = project(NORTH, EAST)
    city = {"name": "Connaught Place, New Delhi", "half": [round(corner[0]), round(corner[1])],
            "osm": raw["osm3s"]["timestamp_osm_base"], "edges": out, "buildings": buildings, "parks": parks}
    (DATA / "city.json").write_text(json.dumps(city, separators=(",", ":"), ensure_ascii=False), encoding="utf8")
    km = sum(e["len"] for e in out) / 1000
    print(f"{len(node_ids)} junctions, {len(edges)} road segments ({km:.1f} km), {signal_count} signals, "
          f"{len(gates)} gates, {len(buildings)} buildings ({guessed} heights assumed), {len(parks)} parks")


if __name__ == "__main__":
    if "--download" in sys.argv:
        download()
    build()
