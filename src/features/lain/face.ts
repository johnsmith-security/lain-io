// Lain's mouth on the rig: the jaw hinge and the six lip bones (the model has no visemes), plus the
// per-frame smoothing of the voice's mouth track. Shared by AvatarScene and the parity test
// (tests/avatar-golden.ts); the native renderer ports the same code (avatar/Face.kt).
import * as THREE from 'three';
import RIG from '../../../assets/avatar/rig.json';

/** Per frame at 60 fps: opens quickly on a syllable, closes a little slower; the shape eases. */
export const smoothMouth = {
  open: (current: number, target: number) => current + (target - current) * (target > current ? RIG.mouthSmoothing.open : RIG.mouthSmoothing.close),
  shape: (current: number, target: number) => current + (target - current) * RIG.mouthSmoothing.shape,
};

/** How far her jaw opens at full volume (radians). Lain speaks quietly: keep it small. */
const JAW_MAX = RIG.jawMax;

/**
 * Finds the jaw's hinge: the model's left-right axis, in the jaw's parent frame (the MMD rig's bone
 * axes are rotated, so it isn't simply X). The direction is whichever way moves the lower lip down.
 * Returns a function that poses the jaw open by 0–1.
 */
export function jawRig(model: THREE.Object3D): ((open: number) => void) | null {
  const jaw = model.getObjectByName('下顎');
  const lip = model.getObjectByName('中下唇') ?? jaw?.children[0];
  if (!jaw?.parent || !lip) return null;
  model.updateWorldMatrix(true, true);
  const base = jaw.quaternion.clone();
  const parentWorld = jaw.parent.getWorldQuaternion(new THREE.Quaternion());
  const hinge = new THREE.Vector3(1, 0, 0)
    .applyQuaternion(model.getWorldQuaternion(new THREE.Quaternion()))
    .applyQuaternion(parentWorld.invert())
    .normalize();
  const turn = new THREE.Quaternion();
  const pose = (angle: number) => {
    jaw.quaternion.copy(turn.setFromAxisAngle(hinge, angle)).multiply(base);
  };
  const lipHeight = (angle: number) => {
    pose(angle);
    lip.updateWorldMatrix(true, false);
    return lip.getWorldPosition(new THREE.Vector3()).y;
  };
  const direction = lipHeight(0.2) < lipHeight(-0.2) ? 1 : -1;
  pose(0);
  return (open: number) => pose(direction * open * JAW_MAX);
}

/**
 * How far her lips move for a vowel shape, in the model's own units (≈ metres; her lip bones sit
 * ±8.6 mm from the centre line). Small on purpose: she speaks softly, and the face is tiny on screen.
 */
const LIPS = RIG.lips;

/**
 * Lip shapes from the six lip bones (上唇/下唇 .L/.R and the 中 centre ones), which the model has
 * even though it has no visemes. `shape` −1 rounds them ("oo": corners in, lips forward), +1 spreads
 * them ("ee": corners out and back, upper lip up a touch). Offsets are given in model space and
 * converted once into each bone's parent frame, so they ride along with the jaw and head.
 */
export function lipRig(model: THREE.Object3D): ((open: number, shape: number) => void) | null {
  const spec = [
    { name: '上唇.L', side: 1, upper: true }, { name: '上唇.R', side: -1, upper: true }, { name: '中上唇', side: 0, upper: true },
    { name: '下唇.L', side: 1, upper: false }, { name: '下唇.R', side: -1, upper: false }, { name: '中下唇', side: 0, upper: false },
  ];
  model.updateWorldMatrix(true, true);
  const bones = spec.flatMap(({ name, side, upper }) => {
    // three.js strips "." from node names (上唇.L → 上唇L); looking up the raw name found only the
    // two centre bones, so lip shapes never ran.
    const bone = model.getObjectByName(name.replace(/\./g, ''));
    if (!bone?.parent) return [];
    const parent = bone.parent;
    const world = bone.getWorldPosition(new THREE.Vector3());
    const inModel = model.worldToLocal(world.clone());
    const restLocal = parent.worldToLocal(world.clone());
    // A model-space unit step along `axis`, expressed in the parent's frame.
    const along = (axis: THREE.Vector3) => parent.worldToLocal(model.localToWorld(inModel.clone().add(axis))).sub(restLocal);
    return [{ bone, side, upper, rest: bone.position.clone(), x: along(new THREE.Vector3(1, 0, 0)), y: along(new THREE.Vector3(0, 1, 0)), z: along(new THREE.Vector3(0, 0, 1)) }];
  });
  if (bones.length < 4) return null;
  const offset = new THREE.Vector3();
  return (open: number, shape: number) => {
    // Lips shape vowels even when nearly closed ("oo"), but less so in silence.
    const weight = Math.min(1, 0.35 + open * 1.5);
    const spread = Math.max(0, shape) * weight;
    const round = Math.max(0, -shape) * weight;
    for (const b of bones) {
      const outward = b.side * (spread * LIPS.spread - round * LIPS.round);
      const forward = (b.side ? 0.6 : 1) * round * LIPS.pucker - spread * 0.0004;
      const up = b.upper ? spread * LIPS.lift : 0;
      offset.copy(b.x).multiplyScalar(outward).addScaledVector(b.z, forward).addScaledVector(b.y, up);
      b.bone.position.copy(b.rest).add(offset);
    }
  };
}
