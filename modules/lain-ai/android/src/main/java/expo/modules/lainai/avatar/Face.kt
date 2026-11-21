package expo.modules.lainai.avatar

import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow

// Port of src/features/lain/face.ts: the jaw hinge, the six lip bones and the mouth smoothing.

/** Poses the jaw open by 0–1, or null when the model has no jaw. */
fun jawRig(s: Skeleton, rig: RigConfig): ((Double) -> Unit)? {
  val jaw = s.index("下顎")
  if (jaw < 0 || s.parent[jaw] < 0) return null
  val lip = s.index("中下唇").takeIf { it >= 0 } ?: s.children(jaw).firstOrNull() ?: return null
  val base = s.rotation[jaw].copy4()
  val parentWorld = s.worldQuat(s.parent[jaw])
  val hinge = Vec3(1.0, 0.0, 0.0).rotate(parentWorld.copy4().invert()).normalize()
  val turn = Quat()
  s.driven += jaw
  fun pose(angle: Double) { s.rotation[jaw].set(turn.setAxisAngle(hinge, angle)).multiply(base) }
  fun lipHeight(angle: Double): Double { pose(angle); return s.world(lip).position().y }
  val direction = if (lipHeight(0.2) < lipHeight(-0.2)) 1 else -1
  pose(0.0)
  return { open -> pose(direction * open * rig.jawMax) }
}

/**
 * Lip shapes from the six lip bones: [shape] −1 rounds them ("oo"), +1 spreads them ("ee").
 * Offsets are given in model space and converted once into each bone's parent frame.
 */
fun lipRig(s: Skeleton, rig: RigConfig): ((Double, Double) -> Unit)? {
  data class Spec(val name: String, val side: Int, val upper: Boolean)
  class LipBone(val index: Int, val side: Int, val upper: Boolean, val rest: Vec3, val x: Vec3, val y: Vec3, val z: Vec3)
  val spec = listOf(
    Spec("上唇.L", 1, true), Spec("上唇.R", -1, true), Spec("中上唇", 0, true),
    Spec("下唇.L", 1, false), Spec("下唇.R", -1, false), Spec("中下唇", 0, false),
  )
  val bones = spec.mapNotNull { (name, side, upper) ->
    val i = s.index(name)
    if (i < 0 || s.parent[i] < 0) return@mapNotNull null
    val parentInverse = s.world(s.parent[i]).inverse()
    val inModel = s.world(i).position()
    val restLocal = parentInverse.apply(inModel)
    fun along(axis: Vec3) = parentInverse.apply(inModel.copy3().add(axis)).sub(restLocal)
    s.driven += i
    LipBone(i, side, upper, s.position[i].copy3(), along(Vec3(1.0, 0.0, 0.0)), along(Vec3(0.0, 1.0, 0.0)), along(Vec3(0.0, 0.0, 1.0)))
  }
  if (bones.size < 4) return null
  val offset = Vec3()
  return { open, shape ->
    val weight = min(1.0, 0.35 + open * 1.5)
    val spread = max(0.0, shape) * weight
    val round = max(0.0, -shape) * weight
    for (b in bones) {
      val outward = b.side * (spread * rig.lipSpread - round * rig.lipRound)
      val forward = (if (b.side != 0) 0.6 else 1.0) * round * rig.lipPucker - spread * 0.0004
      val up = if (b.upper) spread * rig.lipLift else 0.0
      offset.set(b.x).scale(outward).addScaled(b.z, forward).addScaled(b.y, up)
      s.position[b.index].set(b.rest).add(offset)
    }
  }
}

/**
 * The mouth smoothing from AvatarScene (fast open, slower close, eased shape). rig.json gives the
 * per-frame factors at 60 fps; [dt] scales them so 30 fps (the wallpaper) moves the same.
 */
class MouthSmoother(private val rig: RigConfig) {
  var open = 0.0; private set
  var shape = 0.0; private set
  private fun factor(k: Double, dt: Double) = if (dt == 1.0 / 60) k else 1 - (1 - k).pow(dt * 60)
  fun step(targetOpen: Double, targetShape: Double, dt: Double = 1.0 / 60) {
    open += (targetOpen - open) * factor(if (targetOpen > open) rig.smoothOpen else rig.smoothClose, dt)
    shape += (targetShape - shape) * factor(rig.smoothShape, dt)
  }
}
