package expo.modules.lainai.avatar

import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** The glTF JSON chunk of a .glb. */
fun glbJson(glb: ByteArray): JSONObject {
  val b = ByteBuffer.wrap(glb).order(ByteOrder.LITTLE_ENDIAN)
  require(b.getInt(0) == 0x46546c67) { "not a .glb" }
  val length = b.getInt(12)
  return JSONObject(String(glb, 20, length, Charsets.UTF_8))
}

/**
 * Lain's node hierarchy with a pose that the animation code changes (local rotation and position
 * per node, like three.js Object3D.quaternion / .position). [AvatarRenderer] copies the posed
 * nodes into Filament's transforms each frame. Names are the raw glTF names ("上瞼.L"); three.js
 * strips the dots, which is why idle.ts looks names up without them.
 */
class Skeleton private constructor(
  val names: List<String>,
  val parent: IntArray,
  private val restPosition: List<Vec3>,
  private val restRotation: List<Quat>,
  val scale: List<Vec3>,
) {
  val position: List<Vec3> = restPosition.map { it.copy3() }
  val rotation: List<Quat> = restRotation.map { it.copy4() }
  private val byName = HashMap<String, Int>().also { map -> names.forEachIndexed { i, n -> map.putIfAbsent(n, i) } }
  /** Nodes whose pose the animation can change; only these are pushed to the renderer. */
  val driven = HashSet<Int>()

  val size get() = names.size

  /** Index of the node named [name] (raw, or with its dots removed as three.js names it), or -1. */
  fun index(name: String): Int = byName[name] ?: byName.entries.firstOrNull { it.key.replace(".", "") == name.replace(".", "") }?.value ?: -1

  fun children(i: Int): List<Int> = parent.indices.filter { parent[it] == i }

  fun local(i: Int): Mat4 = Mat4.compose(position[i], rotation[i], scale[i])

  /** World matrix in model space (the glTF scene root is the identity). */
  fun world(i: Int): Mat4 = if (parent[i] < 0) local(i) else world(parent[i]).times(local(i))

  /** World rotation in model space: the product of the rotations from the root. */
  fun worldQuat(i: Int): Quat {
    val q = Quat()
    var n = i
    while (n >= 0) { q.premultiply(rotation[n]); n = parent[n] }
    return q
  }

  fun reset() {
    for (i in names.indices) { position[i].set(restPosition[i]); rotation[i].set(restRotation[i]) }
  }

  companion object {
    fun fromGlb(glb: ByteArray): Skeleton = fromGltf(glbJson(glb))

    fun fromGltf(json: JSONObject): Skeleton {
      val nodes = json.getJSONArray("nodes")
      val n = nodes.length()
      val parent = IntArray(n) { -1 }
      val names = ArrayList<String>(n)
      val t = ArrayList<Vec3>(n); val r = ArrayList<Quat>(n); val s = ArrayList<Vec3>(n)
      for (i in 0 until n) {
        val node = nodes.getJSONObject(i)
        names += node.optString("name", "")
        node.optJSONArray("children")?.let { c -> for (k in 0 until c.length()) parent[c.getInt(k)] = i }
        t += node.optJSONArray("translation")?.vec3() ?: Vec3()
        r += node.optJSONArray("rotation")?.let { Quat(it.getDouble(0), it.getDouble(1), it.getDouble(2), it.getDouble(3)) } ?: Quat()
        s += node.optJSONArray("scale")?.vec3() ?: Vec3(1.0, 1.0, 1.0)
      }
      return Skeleton(names, parent, t, r, s)
    }

    private fun JSONArray.vec3() = Vec3(getDouble(0), getDouble(1), getDouble(2))
  }
}
