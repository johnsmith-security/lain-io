package expo.modules.lainai.avatar

import java.util.concurrent.CopyOnWriteArraySet

/**
 * What every native avatar shows (overlay, live wallpaper, widget, in-app view): Lain's activity
 * and the voice's mouth track. LainCore writes it; renderers read it every frame.
 */
object AvatarFeed {
  @Volatile var activity: AvatarActivity = AvatarActivity.IDLE
    set(value) { field = value; listeners.forEach { it(value) } }

  /** True when her neural voice is installed: it always sends mouth tracks. */
  @Volatile var driven = false

  val mouth = MouthTrack()

  private val listeners = CopyOnWriteArraySet<(AvatarActivity) -> Unit>()
  private val pokes = CopyOnWriteArraySet<() -> Unit>()

  fun onActivity(listener: (AvatarActivity) -> Unit): () -> Unit { listeners += listener; return { listeners -= listener } }

  /** Something for her to notice (a reminder fired, a tap on her face): she looks at you. */
  fun poke() = pokes.forEach { it() }
  fun onPoke(listener: () -> Unit): () -> Unit { pokes += listener; return { pokes -= listener } }
}

/** Port of src/features/lain/mouth.ts: per-sentence mouth tracks stamped with when they are heard. */
class MouthTrack {
  private class Segment(val at: Double, val step: Double, val open: IntArray, val shape: IntArray?)
  private val segments = ArrayList<Segment>()

  @Synchronized fun push(at: Double, step: Double, open: IntArray, shape: IntArray?) {
    val now = System.currentTimeMillis()
    segments.removeAll { it.at + it.step * it.open.size <= now - 1000 }
    segments += Segment(at, step, open, shape?.takeIf { it.size == open.size })
  }

  @Synchronized fun clear() = segments.clear()

  private fun lerp(values: IntArray, index: Double): Double {
    val i = index.toInt()
    val next = values[minOf(i + 1, values.size - 1)]
    return values[i] + (next - values[i]) * (index - i)
  }

  private fun find(now: Double): Pair<Segment, Double>? {
    for (s in segments) {
      val index = (now - s.at) / s.step
      if (index >= 0 && index < s.open.size) return s to index
    }
    return null
  }

  /** Openness 0–1; null for the system voice (no track), so the avatar improvises. */
  @Synchronized fun sample(now: Double): Double? {
    if (!AvatarFeed.driven) return null
    val hit = find(now) ?: return 0.0
    return lerp(hit.first.open, hit.second) / 100
  }

  /** Lip shape −1…+1; null when there is no shape data. */
  @Synchronized fun sampleShape(now: Double): Double? {
    if (!AvatarFeed.driven) return null
    val hit = find(now) ?: return 0.0
    return hit.first.shape?.let { lerp(it, hit.second) / 100 }
  }
}
