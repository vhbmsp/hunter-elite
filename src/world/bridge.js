import * as THREE from 'three';
import { BRIDGE, STAND } from '../config.js';

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function closestOnSegmentXZ(ax, az, bx, bz, x, z) {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  const t = len2 < 1e-10 ? 0 : clamp(((x - ax) * dx + (z - az) * dz) / len2, 0, 1);
  const px = ax + dx * t;
  const pz = az + dz * t;
  return { t, x: px, z: pz, dist: Math.hypot(x - px, z - pz) };
}

const _dummy = new THREE.Object3D();
const _tangent = new THREE.Vector3();
const _side = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

const FACE_NORMALS = {
  nz: [0, -1],
  pz: [0, 1],
  nx: [-1, 0],
  px: [1, 0],
};

/** World x/z offset from a stand centre into the stand's local frame. */
export function toStandLocal(stand, dx, dz) {
  const yaw = stand.yaw ?? 0;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return { x: dx * c - dz * s, z: dx * s + dz * c };
}

function fromStandLocal(stand, lx, lz) {
  const yaw = stand.yaw ?? 0;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return { x: lx * c + lz * s, z: -lx * s + lz * c };
}

/**
 * Which platform face, in the stand's local frame, a neighbour's bridge meets.
 * The front face (nz) belongs to the main bridge; other bridges take the
 * nearest remaining face so two spans never share one opening.
 */
export function railSideToward(from, to) {
  const local = toStandLocal(from, to.x - from.x, to.z - from.z);
  if (Math.abs(local.x) < 1e-3 && local.z < 0) return 'nz';
  if (local.z > Math.abs(local.x)) return 'pz';
  return local.x >= 0 ? 'px' : 'nx';
}

/** Centre of the platform face that a neighbour's bridge meets, plus its outward normal. */
export function standEdgePoint(from, to, inset = 0) {
  const [nx, nz] = FACE_NORMALS[railSideToward(from, to)];
  const half = STAND.platformSize / 2 + inset;
  const offset = fromStandLocal(from, nx * half, nz * half);
  const normal = fromStandLocal(from, nx, nz);
  return {
    x: from.x + offset.x,
    z: from.z + offset.z,
    nx: normal.x,
    nz: normal.z,
  };
}

/**
 * Ground plan of a span. Each end leaves square to its platform face and eases
 * into the straight run between the two towers.
 */
function spanPlan(start, end, n) {
  const dx = end.x - start.x;
  const dz = end.z - start.z;
  const len = Math.hypot(dx, dz) || 1;
  const ux = dx / len;
  const uz = dz / len;
  const aligned = start.nx * ux + start.nz * uz > 0.999 && -(end.nx * ux + end.nz * uz) > 0.999;
  if (aligned) {
    return Array.from({ length: n + 1 }, (_, i) => ({
      x: start.x + (dx * i) / n,
      z: start.z + (dz * i) / n,
    }));
  }

  const lead = BRIDGE.exitLead;
  const a = new THREE.Vector3(start.x, 0, start.z);
  const b = new THREE.Vector3(end.x, 0, end.z);
  const a1 = new THREE.Vector3(start.x + start.nx * lead, 0, start.z + start.nz * lead);
  const b1 = new THREE.Vector3(end.x + end.nx * lead, 0, end.z + end.nz * lead);
  const curve = new THREE.CatmullRomCurve3(
    [
      a.clone().sub(a1).add(a),
      a,
      a1,
      a1.clone().lerp(b1, 0.25),
      a1.clone().lerp(b1, 0.5),
      a1.clone().lerp(b1, 0.75),
      b1,
      b,
      b.clone().sub(b1).add(b),
    ],
    false,
    'centripetal',
  );
  // Drop the phantom end points used to set the exit tangents.
  const dense = [];
  const segments = curve.points.length - 1;
  for (let i = 0; i <= 600; i++) {
    const p = curve.getPoint((1 + ((segments - 2) * i) / 600) / segments);
    dense.push(p);
  }
  const dist = [0];
  for (let i = 1; i < dense.length; i++) dist.push(dist[i - 1] + dense[i].distanceTo(dense[i - 1]));
  const total = dist[dist.length - 1];
  const plan = [];
  let seg = 1;
  for (let i = 0; i <= n; i++) {
    const d = (total * i) / n;
    while (seg < dist.length - 1 && dist[seg] < d) seg += 1;
    const t = (d - dist[seg - 1]) / (dist[seg] - dist[seg - 1] || 1);
    plan.push({
      x: dense[seg - 1].x + (dense[seg].x - dense[seg - 1].x) * t,
      z: dense[seg - 1].z + (dense[seg].z - dense[seg - 1].z) * t,
    });
  }
  return plan;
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
  const plan = spanPlan(start, end, n);

  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const { x, z } = plan[i];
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
  for (let pass = 0; pass < 8; pass++) {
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
    _tangent.subVectors(next, prev).setY(0).normalize();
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

function addEndPosts(group, points, half, postMat) {
  const postGeo = new THREE.BoxGeometry(0.08, BRIDGE.postHeight + 0.3, 0.08);
  for (const index of [0, points.length - 1]) {
    const prev = points[Math.max(0, index - 1)];
    const next = points[Math.min(points.length - 1, index + 1)];
    _tangent.subVectors(next, prev).setY(0).normalize();
    _side.crossVectors(_up, _tangent).normalize();
    if (_side.lengthSq() < 1e-8) _side.set(1, 0, 0);
    for (const sign of [-1, 1]) {
      const post = new THREE.Mesh(postGeo, postMat);
      post.position.copy(points[index]).addScaledVector(_side, sign * half);
      post.position.y += BRIDGE.postHeight / 2 - 0.1;
      post.castShadow = true;
      post.receiveShadow = true;
      group.add(post);
    }
  }
}

/** Vertical ropes from each hand rail down to the deck edge on the same side. */
function addHangers(group, deckPoints, sides, hangerMat) {
  const deckDist = cumulativeDistances(deckPoints);
  const total = deckDist[deckDist.length - 1];
  const count = Math.max(0, Math.floor((total - 1.6) / BRIDGE.hangerEvery) + 1);
  const radius = BRIDGE.ropeRadius * 0.5;
  const hangerGeo = new THREE.CylinderGeometry(radius, radius, 1, 5);
  const mesh = new THREE.InstancedMesh(hangerGeo, hangerMat, count * sides.length);
  mesh.name = 'bridge-hangers';
  const up = new THREE.Vector3(0, 1, 0);
  const edge = new THREE.Vector3();
  const rail = new THREE.Vector3();
  const dir = new THREE.Vector3();

  let n = 0;
  let seg = 1;
  for (let i = 0; i < count; i++) {
    const dist = 0.8 + i * BRIDGE.hangerEvery;
    while (seg < deckDist.length - 1 && deckDist[seg] < dist) seg += 1;
    const t = (dist - deckDist[seg - 1]) / (deckDist[seg] - deckDist[seg - 1] || 1);
    for (const side of sides) {
      edge.lerpVectors(side.edge[seg - 1], side.edge[seg], t);
      rail.lerpVectors(side.rail[seg - 1], side.rail[seg], t);
      dir.subVectors(rail, edge);
      const len = dir.length();
      _dummy.position.addVectors(edge, rail).multiplyScalar(0.5);
      _dummy.quaternion.setFromUnitVectors(up, dir.normalize());
      _dummy.scale.set(1, len, 1);
      _dummy.updateMatrix();
      mesh.setMatrixAt(n++, _dummy.matrix);
    }
  }
  _dummy.scale.set(1, 1, 1);
  _dummy.quaternion.identity();
  mesh.instanceMatrix.needsUpdate = true;
  group.add(mesh);
}

function createSpanMesh(points) {
  const group = new THREE.Group();
  group.name = 'rope-bridge';
  const wood = new THREE.MeshLambertMaterial({ color: BRIDGE.woodColor });
  const rope = new THREE.MeshLambertMaterial({ color: BRIDGE.ropeColor });
  const hangerMat = new THREE.MeshLambertMaterial({ color: BRIDGE.hangerColor });
  const postMat = new THREE.MeshLambertMaterial({ color: BRIDGE.postColor });
  const distances = cumulativeDistances(points);
  const half = BRIDGE.width / 2;
  const sides = [-half, half].map((lateral) => ({
    rail: handRopePoints(points, lateral),
    edge: offsetCurve(points, lateral).map((p) => p.setY(p.y + 0.02)),
  }));

  addPlanks(group, points, distances, wood);
  addEndPosts(group, points, half, postMat);
  for (const side of sides) {
    addRope(group, side.rail, rope);
    addRope(group, side.edge, rope);
  }
  addHangers(group, points, sides, hangerMat);
  return group;
}

/**
 * Rope bridges between every pair of stands.
 * `stands` need `{ x, z, yaw, deckY }`. Returns the scene group plus centreline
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

/**
 * Snap a proposed x/z onto a stand deck or rope-bridge walkway.
 * Returns null when the point is off the walkable network.
 */
export function closestWalkable(stands, bridges, x, z) {
  const half = STAND.platformSize / 2 + 0.06;
  for (const stand of stands) {
    const local = toStandLocal(stand, x - stand.x, z - stand.z);
    if (Math.abs(local.x) <= half && Math.abs(local.z) <= half) {
      return {
        x,
        z,
        y: stand.deckY,
        standIndex: stand.index,
        onBridge: false,
      };
    }
  }

  let best = null;
  for (const span of bridges) {
    const pts = span.points;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const hit = closestOnSegmentXZ(a.x, a.z, b.x, b.z, x, z);
      if (!best || hit.dist < best.dist) {
        best = {
          dist: hit.dist,
          x: hit.x,
          z: hit.z,
          y: a.y + (b.y - a.y) * hit.t,
          standIndex: hit.t < 0.5 ? span.a : span.b,
        };
      }
    }
  }

  if (!best) return null;

  // Mid-span stays narrow. Near a tower the walkway widens so a hunter
  // stepping off the open rail can still catch the bridge mouth.
  let endDist = Infinity;
  for (const span of bridges) {
    const first = span.points[0];
    const last = span.points[span.points.length - 1];
    endDist = Math.min(endDist, Math.hypot(x - first.x, z - first.z), Math.hypot(x - last.x, z - last.z));
  }
  const maxDist = endDist < 1.8 ? 1.45 : BRIDGE.walkHalfWidth + 0.2;
  if (best.dist > maxDist) return null;
  return {
    x: best.x,
    z: best.z,
    y: best.y,
    standIndex: best.standIndex,
    onBridge: true,
  };
}
