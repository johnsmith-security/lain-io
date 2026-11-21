package expo.modules.lainai.avatar

import android.content.Context
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.pow

/**
 * The stage colours (the app's theme: panelDeep, pink, cyan, line, lineStrong) and look. The app
 * sends them whenever the theme changes (LainAi.setAvatarLook); the services read them from here,
 * so the overlay, wallpaper and widget match the app even when it isn't running.
 */
data class AvatarLook(
  val clear: String = "#100a1b",
  val pink: String = "#ff4fd8",
  val cyan: String = "#59f3ff",
  val line: String = "#34244b",
  val lineStrong: String = "#604179",
  val ink: String = "#fbf3ff",
  val muted: String = "#aa9bbf",
  val panel: String = "#171025",
  /** 'vaporwave' or 'wired' (the key light turns cyan). */
  val style: String = "vaporwave",
) {
  fun toJson(): String = JSONObject(mapOf("clear" to clear, "pink" to pink, "cyan" to cyan, "line" to line, "lineStrong" to lineStrong, "ink" to ink, "muted" to muted, "panel" to panel, "style" to style)).toString()

  companion object {
    private const val PREFS = "lain_avatar"

    fun load(context: Context): AvatarLook {
      val raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("look", null) ?: return AvatarLook()
      return runCatching {
        val o = JSONObject(raw)
        val d = AvatarLook()
        AvatarLook(
          o.optString("clear", d.clear), o.optString("pink", d.pink), o.optString("cyan", d.cyan), o.optString("line", d.line),
          o.optString("lineStrong", d.lineStrong), o.optString("ink", d.ink), o.optString("muted", d.muted), o.optString("panel", d.panel),
          o.optString("style", d.style),
        )
      }.getOrDefault(AvatarLook())
    }

    fun save(context: Context, look: AvatarLook) {
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("look", look.toJson()).apply()
    }
  }
}

/** #rrggbb → sRGB 0–1 floats. */
fun hexRgb(hex: String): FloatArray {
  val v = hex.removePrefix("#").take(6).toLong(16)
  return floatArrayOf(((v shr 16) and 0xff) / 255f, ((v shr 8) and 0xff) / 255f, (v and 0xff) / 255f)
}

/** #rrggbb → linear RGB (what Filament lights and glTF factors take). */
fun hexLinear(hex: String): FloatArray = hexRgb(hex).map { c -> if (c <= 0.04045f) c / 12.92f else ((c + 0.055f) / 1.055f).toDouble().pow(2.4).toFloat() }.toFloatArray()

/** android.graphics.Color int for #rrggbb. */
fun hexColor(hex: String, alpha: Int = 0xff): Int = (alpha shl 24) or (hex.removePrefix("#").take(6).toLong(16).toInt() and 0xffffff)

/**
 * three.js GridHelper(size, divisions, centerColor, gridColor) as a tiny unlit glTF of lines.
 * Filament has no line helper and this module can't compile materials, so gltfio's unlit
 * ubershader draws it.
 */
fun gridGlb(size: Double, divisions: Int, center: String, grid: String): ByteBuffer {
  val half = size / 2
  val step = size / divisions
  val centerLines = ArrayList<Float>()
  val otherLines = ArrayList<Float>()
  for (i in 0..divisions) {
    val k = (-half + i * step).toFloat()
    val target = if (i == divisions / 2) centerLines else otherLines
    target += listOf(-half.toFloat(), 0f, k, half.toFloat(), 0f, k)
    target += listOf(k, 0f, -half.toFloat(), k, 0f, half.toFloat())
  }
  val a = centerLines.size * 4; val b = otherLines.size * 4
  val bin = ByteBuffer.allocate(a + b).order(ByteOrder.LITTLE_ENDIAN)
  (centerLines + otherLines).forEach { bin.putFloat(it) }
  fun factor(hex: String) = hexLinear(hex).let { "[${it[0]},${it[1]},${it[2]},1]" }
  val h = half.toFloat()
  val json = """{"asset":{"version":"2.0"},"extensionsUsed":["KHR_materials_unlit"],"scene":0,"scenes":[{"nodes":[0]}],"nodes":[{"mesh":0,"name":"grid"}],
    "meshes":[{"primitives":[{"attributes":{"POSITION":0},"mode":1,"material":0},{"attributes":{"POSITION":1},"mode":1,"material":1}]}],
    "materials":[{"pbrMetallicRoughness":{"baseColorFactor":${factor(center)}},"extensions":{"KHR_materials_unlit":{}}},{"pbrMetallicRoughness":{"baseColorFactor":${factor(grid)}},"extensions":{"KHR_materials_unlit":{}}}],
    "buffers":[{"byteLength":${a + b}}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":$a},{"buffer":0,"byteOffset":$a,"byteLength":$b}],
    "accessors":[{"bufferView":0,"componentType":5126,"count":${centerLines.size / 3},"type":"VEC3","min":[-$h,0,-$h],"max":[$h,0,$h]},{"bufferView":1,"componentType":5126,"count":${otherLines.size / 3},"type":"VEC3","min":[-$h,0,-$h],"max":[$h,0,$h]}]}"""
  val jsonBytes = json.toByteArray(Charsets.UTF_8)
  val jsonPadded = (jsonBytes.size + 3) and 3.inv()
  val binPadded = (a + b + 3) and 3.inv()
  val total = 12 + 8 + jsonPadded + 8 + binPadded
  val out = ByteBuffer.allocateDirect(total).order(ByteOrder.LITTLE_ENDIAN)
  out.putInt(0x46546c67); out.putInt(2); out.putInt(total)
  out.putInt(jsonPadded); out.putInt(0x4e4f534a); out.put(jsonBytes); repeat(jsonPadded - jsonBytes.size) { out.put(0x20) }
  out.putInt(binPadded); out.putInt(0x004e4942); bin.flip(); out.put(bin); repeat(binPadded - a - b) { out.put(0) }
  out.flip()
  return out
}
