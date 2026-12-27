import * as THREE from 'three';
import { BRIDGE, STAND } from '../config.js';

const _dummy = new THREE.Object3D();
const _tangent = new THREE.Vector3();
const _side = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

/** Square-platform edge hit from the stand centre toward a neighbour. */
export function standEdgePoint(from, to, inset = 0) {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const half = STAND.platformSize / 2 + inset;
  const ax = Math.abs(dx);
  const az = Math.abs(dz);
  const scale = ax < 1e-6 && az < 1e-6 ? 0 : half / Math.max(ax, az);
  return {
    x: from.x + dx * scale,
    z: from.z + dz * scale,
  };
}

/** Which platform rail a neighbour-facing exit should open. */
export function railSideToward(from, to) {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 'px' : 'nx';
  return dz >= 0 ? 'pz' : 'nz';
}

export function railOpeningsFor(index, stands) {
  const open = { px: false, nx: false, pz: false, nz: false };
  const from = stands[index];
  stands.forEach((other, otherIndex) => {
    if (otherIndex === index) return;
    open[railSideToward(from, other)] = true;
  });
  return open;
}

/**
 * Centreline samples from stand A deck edge to stand B deck edge.
 * Y follows a sagging rope, then lifts to keep `clearance` above terrain.
 * Endpoints stay on the stand decks so the player can step on later.
 */
export function sampleBridgeSpan(heightfield, standA, standB) {
  const start = standEdgePoint(standA, standB);
  const end = standEdgePoint(standB, standA);
  const y0 = standA.deckY;
  const y1 = standB.deckY;
  const n = BRIDGE.samples;
  const raw = [];

  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const x = start.x + (end.x - start.x) * t;
    const z = start.z + (end.z - start.z) * t;
    const ground = heightfield.getHeightAt(x, z);
    const rope = y0 + (y1 - y0) * t - BRIDGE.sag * 4 * t * (1 - t);
    const y = i === 0 ? y0 : i === n ? y1 : Math.max(rope, ground + BRIDGE.clearance);
    raw.push({ x, y, z, ground });
  }

  const ys = raw.map((p) => p.y);
  for (let pass = 0; pass < 3; pass++) {
    const next = ys.slice();
    for (let i = 1; i < n; i++) {
      next[i] = (ys[i - 1] + ys[i] * 2 + ys[i + 1]) / 4;
    }
    for (let i = 1; i < n; i++) ys[i] = next[i];
  }

  return raw.map((p, i) => {
    const y =
      i === 0 || i === n
        ? p.y
        : Math.max(ys[i], p.ground + BRIDGE.clearance * 0.92);
    return new THREE.Vector3(p.x, y, p.z);
  });
}

function pointAtDistance(points, distances, dist) {
  const total = distances[distances.length - 1];
  const d = THREE.MathUtils.clamp(dist, 0, total);
  let i = 1;
  while (i < distances.length && distances[i] < d) i += 1;
  const i0 = Math.max(0, i - 1);
  const span = distances[i] - distances[i0] || 1;
  const t = (d - distances[i0]) / span;
  return {
    position: points[i0].clone().lerp(points[i], t),
    tangent: _tangent.subVectors(points[i], points[i0]).normalize().clone(),
  };
}

function cumulativeDistances(points) {
  const distances = [0];
  for (let i = 1; i < points.length; i++) {
    distances.push(distances[i - 1] + points[i].distanceTo(points[i - 1]));
  }
  return distances;
}

function offsetCurve(points, lateral) {
  return points.map((p, i) => {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(points.length - 1, i + 1)];
    _tangent.subVectors(next, prev).normalize();
    _side.crossVectors(_up, _tangent).normalize();
    if (_side.lengthSq() < 1e-8) _side.set(1, 0, 0);
    return p.clone().addScaledVector(_side, lateral);
  });
}

function addRope(group, points, material) {
  const curve = new THREE.CatmullRomCurve3(points, false, 'catmullrom', 0.15);
  const mesh = new THREE.Mesh(
    new THREE.TubeGeometry(curve, Math.max(24, points.length * 2), BRIDGE.ropeRadius, 5, false),
    material,
  );
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  group.add(mesh);
}

function addPlanks(group, points, distances, material) {
  const total = distances[distances.length - 1];
  const step = BRIDGE.plankDepth + BRIDGE.plankGap;
  const count = Math.max(2, Math.floor(total / step));
  const geometry = new THREE.BoxGeometry(BRIDGE.width, BRIDGE.plankThickness, BRIDGE.plankDepth);
  const mesh = new THREE.InstancedMesh(geometry, material, count);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.name = 'bridge-planks';

  for (let i = 0; i < count; i++) {
    const dist = (i + 0.5) * (total / count);
    const { position, tangent } = pointAtDistance(points, distances, dist);
    _dummy.position.copy(position);
    _dummy.position.y -= BRIDGE.plankThickness * 0.35;
    _dummy.up.copy(_up);
    _dummy.lookAt(position.clone().add(tangent));
    _dummy.updateMatrix();
    mesh.setMatrixAt(i, _dummy.matrix);
  }
  mesh.instanceMatrix.needsUpdate = true;
  group.add(mesh);
}

function addHangers(group, points, distances, hangerMat) {
  const total = distances[distances.length - 1];
  const half = BRIDGE.width / 2;
  const hangerGeo = new THREE.CylinderGeometry(BRIDGE.ropeRadius * 0.55, BRIDGE.ropeRadius * 0.55, 1, 5);

  for (let dist = 0.7; dist < total - 0.5; dist += BRIDGE.hangerEvery) {
    const { position, tangent } = pointAtDistance(points, distances, dist);
    _side.crossVectors(_up, tangent).normalize();
    if (_side.lengthSq() < 1e-8) _side.set(1, 0, 0);

    for (const sign of [-1, 1]) {
      const hanger = new THREE.Mesh(hangerGeo, hangerMat);
      hanger.position.copy(position).addScaledVector(_side, sign * half);
      hanger.position.y += BRIDGE.railHeight * 0.5;
      hanger.scale.y = BRIDGE.railHeight;
      group.add(hanger);
    }
  }
}

function createSpanMesh(points) {
  const group = new THREE.Group();
  group.name = 'rope-bridge';
  const wood = new THREE.MeshLambertMaterial({ color: BRIDGE.woodColor });
  const rope = new THREE.MeshLambertMaterial({ color: BRIDGE.ropeColor });
  const hangerMat = new THREE.MeshLambertMaterial({ color: BRIDGE.hangerColor });
  const distances = cumulativeDistances(points);
  const half = BRIDGE.width / 2 + 0.03;
  const hand = offsetCurve(points, 0);

  addPlanks(group, points, distances, wood);
  addRope(
    group,
    offsetCurve(points, -half).map((p, i) => p.setY(p.y + BRIDGE.railHeight - extraSag(i, points.length))),
    rope,
  );
  addRope(
    group,
    offsetCurve(points, half).map((p, i) => p.setY(p.y + BRIDGE.railHeight - extraSag(i, points.length))),
    rope,
  );
  addRope(group, offsetCurve(points, -half + 0.06).map((p) => p.setY(p.y + 0.05)), rope);
  addRope(group, offsetCurve(points, half - 0.06).map((p) => p.setY(p.y + 0.05)), rope);
  addHangers(group, hand, distances, hangerMat);
  return group;
}

function extraSag(i, count) {
  const t = count <= 1 ? 0 : i / (count - 1);
  return 0.22 * 4 * t * (1 - t);
}

/**
 * Rope bridges between every pair of stands.
 * `stands` need `{ x, z, deckY }`. Returns the scene group plus centreline
 * samples for later walking.
 */
export function createBridgeNetwork(heightfield, stands) {
  const group = new THREE.Group();
  group.name = 'rope-bridges';
  const spans = [];

  for (let i = 0; i < stands.length; i++) {
    for (let j = i + 1; j < stands.length; j++) {
      const points = sampleBridgeSpan(heightfield, stands[i], stands[j]);
      const mesh = createSpanMesh(points);
      mesh.name = `bridge-${i}-${j}`;
      group.add(mesh);
      spans.push({ a: i, b: j, points });
    }
  }

  return { group, spans };
}
