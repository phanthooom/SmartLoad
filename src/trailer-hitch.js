import * as THREE from 'three';

/** z=0 — задние двери, z=sz — седло/тягач. Короткие кузова: оси сзади, не под кабиной. */
export function trailerLayout(sz) {
  const kingpinZ = Math.max(sz - 0.3, 0.8);
  let axleZs;
  if (sz < 4.2) {
    axleZs = [Math.min(1.05, Math.max(0.75, sz * 0.32))];
  } else if (sz < 9) {
    axleZs = [1.15, 2.5];
  } else {
    axleZs = [1.5, 2.9, 4.3];
  }

  const minGap = sz < 9 ? 1.85 : 1.4;
  const maxAxleZ = kingpinZ - minGap;
  const overflow = axleZs[axleZs.length - 1] - maxAxleZ;
  if (overflow > 0) {
    axleZs = axleZs.map((z) => z - overflow);
    if (axleZs[0] < 0.7) {
      const bump = 0.7 - axleZs[0];
      axleZs = axleZs.map((z) => z + bump);
      while (axleZs.length > 1 && axleZs[axleZs.length - 1] > maxAxleZ) axleZs.pop();
    }
  }

  const axleCenterZ = axleZs.reduce((s, z) => s + z, 0) / axleZs.length;
  let landingZ = kingpinZ - 1.65;
  if (landingZ < axleZs[axleZs.length - 1] + 0.7) landingZ = null;
  return { axleZs, axleCenterZ, kingpinZ, landingZ };
}

export function trailerAxleZ(scene, sz) {
  if (scene?.trailerAxleCenterZ != null) return scene.trailerAxleCenterZ;
  return trailerLayout(sz).axleCenterZ;
}

export function stepCoupledTrailer(scene, hitchPos, L, sx, sz, dt) {
  const axleZ = trailerAxleZ(scene, sz);
  if (!scene.trailerAxlesWorldPos) {
    scene.trailerAxlesWorldPos = new THREE.Vector3(sx / 2, -1.25, axleZ)
      .applyAxisAngle(new THREE.Vector3(0, 1, 0), scene.containerGroup.rotation.y)
      .add(scene.containerGroup.position);
  }

  if (!scene._prevHitchPos) scene._prevHitchPos = hitchPos.clone();
  const hitchDelta = new THREE.Vector3(
    hitchPos.x - scene._prevHitchPos.x,
    0,
    hitchPos.z - scene._prevHitchPos.z
  );
  scene._prevHitchPos.copy(hitchPos);

  const hy = scene.containerGroup.rotation.y;
  const tHead = new THREE.Vector3(Math.sin(hy), 0, Math.cos(hy));
  const tRight = new THREE.Vector3(-Math.cos(hy), 0, Math.sin(hy));
  scene.trailerAxlesWorldPos.addScaledVector(tHead, hitchDelta.dot(tHead));
  if (scene.isDrifting) {
    scene.trailerAxlesWorldPos.addScaledVector(tRight, hitchDelta.dot(tRight) * 0.28);
  }

  const toHitch = new THREE.Vector3(
    hitchPos.x - scene.trailerAxlesWorldPos.x,
    0,
    hitchPos.z - scene.trailerAxlesWorldPos.z
  );
  if (toHitch.lengthSq() < 1e-8) toHitch.copy(tHead);
  else toHitch.normalize();
  scene.trailerAxlesWorldPos.set(
    hitchPos.x - toHitch.x * L,
    -1,
    hitchPos.z - toHitch.z * L
  );

  poseTrailerOnHitch(scene, hitchPos, L, sx, sz);
  return resolveCoupledCabTrailerOverlap(scene, hitchPos, L, sx, sz, dt);
}

export function poseTrailerOnHitch(scene, hitchPos, L, sx, sz) {
  const finalDir = new THREE.Vector3().subVectors(hitchPos, scene.trailerAxlesWorldPos);
  finalDir.y = 0;
  if (finalDir.lengthSq() < 1e-8) finalDir.set(Math.sin(scene.vehicleAngle), 0, Math.cos(scene.vehicleAngle));
  else finalDir.normalize();

  scene.trailerAxlesWorldPos.copy(hitchPos);
  scene.trailerAxlesWorldPos.y = -1.0;
  scene.trailerAxlesWorldPos.sub(finalDir.multiplyScalar(L));

  const trailerAngle = Math.atan2(finalDir.x, finalDir.z);
  const R_localAxles = new THREE.Vector3(sx / 2, -1.25, trailerAxleZ(scene, sz))
    .applyAxisAngle(new THREE.Vector3(0, 1, 0), trailerAngle);
  scene.containerGroup.rotation.order = 'YXZ';
  scene.containerGroup.rotation.x = 0;
  scene.containerGroup.rotation.y = trailerAngle;
  scene.containerGroup.rotation.z = 0;
  scene.containerGroup.position.copy(scene.trailerAxlesWorldPos).sub(R_localAxles);
}

export function setTrailerArticulation(scene, hitchPos, L, sx, sz, artAngle) {
  const dir = new THREE.Vector3(Math.sin(artAngle), 0, Math.cos(artAngle));
  scene.trailerAxlesWorldPos.copy(hitchPos);
  scene.trailerAxlesWorldPos.y = -1.0;
  scene.trailerAxlesWorldPos.sub(dir.multiplyScalar(L));
  poseTrailerOnHitch(scene, hitchPos, L, sx, sz);
}

function cabPointWorld(scene, lx, lz) {
  const yaw = scene.vehicleAngle;
  return {
    x: scene.truckCabin.position.x + lx * Math.cos(yaw) + lz * Math.sin(yaw),
    z: scene.truckCabin.position.z - lx * Math.sin(yaw) + lz * Math.cos(yaw),
  };
}

function trailPointWorld(scene, lx, lz) {
  const yaw = scene.containerGroup.rotation.y;
  return {
    x: scene.containerGroup.position.x + lx * Math.cos(yaw) + lz * Math.sin(yaw),
    z: scene.containerGroup.position.z - lx * Math.sin(yaw) + lz * Math.cos(yaw),
  };
}

function worldToYawLocal(wx, wz, originX, originZ, yaw) {
  const dx = wx - originX;
  const dz = wz - originZ;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return { x: dx * c - dz * s, z: dx * s + dz * c };
}

function coupledCabTrailerOverlaps(scene, sx, sz) {
  if (!scene.truckCabin || !scene.containerGroup) return false;
  const cabX = scene.truckCabin.position.x;
  const cabZ = scene.truckCabin.position.z;
  const trailX = scene.containerGroup.position.x;
  const trailZ = scene.containerGroup.position.z;
  const cabYaw = scene.vehicleAngle;
  const trailYaw = scene.containerGroup.rotation.y;
  const margin = 0.05;

  const cabinPts = [
    [1.22, 2.85], [-1.22, 2.85],
    [1.22, 1.15], [-1.22, 1.15],
    [1.18, 0.15], [-1.18, 0.15],
    [1.15, -0.45], [-1.15, -0.45],
  ];
  for (const [lx, lz] of cabinPts) {
    const w = cabPointWorld(scene, lx, lz);
    const t = worldToYawLocal(w.x, w.z, trailX, trailZ, trailYaw);
    if (t.x > -margin && t.x < sx + margin && t.z > -margin && t.z < sz + margin) {
      if (t.z > sz - 0.55 && t.x > 0.35 && t.x < sx - 0.35) continue;
      return true;
    }
  }

  const cabHalfW = 1.26;
  const cabZMin = -0.52;
  const cabZMax = 3.12;
  const trailerPts = [
    [0.06, sz - 0.06], [sx - 0.06, sz - 0.06],
    [0.06, sz - 0.9], [sx - 0.06, sz - 0.9],
    [0.06, sz - 1.8], [sx - 0.06, sz - 1.8],
    [0.06, sz - 2.6], [sx - 0.06, sz - 2.6],
  ];
  for (const [lx, lz] of trailerPts) {
    const w = trailPointWorld(scene, lx, lz);
    const c = worldToYawLocal(w.x, w.z, cabX, cabZ, cabYaw);
    if (c.x > -cabHalfW && c.x < cabHalfW && c.z > cabZMin && c.z < cabZMax) return true;
  }
  return false;
}

export function resolveCoupledCabTrailerOverlap(scene, hitchPos, L, sx, sz, dt) {
  const MAX_ART = 0.95;
  let art = scene.containerGroup.rotation.y;
  let diff = Math.atan2(Math.sin(art - scene.vehicleAngle), Math.cos(art - scene.vehicleAngle));
  const startDiff = diff;
  const clamped = THREE.MathUtils.clamp(diff, -MAX_ART, MAX_ART);
  if (clamped !== diff) {
    setTrailerArticulation(scene, hitchPos, L, sx, sz, scene.vehicleAngle + clamped);
    diff = clamped;
  }

  if (scene.isDrifting || Math.abs(diff) < 0.72) return Math.abs(startDiff - diff);

  let hit = coupledCabTrailerOverlaps(scene, sx, sz);
  if (!hit) return Math.abs(startDiff - diff);

  const step = Math.max(0.01, 0.55 * dt);
  for (let i = 0; i < 6 && hit; i++) {
    if (Math.abs(diff) < 0.06) break;
    diff -= Math.sign(diff) * step;
    setTrailerArticulation(scene, hitchPos, L, sx, sz, scene.vehicleAngle + diff);
    hit = coupledCabTrailerOverlaps(scene, sx, sz);
  }
  return Math.abs(startDiff - diff);
}
