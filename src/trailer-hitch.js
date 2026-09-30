import * as THREE from 'three';

/** z=0 — задние двери, z=sz — перед кузова. Короткие кузова: шея, чтобы оси не лезли под тягач. */
export function trailerLayout(sz) {
  const neck = sz < 9 ? 1.7 : 0;
  const kingpinZ = sz + neck - 0.3;
  let axleZs;
  if (sz < 4.2) {
    axleZs = [Math.max(0.9, Math.min(1.15, sz * 0.28))];
  } else if (sz < 9) {
    axleZs = [1.05, 2.4];
  } else {
    axleZs = [1.5, 2.9, 4.3];
  }

  const truckRearZ = kingpinZ - 0.82;
  const maxAxleZ = truckRearZ - 1.6;
  while (axleZs.length > 1 && axleZs[axleZs.length - 1] > maxAxleZ) axleZs.pop();
  if (axleZs[0] > maxAxleZ) axleZs[0] = Math.max(0.3, Math.min(0.85, maxAxleZ));

  const axleCenterZ = axleZs.reduce((s, z) => s + z, 0) / axleZs.length;
  let landingZ = kingpinZ - 1.65;
  if (landingZ < axleZs[axleZs.length - 1] + 0.7) landingZ = null;
  return { axleZs, axleCenterZ, kingpinZ, landingZ, neck };
}

export function trailerAxleZ(scene, sz) {
  if (scene?.trailerAxleCenterZ != null) return scene.trailerAxleCenterZ;
  return trailerLayout(sz).axleCenterZ;
}

export function trailerKingpinZ(scene, sz) {
  if (scene?.trailerLayoutData?.kingpinZ != null) return scene.trailerLayoutData.kingpinZ;
  return trailerLayout(sz).kingpinZ;
}

export function trailerHitchLength(scene, sz) {
  const kingpinZ = trailerKingpinZ(scene, sz);
  const axleZ = trailerAxleZ(scene, sz);
  return Math.max(1.2, kingpinZ - axleZ);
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
  // Прицеп катится по своей колее: только продольная составляющая движения седла.
  // Боковой сдвиг седла НЕ тащит оси — так растёт угол складывания (джекнайф).
  scene.trailerAxlesWorldPos.addScaledVector(tHead, hitchDelta.dot(tHead));
  // Чуть скользит только при сильном дрифте (мокрый лёд), иначе оси держат.
  if (scene.isDrifting) {
    const tRight = new THREE.Vector3(-Math.cos(hy), 0, Math.sin(hy));
    scene.trailerAxlesWorldPos.addScaledVector(tRight, hitchDelta.dot(tRight) * 0.08);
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

function chassisLength(scene, sz) {
  return trailerKingpinZ(scene, sz);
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
  const zEnd = chassisLength(scene, sz);
  const hitchZ = zEnd;

  const cabinPts = [
    [1.22, 2.85], [-1.22, 2.85],
    [1.22, 1.15], [-1.22, 1.15],
    [1.18, 0.15], [-1.18, 0.15],
    [1.15, -0.45], [-1.15, -0.45],
  ];
  for (const [lx, lz] of cabinPts) {
    const w = cabPointWorld(scene, lx, lz);
    const t = worldToYawLocal(w.x, w.z, trailX, trailZ, trailYaw);
    if (t.x > -margin && t.x < sx + margin && t.z > -margin && t.z < zEnd + margin) {
      // Карман седла у шкворня — не считаем пересечением
      if (t.z > hitchZ - 0.85 && t.z < hitchZ + 0.35 && t.x > sx / 2 - 0.55 && t.x < sx / 2 + 0.55) continue;
      return true;
    }
  }

  const cabHalfW = 1.26;
  const cabZMin = -0.52;
  const cabZMax = 3.12;
  const trailerPts = [
    [0.06, Math.max(0.06, zEnd - 0.06)], [sx - 0.06, Math.max(0.06, zEnd - 0.06)],
    [0.06, Math.max(0.06, zEnd - 0.9)], [sx - 0.06, Math.max(0.06, zEnd - 0.9)],
    [0.06, Math.max(0.06, sz - 0.06)], [sx - 0.06, Math.max(0.06, sz - 0.06)],
    [0.06, Math.max(0.06, sz - 1.8)], [sx - 0.06, Math.max(0.06, sz - 1.8)],
  ];
  for (const [lx, lz] of trailerPts) {
    const w = trailPointWorld(scene, lx, lz);
    const c = worldToYawLocal(w.x, w.z, cabX, cabZ, cabYaw);
    if (c.x > -cabHalfW && c.x < cabHalfW && c.z > cabZMin && c.z < cabZMax) return true;
  }
  return false;
}

export function resolveCoupledCabTrailerOverlap(scene, hitchPos, L, sx, sz, dt) {
  // В дрифте/джекнайфе угол до ~66°, иначе ~54°
  const MAX_ART = scene.isDrifting ? 1.15 : 0.95;
  let art = scene.containerGroup.rotation.y;
  let diff = Math.atan2(Math.sin(art - scene.vehicleAngle), Math.cos(art - scene.vehicleAngle));
  const startDiff = diff;
  const clamped = THREE.MathUtils.clamp(diff, -MAX_ART, MAX_ART);
  if (clamped !== diff) {
    setTrailerArticulation(scene, hitchPos, L, sx, sz, scene.vehicleAngle + clamped);
    diff = clamped;
  }

  // В дрифте тоже выталкиваем — иначе кабина клиппится в кузов
  if (!scene.isDrifting && Math.abs(diff) < 0.72) return Math.abs(startDiff - diff);

  let hit = coupledCabTrailerOverlaps(scene, sx, sz);
  if (!hit) return Math.abs(startDiff - diff);

  const step = Math.max(0.01, (scene.isDrifting ? 0.75 : 0.55) * dt);
  const iters = scene.isDrifting ? 8 : 6;
  for (let i = 0; i < iters && hit; i++) {
    if (Math.abs(diff) < 0.06) break;
    diff -= Math.sign(diff) * step;
    setTrailerArticulation(scene, hitchPos, L, sx, sz, scene.vehicleAngle + diff);
    hit = coupledCabTrailerOverlaps(scene, sx, sz);
  }
  return Math.abs(startDiff - diff);
}
