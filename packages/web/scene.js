// The 3D view: our own drawing of a resin printer (not the maker's artwork), with the real part hanging from the
// build plate, growing layer by layer as the printer reports them. The plate rises as the part grows, exactly as
// it does in the machine. Each new layer flashes the screen under the part in UV violet.
import * as THREE from "./vendor/three/three.module.min.js";
import { OrbitControls } from "./vendor/three/OrbitControls.js";
import { RoundedBoxGeometry } from "./vendor/three/RoundedBoxGeometry.js";

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const UV = new THREE.Color("#7b61ff");

// Machine geometry in millimetres (approximate, our own proportions).
const SCREEN = { w: 223.6, d: 126 };
const BASE = { w: 290, h: 92, d: 260 };
const VAT = { w: 252, h: 46, d: 168, wall: 3 };
const FILM_Y = BASE.h + 2;                 // the vat's film, just above the screen
const PLATE = { w: 200, h: 9, d: 120 };
const COLUMN = { w: 46, h: 330, d: 40 };
const TOP_Z = 200;                         // how high the plate parks when idle or finished

function shadowTexture() {
  const c = document.createElement("canvas"); c.width = c.height = 128;
  const g = c.getContext("2d"), r = g.createRadialGradient(64, 64, 8, 64, 64, 64);
  r.addColorStop(0, "rgba(0,0,0,0.75)"); r.addColorStop(0.55, "rgba(0,0,0,0.35)"); r.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = r; g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

export function createScene(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: "low-power" });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color("#1a1a1a");
  scene.fog = new THREE.Fog("#1a1a1a", 900, 1600);

  const camera = new THREE.PerspectiveCamera(30, 1, 5, 5000);
  camera.position.set(560, 430, 720);
  const controls = new OrbitControls(camera, canvas);
  controls.target.set(0, 205, 0);
  controls.enableDamping = true; controls.dampingFactor = 0.08;
  controls.enablePan = false; controls.minDistance = 300; controls.maxDistance = 1500;
  controls.minPolarAngle = 0.25; controls.maxPolarAngle = Math.PI * 0.53;

  // Light: a soft sky, one key, one rim.
  scene.add(new THREE.HemisphereLight("#e4e6ea", "#2b2724", 1.1));
  const key = new THREE.DirectionalLight("#ffffff", 2.3); key.position.set(320, 620, 380); scene.add(key);
  const rim = new THREE.DirectionalLight("#b7c4ff", 1.1); rim.position.set(-420, 260, -380); scene.add(rim);

  const mat = {
    body: new THREE.MeshStandardMaterial({ color: "#2b2c30", roughness: 0.62, metalness: 0.15 }),
    bodyEdge: new THREE.MeshStandardMaterial({ color: "#3a3b40", roughness: 0.5, metalness: 0.2 }),
    screen: new THREE.MeshStandardMaterial({ color: "#08090b", roughness: 0.75, metalness: 0.0, emissive: UV.clone(), emissiveIntensity: 0 }),
    alu: new THREE.MeshStandardMaterial({ color: "#c6cad1", roughness: 0.34, metalness: 0.85 }),
    rail: new THREE.MeshStandardMaterial({ color: "#8d939b", roughness: 0.3, metalness: 0.9 }),
    vat: new THREE.MeshPhysicalMaterial({ color: "#d9dde3", roughness: 0.15, metalness: 0.0, transmission: 0.0, transparent: true, opacity: 0.16, depthWrite: false }),
    vatEdge: new THREE.LineBasicMaterial({ color: "#7d838a", transparent: true, opacity: 0.6 }),
    resin: new THREE.MeshStandardMaterial({ color: "#7a766f", roughness: 0.1, metalness: 0.0, transparent: true, opacity: 0.2, depthWrite: false }),
    part: new THREE.MeshStandardMaterial({ color: "#e9e6df", roughness: 0.55, metalness: 0.0 }),
    floor: new THREE.MeshBasicMaterial({ map: shadowTexture(), transparent: true, depthWrite: false }),
  };

  const printer = new THREE.Group(); scene.add(printer);
  // Base with the screen set into its top.
  const base = new THREE.Mesh(new RoundedBoxGeometry(BASE.w, BASE.h, BASE.d, 6, 10), mat.body); base.position.y = BASE.h / 2; printer.add(base);
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(SCREEN.w, SCREEN.d), mat.screen); screen.rotation.x = -Math.PI / 2; screen.position.y = BASE.h + 0.4; printer.add(screen);
  // Vat: thin translucent walls, edge lines, a shallow layer of resin.
  const vat = new THREE.Group(); vat.position.y = BASE.h + 0.5; printer.add(vat);
  const vatBox = new THREE.BoxGeometry(VAT.w, VAT.h, VAT.d);
  const walls = new THREE.Mesh(vatBox, mat.vat); walls.position.y = VAT.h / 2; walls.renderOrder = 2; vat.add(walls);
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(vatBox), mat.vatEdge); edges.position.y = VAT.h / 2; vat.add(edges);
  const resin = new THREE.Mesh(new THREE.BoxGeometry(VAT.w - 6, 16, VAT.d - 6), mat.resin); resin.position.y = 9; resin.renderOrder = 1; vat.add(resin);
  // Z column at the back, with a rail.
  const column = new THREE.Mesh(new RoundedBoxGeometry(COLUMN.w, COLUMN.h, COLUMN.d, 4, 6), mat.bodyEdge);
  column.position.set(0, BASE.h + COLUMN.h / 2, -BASE.d / 2 + COLUMN.d / 2 + 6); printer.add(column);
  const railGeo = new THREE.CylinderGeometry(3.2, 3.2, COLUMN.h - 20, 16);
  for (const x of [-13, 13]) { const r = new THREE.Mesh(railGeo, mat.rail); r.position.set(x, BASE.h + COLUMN.h / 2, column.position.z + COLUMN.d / 2 + 4); printer.add(r); }
  // Carriage: arm + build plate. Its group's y is the plate's bottom face.
  const carriage = new THREE.Group(); printer.add(carriage);
  const armLen = Math.abs(column.position.z) - 10;
  const arm = new THREE.Mesh(new RoundedBoxGeometry(56, 20, armLen, 3, 5), mat.alu); arm.position.set(0, PLATE.h + 16, column.position.z / 2 + 14); carriage.add(arm);
  const plate = new THREE.Mesh(new RoundedBoxGeometry(PLATE.w, PLATE.h, PLATE.d, 3, 3), mat.alu); plate.position.y = PLATE.h / 2; carriage.add(plate);
  const knob = new THREE.Mesh(new THREE.CylinderGeometry(9, 9, 18, 24), mat.bodyEdge); knob.position.set(0, PLATE.h + 34, 0); carriage.add(knob);
  // Floor shadow disc (cheap, no shadow maps: a phone should not run hot).
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(760, 640), mat.floor); floor.rotation.x = -Math.PI / 2; floor.position.y = -0.5; scene.add(floor);
  // UV flash: a plane on the screen under the part's footprint.
  const flash = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: UV, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
  flash.rotation.x = -Math.PI / 2; flash.position.y = BASE.h + 1.2; flash.visible = false; printer.add(flash);

  // The part hangs from the plate: slice 0 touches the plate, later slices go down toward the film.
  const partGroup = new THREE.Group(); carriage.add(partGroup);
  let part = null, sliceStart = null, info = null;

  const state = { layer: 0, total: 0, layerMm: 0.05, plateZ: TOP_Z, targetZ: TOP_Z, flashT: 0, mode: "idle" };
  let needs = true, raf = 0;

  function setModel(m) {
    if (part) { partGroup.remove(part); part.geometry.dispose(); part = null; }
    info = m; sliceStart = null;
    if (!m) { invalidate(); return; }
    const [cx, cy, cz] = m.cell, [nx, ny, nz] = m.size, n = m.voxels.length / 3;
    const geo = new THREE.BoxGeometry(cx * 1.001, cz * 1.001, cy * 1.001);
    part = new THREE.InstancedMesh(geo, mat.part, n);
    const M = new THREE.Matrix4();
    const ox = m.origin[0] - m.plate[0] / 2, oz = m.origin[1] - m.plate[1] / 2;
    sliceStart = new Uint32Array(nz + 1);
    let k = 0;
    for (let i = 0; i < n; i++) {
      const x = m.voxels[i * 3], y = m.voxels[i * 3 + 1], z = m.voxels[i * 3 + 2];
      while (k <= z) sliceStart[k++] = i;
      M.makeTranslation(ox + (x + 0.5) * cx, -(z + 0.5) * cz, oz + (y + 0.5) * cy);
      part.setMatrixAt(i, M);
    }
    while (k <= nz) sliceStart[k++] = n;
    part.instanceMatrix.needsUpdate = true;
    partGroup.add(part);
    // Flash footprint = the part's outline on the screen.
    flash.scale.set(nx * cx + 4, ny * cy + 4, 1);
    flash.position.x = ox + (nx * cx) / 2; flash.position.z = oz + (ny * cy) / 2;
    flash.visible = true;
    applyLayer();
    if (!userMoved) frameFor(lastMode);
    invalidate();
  }

  function applyLayer() {
    if (part && info) {
      const slices = state.layer <= 0 ? 0 : Math.min(info.size[2], Math.floor((state.layer - 1) / info.layersPerSlice) + 1);
      part.count = state.mode === "idle" ? 0 : sliceStart[slices];
    }
  }

  /** mode: idle | printing | paused | finished. layer / total / layerMm from the printer. */
  // Framing: while printing, a low side view aimed at the part (it hangs under the plate and is small next to
  // the machine), following it as it grows. Otherwise the whole machine. A person's drag stops the following.
  let frameGoal = null, lastMode = null, userMoved = false;
  const SIDE = new THREE.Vector3(0.62, 0.035, 0.78).normalize(), HIGH = new THREE.Vector3(0.55, 0.42, 0.72).normalize(), UNDER = new THREE.Vector3(0.62, -0.07, 0.78).normalize();
  function frameFor(mode) {
    if (mode === "printing" || mode === "paused") {
      const grown = Math.max(state.layer * state.layerMm, 8);
      const c = partCenter();
      frameGoal = { target: new THREE.Vector3(c.x, FILM_Y + grown / 2 + 2, c.z), dir: SIDE, dist: Math.max(300, (info ? Math.max(info.size[0] * info.cell[0], info.size[1] * info.cell[1]) : 40) * 6 + grown * 2.2) };
    } else if (mode === "finished") {
      // Plate parked at the top: look slightly up at the finished part hanging under it.
      const c = partCenter(), h = info ? info.size[2] * info.cell[2] : 20, w = info ? Math.max(info.size[0] * info.cell[0], info.size[1] * info.cell[1]) : 40;
      frameGoal = { target: new THREE.Vector3(c.x, FILM_Y + state.targetZ - h / 2, c.z), dir: UNDER, dist: Math.max(260, w * 5 + h * 3) };
    }
    else frameGoal = { target: new THREE.Vector3(0, 205, 0), dir: HIGH, dist: 1000 };
  }
  function partCenter() {
    if (!info) return { x: 0, z: 0 };
    return { x: info.origin[0] - info.plate[0] / 2 + (info.size[0] * info.cell[0]) / 2, z: info.origin[1] - info.plate[1] / 2 + (info.size[1] * info.cell[1]) / 2 };
  }
  function update({ mode, layer, total, layerMm }) {
    if (mode !== lastMode) { lastMode = mode; userMoved = false; }
    const newLayer = (layer ?? 0) > state.layer;
    Object.assign(state, { mode, layer: layer ?? 0, total: total ?? 0, layerMm: layerMm || info?.layerMm || 0.05 });
    const grown = state.layer * state.layerMm;
    state.targetZ = mode === "printing" || mode === "paused" ? Math.max(grown, 0.05) + (mode === "paused" ? 25 : 0) : TOP_Z;
    if (mode === "finished" && info) state.targetZ = Math.max(TOP_Z, info.size[2] * info.cell[2] + 40);
    applyLayer();
    if (!userMoved) frameFor(mode);
    if (newLayer && mode === "printing" && !reduced) state.flashT = 1;
    invalidate();
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    renderer.setSize(r.width, r.height, false);
    camera.aspect = r.width / r.height;
    camera.position.setLength?.(camera.position.length());
    camera.updateProjectionMatrix();
    invalidate();
  }
  new ResizeObserver(resize).observe(canvas);
  controls.addEventListener("change", invalidate);
  controls.addEventListener("start", () => { frameGoal = null; userMoved = true; });

  function invalidate() { needs = true; if (!raf) raf = requestAnimationFrame(frame); }
  function frame() {
    raf = 0;
    let moving = false;
    if (frameGoal) {
      const k = reduced ? 1 : 0.07;
      controls.target.lerp(frameGoal.target, k);
      const fit = Math.max(1, 1.45 / camera.aspect);   // narrow screens: step back so the sides stay in view
      const want = frameGoal.target.clone().addScaledVector(frameGoal.dir, frameGoal.dist * fit);
      camera.position.lerp(want, k);
      if (camera.position.distanceTo(want) < 0.5 && controls.target.distanceTo(frameGoal.target) < 0.2) frameGoal = null;
      moving = true;
    }
    moving = controls.update() || moving;
    // Plate glides to its target height (instant with reduced motion).
    const dz = state.targetZ - state.plateZ;
    if (Math.abs(dz) > 0.05) { state.plateZ += reduced ? dz : dz * 0.08; moving = true; } else state.plateZ = state.targetZ;
    carriage.position.y = FILM_Y + state.plateZ;
    if (state.flashT > 0) {
      flash.material.opacity = 0.55 * state.flashT; mat.screen.emissiveIntensity = 0.35 * state.flashT;
      state.flashT = Math.max(0, state.flashT - 0.045); moving = true;
    } else { flash.material.opacity = 0; mat.screen.emissiveIntensity = 0; }
    renderer.render(scene, camera);
    needs = false;
    if (moving) invalidate();
  }
  resize();
  const api = { setModel, update, resize, invalidate, debug: () => ({ cam: camera.position.toArray().map(Math.round), target: controls.target.toArray().map(Math.round), count: part?.count ?? null, total: info?.voxels.length / 3, plateY: Math.round(carriage.position.y), frameGoal: !!frameGoal, userMoved, lastMode }) };
  return api;
}

/** Fetch and parse the bridge's model.bin (gzip is undone by the browser). */
export async function loadModel(url) {
  const res = await fetch(url);
  if (!res.ok) return null;
  const buf = await res.arrayBuffer();
  const dv = new DataView(buf);
  const headLen = dv.getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, headLen)).trim());
  head.voxels = new Uint16Array(buf, 4 + headLen, head.count * 3);
  return head;
}
