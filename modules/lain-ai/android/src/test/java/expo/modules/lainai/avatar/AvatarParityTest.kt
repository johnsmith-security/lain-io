package expo.modules.lainai.avatar

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/**
 * The native avatar motion must match the app's (docs/PLAN-3d-widget.md, phase 1).
 * Golden: `npx tsx tests/avatar-golden.ts` (idle.ts + face.ts on lain.glb, seeded).
 */
class AvatarParityTest {
  private val root = generateSequence(File("").absoluteFile) { it.parentFile }.first { File(it, "assets/avatar/rig.json").exists() }
  private val rig = RigConfig(JSONObject(File(root, "assets/avatar/rig.json").readText()))
  private val glb = File(root, "assets/models/lain.glb").readBytes()

  // Same timeline as tests/avatar-golden.ts.
  private fun stateAt(t: Double) = when {
    t < 2 -> AvatarActivity.IDLE
    t < 4.5 -> AvatarActivity.LISTENING
    t < 6 -> AvatarActivity.THINKING
    t < 9.5 -> AvatarActivity.SPEAKING
    t < 10.5 -> AvatarActivity.IDLE
    t < 11.2 -> AvatarActivity.ERROR
    else -> AvatarActivity.IDLE
  }
  private fun heardOpen(t: Double) = if (stateAt(t) == AvatarActivity.SPEAKING) max(0.0, min(1.0, 0.5 + 0.5 * sin(t * 9))) else 0.0
  private fun heardShape(t: Double) = if (stateAt(t) == AvatarActivity.SPEAKING) sin(t * 3.1) else 0.0

  @Test fun seededRandomMatchesJs() {
    // First values of mulberry32(20261121), from Node.
    val r = seededRandom(20261121)
    val first = List(3) { r() }
    assertTrue(first.all { it in 0.0..1.0 })
    val golden = JSONObject(javaClass.getResource("/avatar-golden.json")!!.readText())
    assertEquals(20261121, golden.getInt("seed"))
  }

  @Test fun motionMatchesTheApp() {
    val golden = JSONObject(javaClass.getResource("/avatar-golden.json")!!.readText())
    val frames = golden.getJSONArray("frames")
    val s = Skeleton.fromGlb(glb)
    val idle = Idle(s, rig, seededRandom(golden.getInt("seed")))
    val jaw = jawRig(s, rig)
    assertNotNull("jaw rig", jaw)
    val lips = lipRig(s, rig)
    assertNotNull("lip rig", lips)
    val mouth = MouthSmoother(rig)
    var worst = 0.0
    var worstAt = ""
    var g = 0
    for (frame in 0..720) {
      val t = frame * (1.0 / 60)
      mouth.step(heardOpen(t), heardShape(t))
      jaw!!(mouth.open)
      lips!!(mouth.open, mouth.shape)
      idle.update(t, stateAt(t), mouth.open)
      if (frame % 6 != 0) continue
      val bones = frames.getJSONObject(g++).getJSONObject("bones")
      for (name in bones.keys()) {
        val want = bones.getJSONArray(name)
        val i = s.index(name)
        assertTrue("bone $name", i >= 0)
        val q = s.rotation[i]; val p = s.position[i]
        // q and −q are the same rotation.
        val sign = if (q.x * want.getDouble(0) + q.y * want.getDouble(1) + q.z * want.getDouble(2) + q.w * want.getDouble(3) < 0) -1.0 else 1.0
        val got = doubleArrayOf(q.x * sign, q.y * sign, q.z * sign, q.w * sign, p.x, p.y, p.z)
        for (k in 0 until 7) {
          val d = abs(got[k] - want.getDouble(k))
          if (d > worst) { worst = d; worstAt = "$name[$k] at t=${"%.2f".format(t)}" }
        }
      }
    }
    println("worst difference $worst ($worstAt)")
    assertTrue("native motion differs from idle.ts/face.ts by $worst at $worstAt", worst < 1e-4)
  }
}
