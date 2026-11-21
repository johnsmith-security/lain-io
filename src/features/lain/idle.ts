// Procedural body language for Lain's model (it ships with no animation clips): breathing, a slow
// weight shift, relaxed arms, eyes that glance around with the head following, and blinking.
// Her state changes it: she looks at you while listening or speaking, and up and aside while thinking.
// On top of that, short restrained reactions play when the conversation moves on (see REACTIONS):
// noticing you start to talk, small "mm-hm" nods while listening, a "got it" nod before thinking,
// a breath before answering, a closing nod and settle after a reply, a tiny head shake on an error.
//
// Every rotation is given in the model's own axes, measured on lain.glb (she faces +Z):
//   X pitch: + tips forward / looks down        Y yaw: + turns to her left
//   Z roll : + raises her left arm (.L), lowers her right arm (.R)
// The MMD rig's bone axes are rotated, so each bone converts these into its parent's frame.
import * as THREE from 'three';
import RIG from '../../../assets/avatar/rig.json';

export type IdleState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'error';

type Bone = { set: (x: number, y: number, z: number) => void };

/** A bone posed as rest × (rotation about model axes, expressed in the parent's rest frame). */
function bone(model: THREE.Object3D, name: string): Bone | null {
  // three.js strips "." from node names: 腕.L → 腕L.
  const object = model.getObjectByName(name.replace(/\./g, ''));
  if (!object?.parent) return null;
  model.updateWorldMatrix(true, true);
  const rest = object.quaternion.clone();
  const toParent = model.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(object.parent.getWorldQuaternion(new THREE.Quaternion()));
  const fromParent = toParent.clone().invert();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');
  const turn = new THREE.Quaternion();
  return {
    set(x, y, z) {
      turn.setFromEuler(euler.set(x, y, z));
      object.quaternion.copy(fromParent).multiply(turn).multiply(toParent).multiply(rest);
    },
  };
}

const TAU = Math.PI * 2;
/** Frame-rate independent approach toward a target at `rate` per second. */
const ease = (current: number, target: number, rate: number, dt: number) => current + (target - current) * (1 - Math.exp(-rate * dt));

/** A one-shot reaction: offsets added on top of the idle pose, shaped by a 0→1→0 envelope. */
type Pose = { headPitch?: number; headYaw?: number; headRoll?: number; lean?: number; lid?: number; breath?: number };
type Reaction = { pose: Pose; duration: number; shape?: (p: number) => number };
type Playing = Reaction & { start: number };

const swell = (p: number) => Math.sin(Math.PI * p) ** 2;                 // smooth rise and fall
const shake = (p: number) => Math.sin(p * Math.PI * 4) * Math.sin(Math.PI * p);  // two small side-to-side swings

// Angles are radians in model space (see top): headPitch + looks down, lean + tips toward the viewer,
// lid + lowers the upper eyelids (− opens them a touch wider). The numbers live in rig.json, shared
// with the native renderer:
//   notice: you start talking · mmhm: small listening nod · gotIt: before she thinks
//   breathIn: about to answer · closing: reply finished · unsure: something failed
const SHAPES: Record<string, (p: number) => number> = { shake };
type ReactionName = keyof typeof RIG.reactions;
const REACTIONS = Object.fromEntries(
  (Object.entries(RIG.reactions) as Array<[ReactionName, { pose: Pose; duration: number; shape?: string }]>)
    .map(([name, r]) => [name, { pose: r.pose, duration: r.duration, shape: r.shape ? SHAPES[r.shape] : undefined }]),
) as Record<ReactionName, Reaction>;

const BLINK_CLOSED = RIG.idle.blinkClosed;  // eyelid angle that meets the lower lid
const ARM_REST = RIG.idle.armRest;          // lowers the arms from the export pose (20° out) to hang by her sides
const WRIST_REST = RIG.idle.wristRest;      // turns the hands in to follow the forearm
const ELBOW_REST = RIG.idle.elbowRest;      // a slight, relaxed bend

/** `random` is Math.random in the app; the parity test (tests/avatar-golden.ts) passes a seeded one. */
export function createIdle(model: THREE.Object3D, random: () => number = Math.random) {
  const rand = (lo: number, hi: number) => lo + random() * (hi - lo);
  const spine = bone(model, '上半身');
  const chest = bone(model, '上半身2');
  const neck = bone(model, '首');
  const head = bone(model, '頭');
  const eyes = bone(model, '両目');
  const lids = [bone(model, '上瞼.L'), bone(model, '上瞼.R')];
  const shoulders = [bone(model, '肩.L'), bone(model, '肩.R')];
  const arms = [bone(model, '腕.L'), bone(model, '腕.R')];
  const elbows = [bone(model, 'ひじ.L'), bone(model, 'ひじ.R')];
  const wrists = [bone(model, '手首.L'), bone(model, '手首.R')];
  const found = [spine, chest, neck, head, eyes, ...lids, ...arms].filter(Boolean).length;
  if (found < 9) console.warn(`[Lain idle] only ${found}/9 bones found; some idle motion is off.`);

  // Gaze: where she means to look; eyes get there fast, the head follows slowly.
  const gaze = { yaw: 0, pitch: 0, nextAt: rand(1.5, 3) };
  const look = { headYaw: 0, headPitch: 0, eyeYaw: 0, eyePitch: 0 };
  const tilt = { roll: 0 };
  const blink = { startAt: rand(1, 3), double: false };
  const thinkSide = random() < 0.5 ? -1 : 1;
  let last = -1;
  let previous: IdleState = 'idle';
  const playing: Playing[] = [];
  let nextNod = 0;
  const react = (t: number, r: Reaction, delay = 0) => playing.push({ ...r, start: t + delay });
  /** Look at the user now and hold it for `hold` seconds before the usual glances resume. */
  const lookAtYou = (t: number, hold: number) => { gaze.yaw = rand(-0.02, 0.02); gaze.pitch = 0; gaze.nextAt = t + hold; };

  function onStateChange(t: number, from: IdleState, to: IdleState) {
    if (to === 'listening') {
      react(t, REACTIONS.notice);
      lookAtYou(t, 2.5);
      nextNod = t + rand(2, 3.5);
    } else if (to === 'thinking') {
      react(t, REACTIONS.gotIt);
      lookAtYou(t, 0.6);                       // a glance at you, then off to think (pickGaze)
    } else if (to === 'speaking') {
      react(t, REACTIONS.breathIn);
      lookAtYou(t, 1.4);
    } else if (to === 'error') {
      react(t, REACTIONS.unsure);
      gaze.yaw = rand(-0.06, 0.06); gaze.pitch = 0.08; gaze.nextAt = t + 1.5;
    } else if (to === 'idle' && from === 'speaking') {
      react(t, REACTIONS.closing, 0.15);
      blink.startAt = t + 0.35; blink.double = false;   // the slow blink rides on the closing nod
      lookAtYou(t, 1.8);
    }
  }

  /** Sum of every reaction playing at `t`; finished ones are dropped. */
  function reactionPose(t: number): Required<Pose> {
    const sum = { headPitch: 0, headYaw: 0, headRoll: 0, lean: 0, lid: 0, breath: 0 };
    for (let i = playing.length - 1; i >= 0; i -= 1) {
      const r = playing[i];
      const p = (t - r.start) / r.duration;
      if (p >= 1) { playing.splice(i, 1); continue; }
      if (p < 0) continue;
      const k = (r.shape ?? swell)(p);
      for (const key of Object.keys(r.pose) as (keyof Pose)[]) sum[key] += (r.pose[key] ?? 0) * k;
    }
    return sum;
  }

  function pickGaze(t: number, state: IdleState) {
    if (state === 'listening' || state === 'speaking') {
      // Mostly at you, with a brief look away now and then.
      const away = random() < (state === 'speaking' ? 0.3 : 0.15);
      gaze.yaw = away ? rand(-0.18, 0.18) : rand(-0.03, 0.03);
      gaze.pitch = away ? rand(-0.03, 0.06) : rand(-0.02, 0.02);
      gaze.nextAt = t + (away ? rand(0.8, 1.6) : rand(2, 4));
    } else if (state === 'thinking') {
      gaze.yaw = thinkSide * rand(0.18, 0.3);
      gaze.pitch = rand(-0.14, -0.08);
      gaze.nextAt = t + rand(1.5, 3);
    } else {
      // Idle: at you about half the time, otherwise around the room.
      const atYou = random() < 0.45;
      gaze.yaw = atYou ? rand(-0.04, 0.04) : rand(-0.38, 0.38);
      gaze.pitch = atYou ? rand(-0.02, 0.02) : rand(-0.05, 0.1);
      gaze.nextAt = t + rand(1.8, 5.5);
    }
    // People often blink when their eyes jump.
    if (random() < 0.35 && t > blink.startAt + 0.4) { blink.startAt = t + 0.02; blink.double = false; }
  }

  /** Eyelid closure 0–1 for a blink that started `s` seconds ago (fast close, slower open). */
  function lidAt(s: number): number {
    if (s < 0) return 0;
    if (s < 0.06) return s / 0.06;
    if (s < 0.08) return 1;
    if (s < 0.2) return 1 - (s - 0.08) / 0.12;
    return 0;
  }

  return {
    /** `t` in seconds; `mouth` 0–1 (how open her jaw is right now). */
    update(t: number, state: IdleState, mouth: number) {
      const dt = last < 0 ? 1 / 60 : Math.min(0.1, t - last);
      last = t;
      if (state !== previous) { onStateChange(t, previous, state); previous = state; }
      if (state === 'listening' && t >= nextNod) { react(t, REACTIONS.mmhm); nextNod = t + rand(2.5, 5); }
      const rx = reactionPose(t);

      // Breathing (about 14 breaths a minute) and a slow weight shift.
      const breath = Math.sin((t * TAU) / 4.3);
      const inhale = (breath + 1) / 2;
      const sway = Math.sin((t * TAU) / 7.7) + 0.35 * Math.sin((t * TAU) / 3.3 + 1.1);
      const turn = Math.sin((t * TAU) / 12.5);
      spine?.set(0.006 * breath + rx.lean, 0.018 * turn, 0.011 * sway);
      chest?.set(-0.012 * breath - 0.02 * rx.breath, 0.008 * turn, 0.004 * sway);
      shoulders[0]?.set(0, 0, 0.012 * inhale + 0.02 * rx.breath);
      shoulders[1]?.set(0, 0, -0.012 * inhale - 0.02 * rx.breath);

      // Gaze and head.
      if (t >= gaze.nextAt) pickGaze(t, state);
      look.eyeYaw = ease(look.eyeYaw, gaze.yaw - look.headYaw, 22, dt);
      look.eyePitch = ease(look.eyePitch, gaze.pitch - look.headPitch, 22, dt);
      look.headYaw = ease(look.headYaw, gaze.yaw * 0.8, 2.4, dt);
      look.headPitch = ease(look.headPitch, gaze.pitch * 0.8, 2.4, dt);
      tilt.roll = ease(tilt.roll, state === 'listening' ? -0.1 : state === 'thinking' ? 0.08 : 0, 3, dt);
      const nod = state === 'speaking' ? mouth * 0.035 + Math.sin(t * 1.8) * 0.02 : 0;
      const level = -0.6 * 0.011 * sway;                 // keep her head near level as her body sways
      neck?.set(look.headPitch * 0.4, look.headYaw * 0.4, tilt.roll * 0.4 + level);
      head?.set(look.headPitch * 0.6 + nod + rx.headPitch, look.headYaw * 0.6 + rx.headYaw, tilt.roll * 0.6 + level + rx.headRoll);
      eyes?.set(
        THREE.MathUtils.clamp(look.eyePitch, -0.12, 0.12),
        THREE.MathUtils.clamp(look.eyeYaw, -0.25, 0.25),
        0,
      );

      // Blinking every 2–6 s, sometimes twice; less while thinking.
      let closed = lidAt(t - blink.startAt);
      if (blink.double) closed = Math.max(closed, lidAt(t - blink.startAt - 0.24));
      if (t > blink.startAt + (blink.double ? 0.5 : 0.25)) {
        blink.startAt = Math.max(blink.startAt, t + (state === 'thinking' ? rand(3.5, 7) : rand(2, 6)));
        blink.double = random() < 0.15;
      }
      // Eyelids follow the eyes a little when she looks down.
      // Thinking narrows her eyes a little; reactions widen or soften them.
      const squint = state === 'thinking' ? 0.1 : 0;
      const lid = Math.min(BLINK_CLOSED, BLINK_CLOSED * closed + Math.max(0, look.eyePitch + look.headPitch) * 0.6 + squint + rx.lid);
      lids[0]?.set(lid, 0, 0);
      lids[1]?.set(lid, 0, 0);

      // Arms hang relaxed, move with each breath, and gesture a little while she speaks.
      const talk = state === 'speaking' ? 1 : 0;
      arms[0]?.set(talk * 0.05 * Math.sin(t * 2.1), 0, -ARM_REST + 0.01 * inhale + talk * 0.02 * Math.sin(t * 1.7));
      arms[1]?.set(talk * 0.05 * Math.sin(t * 2.1 + 1.3), 0, ARM_REST - 0.01 * inhale - talk * 0.02 * Math.sin(t * 1.7 + 0.8));
      elbows[0]?.set(ELBOW_REST - talk * 0.08 * (0.5 + 0.5 * Math.sin(t * 2.3)), 0, 0);
      elbows[1]?.set(ELBOW_REST - talk * 0.08 * (0.5 + 0.5 * Math.sin(t * 2.3 + 1.7)), 0, 0);
      wrists[0]?.set(0, 0, -WRIST_REST);
      wrists[1]?.set(0, 0, WRIST_REST);
    },
  };
}
