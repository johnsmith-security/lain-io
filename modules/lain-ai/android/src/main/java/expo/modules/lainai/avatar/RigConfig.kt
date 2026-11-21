package expo.modules.lainai.avatar

import org.json.JSONObject

/** Pose offsets of a reaction (idle.ts Pose). */
data class ReactionPose(
  val headPitch: Double = 0.0, val headYaw: Double = 0.0, val headRoll: Double = 0.0,
  val lean: Double = 0.0, val lid: Double = 0.0, val breath: Double = 0.0,
)

data class Reaction(val pose: ReactionPose, val duration: Double, val shape: String?)

/** assets/avatar/rig.json: the tuning shared with the Three.js avatar. */
class RigConfig(json: JSONObject) {
  /** [material-name part, #rrggbb], first match wins. */
  val colors: List<Pair<String, String>>
  val jawMax: Double
  val lipSpread: Double; val lipRound: Double; val lipPucker: Double; val lipLift: Double
  val blinkClosed: Double; val armRest: Double; val wristRest: Double; val elbowRest: Double
  val reactions: Map<String, Reaction>
  val smoothOpen: Double; val smoothClose: Double; val smoothShape: Double

  init {
    val c = json.getJSONArray("colors")
    colors = (0 until c.length()).map { c.getJSONArray(it).let { pair -> pair.getString(0) to pair.getString(1) } }
    jawMax = json.getDouble("jawMax")
    val lips = json.getJSONObject("lips")
    lipSpread = lips.getDouble("spread"); lipRound = lips.getDouble("round"); lipPucker = lips.getDouble("pucker"); lipLift = lips.getDouble("lift")
    val idle = json.getJSONObject("idle")
    blinkClosed = idle.getDouble("blinkClosed"); armRest = idle.getDouble("armRest")
    wristRest = idle.getDouble("wristRest"); elbowRest = idle.getDouble("elbowRest")
    val r = json.getJSONObject("reactions")
    reactions = r.keys().asSequence().associateWith { name ->
      val o = r.getJSONObject(name)
      val p = o.getJSONObject("pose")
      Reaction(
        ReactionPose(p.optDouble("headPitch", 0.0), p.optDouble("headYaw", 0.0), p.optDouble("headRoll", 0.0), p.optDouble("lean", 0.0), p.optDouble("lid", 0.0), p.optDouble("breath", 0.0)),
        o.getDouble("duration"),
        if (o.has("shape")) o.getString("shape") else null,
      )
    }
    val s = json.getJSONObject("mouthSmoothing")
    smoothOpen = s.getDouble("open"); smoothClose = s.getDouble("close"); smoothShape = s.getDouble("shape")
  }

  fun reaction(name: String): Reaction = requireNotNull(reactions[name]) { "rig.json has no reaction $name" }

  /** The colour for a material, or null (rig.json, AvatarScene.applyVaporwaveMaterials). */
  fun colorFor(materialName: String): String? {
    val name = materialName.lowercase()
    return colors.firstOrNull { name.contains(it.first) }?.second
  }
}
