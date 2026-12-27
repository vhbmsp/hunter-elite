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
 * Y follows a rope catenary. Where that curve would clip the hills, only the
 * colliding stretch is lifted, so the deck still droops. Endpoints stay on
 * the stand decks.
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
    const chord = y0 + (y1 - y0) * t;
    const rope = chord - BRIDGE.sag * 4 * t * (1 - t);
    raw.push({ t, x, z, ground, rope });
  }

  // Lift only where the catenary would clip terrain, then smooth. A single
  // global lift flattened the sag into a straight catwalk.
  const ys = raw.map((p, i) => {
    if (i === 0) return y0;
    if (i === n) return y1;
    return Math.max(p.rope, p.ground + BRIDGE.clearance);
  });
  for (let pass = 0; pass < 2; pass++) {
    const next = ys.slice();
    for (let i = 1; i < n; i++) {
      next[i] = (ys[i - 1] + ys[i] * 2 + ys[i + 1]) / 4;
    }
    for (let i = 1; i < n; i++) {
      ys[i] = Math.max(next[i], raw[i].ground + BRIDGE.clearance * 0.95);
    }
  }

  return raw.map((p, i) => new THREE.Vector3(p.x, ys[i], p.z));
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

function railHeightAt(t) {
  return BRIDGE.postHeight - BRIDGE.railSag * 4 * t * (1 - t);
}

function handRopePoints(points, lateral) {
  return offsetCurve(points, lateral).map((p, i) => {
    const t = points.length <= 1 ? 0 : i / (points.length - 1);
    p.y += railHeightAt(t);
    return p;
  });
}

function addEndPosts(group, points, postMat) {
  const half = BRIDGE.width / 2 + 0.05;
  const postGeo = new THREE.BoxGeometry(0.09, BRIDGE.postHeight, 0.09);
  for (const index of [0, points.length - 1]) {
    const prev = points[Math.max(0, index - 1)];
    const next = points[Math.min(points.length - 1, index + 1)];
    _tangent.subVectors(next, prev).normalize();
    _side.crossVectors(_up, _tangent).normalize();
    if (_side.lengthSq() < 1e-8) _side.set(1, 0, 0);
    const outward = index === 0 ? 1 : -1;
    for (const sign of [-1, 1]) {
      const post = new THREE.Mesh(postGeo, postMat);
      post.position.copy(points[index]).addScaledVector(_side, sign * half);
      post.position.addScaledVector(_tangent, outward * 0.28);
      post.position.y += BRIDGE.postHeight / 2;
      post.castShadow = true;
      post.receiveShadow = true;
      group.add(post);
    }
  }
}

function addHangers(group, deckPoints, leftRail, rightRail, hangerMat) {
  const deckDist = cumulativeDistances(deckPoints);
  const leftDist = cumulativeDistances(leftRail);
  const rightDist = cumulativeDistances(rightRail);
  const total = deckDist[deckDist.length - 1];
  const hangerGeo = new THREE.CylinderGeometry(BRIDGE.ropeRadius * 0.42, BRIDGE.ropeRadius * 0.42, 1, 5);
  const up = new THREE.Vector3(0, 1, 0);

  for (let dist = 0.85; dist < total - 0.7; dist += BRIDGE.hangerEvery) {
    const t = dist / total;
    const deck = pointAtDistance(deckPoints, deckDist, dist).position;
    const rails = [
      pointAtDistance(leftRail, leftDist, t * leftDist[leftDist.length - 1]).position,
      pointAtDistance(rightRail, rightDist, t * rightDist[rightDist.length - 1]).position,
    ];
    for (const rail of rails) {
      const hanger = new THREE.Mesh(hangerGeo, hangerMat);
      const dir = rail.clone().sub(deck);
      const len = dir.length();
      hanger.position.copy(deck).add(rail).multiplyScalar(0.5);
      hanger.scale.y = Math.max(0.2, len);
      hanger.quaternion.setFromUnitVectors(up, dir.normalize());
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
  const postMat = new THREE.MeshLambertMaterial({ color: BRIDGE.postColor });
  const distances = cumulativeDistances(points);
  const half = BRIDGE.width / 2 + 0.04;
  const leftRail = handRopePoints(points, -half);
  const rightRail = handRopePoints(points, half);

  addPlanks(group, points, distances, wood);
  addEndPosts(group, points, postMat);
  addRope(group, leftRail, rope);
  addRope(group, rightRail, rope);
  addRope(group, offsetCurve(points, -half + 0.05).map((p) => p.setY(p.y + 0.04)), rope);
  addRope(group, offsetCurve(points, half - 0.05).map((p) => p.setY(p.y + 0.04)), rope);
  addHangers(group, points, leftRail, rightRail, hangerMat);
  return group;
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
