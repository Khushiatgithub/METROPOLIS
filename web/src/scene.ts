import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import type { City, Frame, Point, Road } from "./types";

const LANE = 3.3;
const MAX_CARS = 9000;
const FRAME_MS = 100;
const CAR_COLOURS = ["#1d2b33", "#33454e", "#54666e", "#26343b", "#7b2d26"];

export const COLOURS = {
  board: "#ccd6d1", plaster: "#e6eae5", park: "#a9c2a4", road: "#fbfcfa", closed: "#5a666a",
  pace: ["#fbfcfa", "#f3c9bd", "#e58a76", "#c8402f", "#7d1411"], // free-flowing to stopped
  effect: ["#0b5cad", "#6fa4d8", "#dfe3e1", "#e58a76", "#a82417"], // less traffic to more
  barrier: "#f5b800", select: "#00805a",
};

/** The 3D model. React owns the state; this class only draws it. */
export class Scene {
  onPick: (road: number | null) => void = () => {};
  onHover: (road: number | null, x: number, y: number) => void = () => {};

  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(38, 1, 5, 9000);
  private controls: OrbitControls;
  private roads!: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private firstVertex: number[] = [];
  private roadOfFace: number[] = [];
  private lines: { points: Point[]; at: number[] }[] = []; // centre line of each road and distances along it
  private cars: THREE.InstancedMesh;
  private lamps!: THREE.InstancedMesh;
  private lampRoads: number[] = [];
  private barriers = new THREE.Group();
  private was = new Map<number, [number, number, number]>();
  private now = new Map<number, [number, number, number]>();
  private arrived = 0;
  private frame: Frame | null = null;
  private closed = new Set<number>();
  private selected = new Set<number>();
  private effect: Point[] | null = null;
  private watcher: ResizeObserver;
  private paceRamp = ramp(COLOURS.pace);
  private effectRamp = ramp(COLOURS.effect);

  constructor(private host: HTMLElement, private city: City) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.autoUpdate = false; // the city does not move
    this.renderer.shadowMap.needsUpdate = true;
    host.append(this.renderer.domElement);
    const canvas = this.renderer.domElement;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `3D traffic model of ${city.name}`);

    this.scene.background = new THREE.Color("#dfe6e2");
    this.scene.fog = new THREE.Fog("#dfe6e2", 2200, 5200);
    this.scene.add(new THREE.HemisphereLight("#ffffff", "#aebdb6", 2.0));
    const sun = new THREE.DirectionalLight("#fffaf2", 1.55);
    sun.position.set(-900, 1300, 700);
    sun.castShadow = true;
    sun.shadow.mapSize.set(4096, 4096);
    sun.shadow.bias = -0.0006;
    Object.assign(sun.shadow.camera, { left: -1900, right: 1900, top: 1900, bottom: -1900, near: 10, far: 4500 });
    this.scene.add(sun);

    this.addGround();
    this.addBuildings();
    this.addRoads();
    this.addLamps();
    this.addLabels();
    this.scene.add(this.barriers);

    this.cars = new THREE.InstancedMesh(new THREE.BoxGeometry(6.4, 2.8, 2.9).translate(0, 1.7, 0),
      new THREE.MeshLambertMaterial(), MAX_CARS);
    this.cars.frustumCulled = false;
    this.cars.count = 0;
    this.scene.add(this.cars);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.maxPolarAngle = 1.35;
    this.controls.minDistance = 120;
    this.controls.maxDistance = 3200;
    this.controls.target.set(120, 0, -120); // the centre of Connaught Place
    this.camera.position.set(-330, 820, 830);
    this.controls.update();

    let down = [0, 0];
    canvas.addEventListener("pointerdown", (e) => (down = [e.clientX, e.clientY]));
    canvas.addEventListener("pointerup", (e) => {
      if (e.button === 0 && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5) this.onPick(this.roadAt(e));
    });
    let hovering = 0;
    canvas.addEventListener("pointermove", (e) => {
      if (e.buttons || e.pointerType === "touch") return this.onHover(null, 0, 0);
      cancelAnimationFrame(hovering);
      hovering = requestAnimationFrame(() => {
        const road = this.roadAt(e);
        canvas.style.cursor = road === null ? "grab" : "pointer";
        this.onHover(road, e.clientX, e.clientY);
      });
    });
    canvas.addEventListener("pointerleave", () => {
      cancelAnimationFrame(hovering);
      this.onHover(null, 0, 0);
    });

    this.watcher = new ResizeObserver(() => this.resize());
    this.watcher.observe(host);
    this.resize();
    this.paint();
    this.renderer.setAnimationLoop(() => this.draw());
  }

  dispose() {
    this.renderer.setAnimationLoop(null);
    this.watcher.disconnect();
    this.controls.dispose();
    this.scene.traverse((o) => {
      if (o instanceof THREE.Mesh) o.geometry.dispose();
    });
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  receive(frame: Frame) {
    this.frame = frame;
    this.was = this.now;
    this.now = new Map();
    this.arrived = performance.now();
    for (let i = 0; i < frame.cars.length; i += 4)
      this.now.set(frame.cars[i], this.place(frame.cars[i + 1], frame.cars[i + 2], frame.cars[i + 3] / 10));
    if (!this.effect) this.paint();
    this.lightLamps();
  }

  setClosed(closed: Set<number>) {
    this.closed = closed;
    this.barriers.clear();
    const seen = new Set<string>();
    for (const e of closed) {
      const road = this.city.edges[e];
      for (const at of [Math.min(8, road.len / 3), road.len - Math.min(8, road.len / 3)]) {
        const [x, z, angle] = this.along(e, at);
        const key = `${Math.round(x / 12)},${Math.round(z / 12)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const barrier = new THREE.Mesh(barrierShape, barrierMaterial);
        barrier.scale.z = road.lanes * LANE * (road.rev >= 0 ? 2 : 1) + 3;
        barrier.position.set(x, 0, z);
        barrier.rotation.y = angle;
        this.barriers.add(barrier);
      }
    }
    this.paint();
  }

  select(roads: number[]) {
    this.selected = new Set(roads);
    this.paint();
  }

  showEffect(flow: Point[] | null) {
    this.effect = flow;
    this.paint();
  }

  // ---- geometry ----
  private addGround() {
    const [w, h] = this.city.half;
    const board = new THREE.Mesh(new THREE.BoxGeometry(w * 2 + 160, 40, h * 2 + 160).translate(0, -20.4, 0),
      new THREE.MeshLambertMaterial({ color: COLOURS.board }));
    board.receiveShadow = true;
    this.scene.add(board);
    const parks = this.city.parks.map((p) => flat(new THREE.ShapeGeometry(shape(p))));
    const park = new THREE.Mesh(mergeGeometries(parks)!.translate(0, 0.1, 0),
      new THREE.MeshLambertMaterial({ color: COLOURS.park }));
    park.receiveShadow = true;
    this.scene.add(park);
  }

  private addBuildings() {
    const blocks = this.city.buildings.map((b) => {
      const outline = shape(b.p);
      outline.holes.push(...b.holes.map((h) => new THREE.Path(h.map(([x, y]) => new THREE.Vector2(x, y)))));
      return flat(new THREE.ExtrudeGeometry(outline, { depth: b.h, bevelEnabled: false }));
    });
    const mesh = new THREE.Mesh(mergeGeometries(blocks)!, new THREE.MeshLambertMaterial({ color: COLOURS.plaster }));
    mesh.castShadow = mesh.receiveShadow = true;
    this.scene.add(mesh);
  }

  private addRoads() {
    const vertices: number[] = [], faces: number[] = [];
    this.city.edges.forEach((road, e) => {
      const points = this.centreLine(road);
      const at = [0];
      for (let i = 1; i < points.length; i++) at.push(at[i - 1] + distance(points[i - 1], points[i]));
      this.lines.push({ points, at });
      this.firstVertex.push(vertices.length / 3);
      const half = (road.lanes * LANE) / 2;
      points.forEach((p, i) => {
        const [nx, ny] = normal(points, i);
        const height = 0.5 + road.lanes * 0.05; // larger roads sit on top where they meet
        const base = vertices.length / 3;
        vertices.push(p[0] + nx * half, height, -(p[1] + ny * half), p[0] - nx * half, height, -(p[1] - ny * half));
        if (i) {
          faces.push(base - 2, base - 1, base, base - 1, base + 1, base);
          this.roadOfFace.push(e, e);
        }
      });
    });
    this.firstVertex.push(vertices.length / 3);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(new Float32Array(vertices.length), 3));
    geometry.setIndex(faces);
    this.roads = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide }));
    this.scene.add(this.roads);
  }

  /** Two-way roads are drawn side by side. India drives on the left. */
  private centreLine(road: Road): Point[] {
    if (road.rev < 0) return road.p;
    const shift = (road.lanes * LANE) / 2 + 0.2;
    return road.p.map((p, i) => {
      const [nx, ny] = normal(road.p, i);
      return [p[0] + nx * shift, p[1] + ny * shift];
    });
  }

  private addLamps() {
    this.lampRoads = this.city.edges.flatMap((r, i) => (r.sig >= 0 ? [i] : []));
    this.lamps = new THREE.InstancedMesh(new THREE.SphereGeometry(3.4, 12, 8), new THREE.MeshBasicMaterial(),
      Math.max(1, this.lampRoads.length));
    this.lamps.frustumCulled = false;
    const matrix = new THREE.Matrix4();
    this.lampRoads.forEach((e, i) => {
      const [x, z] = this.along(e, this.city.edges[e].len - 1);
      this.lamps.setMatrixAt(i, matrix.makeTranslation(x, 11, z));
      this.lamps.setColorAt(i, white);
    });
    this.scene.add(this.lamps);
  }

  private lightLamps() {
    this.lampRoads.forEach((e, i) => {
      const road = this.city.edges[e], phase = this.frame!.lights[road.sig];
      this.lamps.setColorAt(i, phase === 2 ? lamp.change : phase === road.ph ? lamp.go : lamp.stop);
    });
    this.lamps.instanceColor!.needsUpdate = true;
  }

  private addLabels() {
    const streets = new Map<string, { total: number; best: number; length: number }>();
    this.city.edges.forEach((r, i) => {
      if (!r.name || !/^(secondary|tertiary)$/.test(r.kind)) return;
      const s = streets.get(r.name) ?? { total: 0, best: i, length: 0 };
      s.total += r.len;
      if (r.len > s.length) Object.assign(s, { best: i, length: r.len });
      streets.set(r.name, s);
    });
    [...streets].sort((a, b) => b[1].total - a[1].total).slice(0, 16).forEach(([name, s]) => {
      const [x, z] = this.along(s.best, s.length / 2);
      const label = nameplate(name);
      label.position.set(x, 42, z);
      this.scene.add(label);
    });
  }

  // ---- drawing ----
  private along(e: number, metres: number): [number, number, number] {
    const { points, at } = this.lines[e];
    let i = 1;
    while (i < at.length - 1 && at[i] < metres) i++;
    const a = points[i - 1], b = points[i];
    const share = Math.min(1, Math.max(0, (metres - at[i - 1]) / Math.max(at[i] - at[i - 1], 0.01)));
    return [a[0] + (b[0] - a[0]) * share, -(a[1] + (b[1] - a[1]) * share), Math.atan2(b[1] - a[1], b[0] - a[0])];
  }

  private place(e: number, lane: number, metres: number): [number, number, number] {
    const road = this.city.edges[e], line = this.lines[e];
    // Drawn lines can be slightly longer or shorter than the simulated road.
    const [x, z, angle] = this.along(e, (metres / road.len) * line.at[line.at.length - 1]);
    const side = (lane - (road.lanes - 1) / 2) * LANE;
    return [x + Math.sin(angle) * side, z + Math.cos(angle) * side, angle];
  }

  private paint() {
    const colours = this.roads.geometry.getAttribute("color") as THREE.BufferAttribute;
    this.city.edges.forEach((_, e) => {
      let c: THREE.Color;
      if (this.selected.has(e)) c = selectColour;
      else if (this.closed.has(e)) c = closedColour;
      else if (this.effect) {
        const [before, after] = this.effect[e];
        c = this.effectRamp(0.5 + Math.max(-1, Math.min(1, (after - before) / 300)) / 2);
      } else c = this.paceRamp(1 - (this.frame?.pace[e] ?? 100) / 100);
      for (let v = this.firstVertex[e]; v < this.firstVertex[e + 1]; v++) colours.setXYZ(v, c.r, c.g, c.b);
    });
    colours.needsUpdate = true;
  }

  private draw() {
    const share = Math.min(1, (performance.now() - this.arrived) / FRAME_MS);
    let i = 0;
    for (const [id, [x, z, angle]] of this.now) {
      if (i >= MAX_CARS) break;
      let from = this.was.get(id);
      if (!from || Math.hypot(from[0] - x, from[1] - z) > 90) from = [x, z, angle];
      const turn = Math.atan2(Math.sin(angle - from[2]), Math.cos(angle - from[2]));
      const heading = from[2] + turn * share, c = Math.cos(heading), s = Math.sin(heading);
      matrix.set(c, 0, s, from[0] + (x - from[0]) * share, 0, 1, 0, 0, -s, 0, c, from[1] + (z - from[1]) * share, 0, 0, 0, 1);
      this.cars.setMatrixAt(i, matrix);
      this.cars.setColorAt(i, carColours[id % carColours.length]);
      i++;
    }
    this.cars.count = i;
    this.cars.instanceMatrix.needsUpdate = true;
    if (this.cars.instanceColor) this.cars.instanceColor.needsUpdate = true;
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  private roadAt(e: PointerEvent): number | null {
    const box = this.renderer.domElement.getBoundingClientRect();
    const cast = (dx: number, dy: number) => {
      pointer.set(((e.clientX + dx - box.left) / box.width) * 2 - 1, 1 - ((e.clientY + dy - box.top) / box.height) * 2);
      caster.setFromCamera(pointer, this.camera);
      const hit = caster.intersectObject(this.roads)[0];
      return hit?.faceIndex != null ? this.roadOfFace[hit.faceIndex] : null;
    };
    // Roads are thin from far away, so also accept a near miss.
    for (const [dx, dy] of [[0, 0], [5, 0], [-5, 0], [0, 5], [0, -5]]) {
      const road = cast(dx, dy);
      if (road !== null) return road;
    }
    return null;
  }

  private resize() {
    const { clientWidth: w, clientHeight: h } = this.host;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }
}

const matrix = new THREE.Matrix4();
const pointer = new THREE.Vector2();
const caster = new THREE.Raycaster();
const white = new THREE.Color("#ffffff");
const closedColour = new THREE.Color(COLOURS.closed);
const selectColour = new THREE.Color(COLOURS.select);
const carColours = CAR_COLOURS.map((c) => new THREE.Color(c));
const lamp = { go: new THREE.Color("#12a150"), stop: new THREE.Color("#d92d20"), change: new THREE.Color("#f5b800") };

const barrierShape = new THREE.BoxGeometry(1.6, 7, 1).translate(0, 4, 0);
const barrierMaterial = new THREE.MeshBasicMaterial({ map: stripes() });

function stripes() {
  const canvas = Object.assign(document.createElement("canvas"), { width: 64, height: 32 });
  const pen = canvas.getContext("2d")!;
  pen.fillStyle = COLOURS.barrier;
  pen.fillRect(0, 0, 64, 32);
  pen.fillStyle = "#16242b";
  for (let x = -32; x < 64; x += 32) {
    pen.beginPath();
    pen.moveTo(x, 32); pen.lineTo(x + 16, 32); pen.lineTo(x + 48, 0); pen.lineTo(x + 32, 0);
    pen.fill();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.repeat.x = 2;
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function nameplate(name: string) {
  const canvas = document.createElement("canvas"), pen = canvas.getContext("2d")!;
  const font = "600 34px Overpass, sans-serif";
  pen.font = font;
  canvas.width = Math.ceil(pen.measureText(name).width) + 12;
  canvas.height = 46;
  pen.font = font;
  pen.lineWidth = 8;
  pen.lineJoin = "round";
  pen.strokeStyle = "rgba(243,245,241,.92)";
  pen.strokeText(name, 6, 34);
  pen.fillStyle = "#16242b";
  pen.fillText(name, 6, 34);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const label = new THREE.Sprite(new THREE.SpriteMaterial({ map, depthTest: false, sizeAttenuation: false, fog: false }));
  const height = 0.021;
  label.scale.set((height * canvas.width) / canvas.height, height, 1);
  label.renderOrder = 2;
  return label;
}

function shape(points: Point[]) {
  return new THREE.Shape(points.map(([x, y]) => new THREE.Vector2(x, y)));
}

function flat<T extends THREE.BufferGeometry>(geometry: T) {
  return geometry.rotateX(-Math.PI / 2);
}

function distance(a: Point, b: Point) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/** Unit vector pointing left of the direction of travel at point i. */
function normal(points: Point[], i: number): Point {
  const a = points[Math.max(0, i - 1)], b = points[Math.min(points.length - 1, i + 1)];
  const length = distance(a, b) || 1;
  return [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
}

function ramp(stops: string[]) {
  const colours = stops.map((s) => new THREE.Color(s));
  const table = Array.from({ length: 101 }, (_, i) => {
    const x = (i / 100) * (colours.length - 1), k = Math.min(Math.floor(x), colours.length - 2);
    return colours[k].clone().lerp(colours[k + 1], x - k);
  });
  return (share: number) => table[Math.round(Math.max(0, Math.min(1, share)) * 100)];
}
