// Parity golden for Lain's avatar motion (docs/PLAN-3d-widget.md, phase 1).
//
//   npx tsx tests/avatar-golden.ts
//
// Runs the app's own idle.ts and face.ts on the real lain.glb through a scripted 12 s timeline
// (idle → listening → thinking → speaking → idle → error → idle) with a seeded random, and writes
// every driven bone's local rotation and position. The native port (modules/lain-ai/android
// .../avatar) replays the same timeline in a JVM unit test (AvatarParityTest) and must match.
import { readFileSync, writeFileSync } from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { jawRig, lipRig, smoothMouth } from '../src/features/lain/face';
import { createIdle, type IdleState } from '../src/features/lain/idle';

const OUT = 'modules/lain-ai/android/src/test/resources/avatar-golden.json';

/** mulberry32: small, and easy to port exactly (avatar/Rng.kt). */
export function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The scripted timeline; AvatarParityTest has the same table. */
export function stateAt(t: number): IdleState {
  if (t < 2) return 'idle';
  if (t < 4.5) return 'listening';
  if (t < 6) return 'thinking';
  if (t < 9.5) return 'speaking';
  if (t < 10.5) return 'idle';
  if (t < 11.2) return 'error';
  return 'idle';
}
const heardOpen = (t: number) => (stateAt(t) === 'speaking' ? Math.max(0, Math.min(1, 0.5 + 0.5 * Math.sin(t * 9))) : 0);
const heardShape = (t: number) => (stateAt(t) === 'speaking' ? Math.sin(t * 3.1) : 0);

const BONES = ['上半身', '上半身2', '首', '頭', '両目', '上瞼.L', '上瞼.R', '肩.L', '肩.R', '腕.L', '腕.R', 'ひじ.L', 'ひじ.R', '手首.L', '手首.R',
  '下顎', '上唇.L', '上唇.R', '中上唇', '下唇.L', '下唇.R', '中下唇'];

async function main() {
  const bytes = readFileSync('assets/models/lain.glb');
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const gltf = await new Promise<any>((resolve, reject) => new GLTFLoader().parse(buffer, '', resolve, reject));
  const model = gltf.scene as THREE.Group;
  model.updateWorldMatrix(true, true);

  const idle = createIdle(model, seeded(20261121));
  const openJaw = jawRig(model);
  const shapeLips = lipRig(model);
  if (!openJaw || !shapeLips) throw new Error('jaw or lip rig missing');

  const dt = 1 / 60;
  let mouthOpen = 0;
  let lipShape = 0;
  const frames: Array<{ t: number; bones: Record<string, number[]> }> = [];
  for (let frame = 0; frame <= 720; frame++) {
    const t = frame * dt;
    mouthOpen = smoothMouth.open(mouthOpen, heardOpen(t));
    openJaw(mouthOpen);
    lipShape = smoothMouth.shape(lipShape, heardShape(t));
    shapeLips(mouthOpen, lipShape);
    idle.update(t, stateAt(t), mouthOpen);
    if (frame % 6 !== 0) continue;
    const bones: Record<string, number[]> = {};
    for (const name of BONES) {
      const o = model.getObjectByName(name.replace(/\./g, ''));
      if (!o) throw new Error(`no bone ${name}`);
      bones[name] = [o.quaternion.x, o.quaternion.y, o.quaternion.z, o.quaternion.w, o.position.x, o.position.y, o.position.z];
    }
    frames.push({ t, bones });
  }
  writeFileSync(OUT, JSON.stringify({ seed: 20261121, dt, frames }));
  console.log(`wrote ${frames.length} frames × ${BONES.length} bones to ${OUT}`);
}

main().catch((error) => { console.error(error); process.exit(1); });
