package expo.modules.lainai.avatar

import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin

// Port of src/features/lain/idle.ts: breathing, weight shift, gaze, blinking, the state reactions
// and the relaxed arms. Keep the two in step: tests/avatar-golden.ts writes what idle.ts does and
// AvatarParityTest checks this file against it (same seed, same order of random calls).

enum class AvatarActivity { IDLE, LISTENING, THINKING, SPEAKING, ERROR }

private const val TAU = PI * 2

/** A bone posed as rest × (rotation about model axes, expressed in the parent's rest frame). */
private class PosedBone(private val skeleton: Skeleton, private val index: Int) {
  private val rest = skeleton.rotation[index].copy4()
  private val toParent: Quat
  private val fromParent: Quat
  private val turn = Quat()

  init {
    val p = skeleton.parent[index]
    // The glTF scene root is three's `model`: its world rotation is the identity.
    toParent = if (p >= 0) skeleton.worldQuat(p) else Quat()
    fromParent = toParent.copy4().invert()
    skeleton.driven += index
  }

  fun set(x: Double, y: Double, z: Double) {
    turn.setEulerYXZ(x, y, z)
    skeleton.rotation[index].set(fromParent).multiply(turn).multiply(toParent).multiply(rest)
  }
}

private fun ease(current: Double, target: Double, rate: Double, dt: Double) = current + (target - current) * (1 - exp(-rate * dt))
private fun swell(p: Double) = sin(PI * p).pow(2)
private fun shake(p: Double) = sin(p * PI * 4) * sin(PI * p)

class Idle(skeleton: Skeleton, private val rig: RigConfig, private val random: () -> Double = Math::random) {
  private fun rand(lo: Double, hi: Double) = lo + random() * (hi - lo)
  private fun bone(s: Skeleton, name: String): PosedBone? = s.index(name).takeIf { it >= 0 }?.let { PosedBone(s, it) }

  private val spine = bone(skeleton, "上半身")
  private val chest = bone(skeleton, "上半身2")
  private val neck = bone(skeleton, "首")
  private val head = bone(skeleton, "頭")
  private val eyes = bone(skeleton, "両目")
  private val lids = listOf(bone(skeleton, "上瞼.L"), bone(skeleton, "上瞼.R"))
  private val shoulders = listOf(bone(skeleton, "肩.L"), bone(skeleton, "肩.R"))
  private val arms = listOf(bone(skeleton, "腕.L"), bone(skeleton, "腕.R"))
  private val elbows = listOf(bone(skeleton, "ひじ.L"), bone(skeleton, "ひじ.R"))
  private val wrists = listOf(bone(skeleton, "手首.L"), bone(skeleton, "手首.R"))

  private class Gaze(var yaw: Double, var pitch: Double, var nextAt: Double)
  private class Blink(var startAt: Double, var double: Boolean)
  private class Playing(val reaction: Reaction, val start: Double)

  // Same order of random() calls as idle.ts: gaze.nextAt, blink.startAt, thinkSide.
  private val gaze = Gaze(0.0, 0.0, rand(1.5, 3.0))
  private var lookHeadYaw = 0.0; private var lookHeadPitch = 0.0; private var lookEyeYaw = 0.0; private var lookEyePitch = 0.0
  private var tiltRoll = 0.0
  private val blink = Blink(rand(1.0, 3.0), false)
  private val thinkSide = if (random() < 0.5) -1 else 1
  private var last = -1.0
  private var previous = AvatarActivity.IDLE
  private val playing = ArrayList<Playing>()
  private var nextNod = 0.0

  private fun react(t: Double, name: String, delay: Double = 0.0) { playing += Playing(rig.reaction(name), t + delay) }
  private fun lookAtYou(t: Double, hold: Double) { gaze.yaw = rand(-0.02, 0.02); gaze.pitch = 0.0; gaze.nextAt = t + hold }

  private fun onStateChange(t: Double, from: AvatarActivity, to: AvatarActivity) {
    when {
      to == AvatarActivity.LISTENING -> { react(t, "notice"); lookAtYou(t, 2.5); nextNod = t + rand(2.0, 3.5) }
      to == AvatarActivity.THINKING -> { react(t, "gotIt"); lookAtYou(t, 0.6) }
      to == AvatarActivity.SPEAKING -> { react(t, "breathIn"); lookAtYou(t, 1.4) }
      to == AvatarActivity.ERROR -> { react(t, "unsure"); gaze.yaw = rand(-0.06, 0.06); gaze.pitch = 0.08; gaze.nextAt = t + 1.5 }
      to == AvatarActivity.IDLE && from == AvatarActivity.SPEAKING -> {
        react(t, "closing", 0.15)
        blink.startAt = t + 0.35; blink.double = false
        lookAtYou(t, 1.8)
      }
    }
  }

  /** Sum of every reaction playing at [t]; finished ones are dropped. */
  private fun reactionPose(t: Double): DoubleArray {
    // headPitch, headYaw, headRoll, lean, lid, breath
    val sum = DoubleArray(6)
    for (i in playing.indices.reversed()) {
      val r = playing[i]
      val p = (t - r.start) / r.reaction.duration
      if (p >= 1) { playing.removeAt(i); continue }
      if (p < 0) continue
      val k = if (r.reaction.shape == "shake") shake(p) else swell(p)
      val pose = r.reaction.pose
      sum[0] += pose.headPitch * k; sum[1] += pose.headYaw * k; sum[2] += pose.headRoll * k
      sum[3] += pose.lean * k; sum[4] += pose.lid * k; sum[5] += pose.breath * k
    }
    return sum
  }

  private fun pickGaze(t: Double, state: AvatarActivity) {
    if (state == AvatarActivity.LISTENING || state == AvatarActivity.SPEAKING) {
      val away = random() < (if (state == AvatarActivity.SPEAKING) 0.3 else 0.15)
      gaze.yaw = if (away) rand(-0.18, 0.18) else rand(-0.03, 0.03)
      gaze.pitch = if (away) rand(-0.03, 0.06) else rand(-0.02, 0.02)
      gaze.nextAt = t + if (away) rand(0.8, 1.6) else rand(2.0, 4.0)
    } else if (state == AvatarActivity.THINKING) {
      gaze.yaw = thinkSide * rand(0.18, 0.3)
      gaze.pitch = rand(-0.14, -0.08)
      gaze.nextAt = t + rand(1.5, 3.0)
    } else {
      val atYou = random() < 0.45
      gaze.yaw = if (atYou) rand(-0.04, 0.04) else rand(-0.38, 0.38)
      gaze.pitch = if (atYou) rand(-0.02, 0.02) else rand(-0.05, 0.1)
      gaze.nextAt = t + rand(1.8, 5.5)
    }
    if (random() < 0.35 && t > blink.startAt + 0.4) { blink.startAt = t + 0.02; blink.double = false }
  }

  private fun lidAt(s: Double): Double = when {
    s < 0 -> 0.0
    s < 0.06 -> s / 0.06
    s < 0.08 -> 1.0
    s < 0.2 -> 1 - (s - 0.08) / 0.12
    else -> 0.0
  }

  /** Native only (not in idle.ts): something caught her attention, so she looks at you. */
  fun notice(t: Double) { react(t, "notice"); lookAtYou(t, 2.0) }

  /** [t] in seconds; [mouth] 0–1 (how open her jaw is right now). */
  fun update(t: Double, state: AvatarActivity, mouth: Double) {
    val dt = if (last < 0) 1.0 / 60 else min(0.1, t - last)
    last = t
    if (state != previous) { onStateChange(t, previous, state); previous = state }
    if (state == AvatarActivity.LISTENING && t >= nextNod) { react(t, "mmhm"); nextNod = t + rand(2.5, 5.0) }
    val rx = reactionPose(t)
    val rxHeadPitch = rx[0]; val rxHeadYaw = rx[1]; val rxHeadRoll = rx[2]; val rxLean = rx[3]; val rxLid = rx[4]; val rxBreath = rx[5]

    val breath = sin((t * TAU) / 4.3)
    val inhale = (breath + 1) / 2
    val sway = sin((t * TAU) / 7.7) + 0.35 * sin((t * TAU) / 3.3 + 1.1)
    val turn = sin((t * TAU) / 12.5)
    spine?.set(0.006 * breath + rxLean, 0.018 * turn, 0.011 * sway)
    chest?.set(-0.012 * breath - 0.02 * rxBreath, 0.008 * turn, 0.004 * sway)
    shoulders[0]?.set(0.0, 0.0, 0.012 * inhale + 0.02 * rxBreath)
    shoulders[1]?.set(0.0, 0.0, -0.012 * inhale - 0.02 * rxBreath)

    if (t >= gaze.nextAt) pickGaze(t, state)
    lookEyeYaw = ease(lookEyeYaw, gaze.yaw - lookHeadYaw, 22.0, dt)
    lookEyePitch = ease(lookEyePitch, gaze.pitch - lookHeadPitch, 22.0, dt)
    lookHeadYaw = ease(lookHeadYaw, gaze.yaw * 0.8, 2.4, dt)
    lookHeadPitch = ease(lookHeadPitch, gaze.pitch * 0.8, 2.4, dt)
    tiltRoll = ease(tiltRoll, when (state) { AvatarActivity.LISTENING -> -0.1; AvatarActivity.THINKING -> 0.08; else -> 0.0 }, 3.0, dt)
    val nod = if (state == AvatarActivity.SPEAKING) mouth * 0.035 + sin(t * 1.8) * 0.02 else 0.0
    val level = -0.6 * 0.011 * sway
    neck?.set(lookHeadPitch * 0.4, lookHeadYaw * 0.4, tiltRoll * 0.4 + level)
    head?.set(lookHeadPitch * 0.6 + nod + rxHeadPitch, lookHeadYaw * 0.6 + rxHeadYaw, tiltRoll * 0.6 + level + rxHeadRoll)
    eyes?.set(lookEyePitch.coerceIn(-0.12, 0.12), lookEyeYaw.coerceIn(-0.25, 0.25), 0.0)

    var closed = lidAt(t - blink.startAt)
    if (blink.double) closed = max(closed, lidAt(t - blink.startAt - 0.24))
    if (t > blink.startAt + (if (blink.double) 0.5 else 0.25)) {
      blink.startAt = max(blink.startAt, t + if (state == AvatarActivity.THINKING) rand(3.5, 7.0) else rand(2.0, 6.0))
      blink.double = random() < 0.15
    }
    val squint = if (state == AvatarActivity.THINKING) 0.1 else 0.0
    val lid = min(rig.blinkClosed, rig.blinkClosed * closed + max(0.0, lookEyePitch + lookHeadPitch) * 0.6 + squint + rxLid)
    lids[0]?.set(lid, 0.0, 0.0)
    lids[1]?.set(lid, 0.0, 0.0)

    val talk = if (state == AvatarActivity.SPEAKING) 1.0 else 0.0
    arms[0]?.set(talk * 0.05 * sin(t * 2.1), 0.0, -rig.armRest + 0.01 * inhale + talk * 0.02 * sin(t * 1.7))
    arms[1]?.set(talk * 0.05 * sin(t * 2.1 + 1.3), 0.0, rig.armRest - 0.01 * inhale - talk * 0.02 * sin(t * 1.7 + 0.8))
    elbows[0]?.set(rig.elbowRest - talk * 0.08 * (0.5 + 0.5 * sin(t * 2.3)), 0.0, 0.0)
    elbows[1]?.set(rig.elbowRest - talk * 0.08 * (0.5 + 0.5 * sin(t * 2.3 + 1.7)), 0.0, 0.0)
    wrists[0]?.set(0.0, 0.0, -rig.wristRest)
    wrists[1]?.set(0.0, 0.0, rig.wristRest)
  }
}
