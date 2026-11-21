package expo.modules.lainai

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.sign
import kotlin.math.sin
import kotlin.math.tanh
import kotlin.random.Random

/**
 * Lain's voice texture. "Wired" narrows the voice like a phone line, adds a small dark room and a
 * faint signal hiss, with a short burst of static when she starts and stops speaking. "Clean" only
 * adds a soft limiter. Stateful: feed one utterance through one instance, in order.
 */
internal class WiredFx(private val sampleRate: Int, private val wired: Boolean) {
  private val highPass = Biquad.highPass(sampleRate, 170.0)
  private val lowPass = Biquad.lowPass(sampleRate, 6200.0)
  private val presence = Biquad.peak(sampleRate, 2800.0, 1.0, 2.5)
  private val room = Room(sampleRate)
  private val hissHigh = Biquad.highPass(sampleRate, 1500.0)
  private val hissLow = Biquad.lowPass(sampleRate, 5000.0)
  private val random = Random(System.nanoTime())

  /** Speech from the TTS engine. */
  fun process(input: FloatArray): FloatArray = FloatArray(input.size) { i -> sample(input[i].toDouble(), HISS) }

  /** Silence between sentences: lets the room ring out, with a little crackle in Wired mode. */
  fun pause(ms: Int): FloatArray = render(ms) { _, _ -> crackle(0.0025) }

  /**
   * Lead-in before her first word: a short burst of static as the line opens, or a moment of
   * silence in Clean mode. Either way the audio output is running (and reporting real playback
   * timestamps for lip sync) before she speaks.
   */
  fun open(): FloatArray = if (!wired) render(120) { _, _ -> 0.0 } else render(140) { i, n -> burst(i, n, 0.035) }

  /** Room tail plus a short burst as the line closes. */
  fun close(): FloatArray = if (!wired) render(80) { _, _ -> 0.0 } else render(420) { i, n ->
    val start = n - n / 4
    if (i >= start) burst(i - start, n - start, 0.022) else 0.0
  }

  private inline fun render(ms: Int, noise: (Int, Int) -> Double): FloatArray {
    val n = sampleRate * ms / 1000
    return FloatArray(n) { i -> sample(0.0, HISS, noise(i, n)) }
  }

  private fun sample(x: Double, hissLevel: Double, extraNoise: Double = 0.0): Float {
    if (!wired) return limit(x * 0.95).toFloat()
    val line = presence.process(lowPass.process(highPass.process(x)))
    val wet = room.process(line)
    val hiss = hissLow.process(hissHigh.process((random.nextDouble() * 2 - 1) * hissLevel + extraNoise))
    return limit(1.25 * line + 0.24 * wet + hiss).toFloat()
  }

  private fun burst(i: Int, n: Int, level: Double): Double {
    val t = i.toDouble() / n
    val envelope = sin(PI * t).pow(0.6)
    return (random.nextDouble() * 2 - 1) * level * 6 * envelope + crackle(0.02)
  }

  private fun crackle(chance: Double): Double =
    if (random.nextDouble() < chance) (random.nextDouble() * 2 - 1) * 0.6 else 0.0

  /** Transparent below 0.8, then rounds off peaks instead of clipping. */
  private fun limit(x: Double): Double {
    val a = abs(x)
    return if (a < 0.8) x else sign(x) * (0.8 + 0.2 * tanh((a - 0.8) / 0.2))
  }

  private companion object {
    const val HISS = 0.004
  }
}

/** RBJ cookbook biquad, transposed direct form II. */
internal class Biquad(private val b0: Double, private val b1: Double, private val b2: Double, private val a1: Double, private val a2: Double) {
  private var z1 = 0.0
  private var z2 = 0.0

  fun process(x: Double): Double {
    val y = b0 * x + z1
    z1 = b1 * x - a1 * y + z2
    z2 = b2 * x - a2 * y
    return y
  }

  companion object {
    fun highPass(sampleRate: Int, freq: Double, q: Double = 0.707): Biquad {
      val (c, alpha) = coefficients(sampleRate, freq, q)
      val a0 = 1 + alpha
      return Biquad((1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, -2 * c / a0, (1 - alpha) / a0)
    }

    fun lowPass(sampleRate: Int, freq: Double, q: Double = 0.707): Biquad {
      val (c, alpha) = coefficients(sampleRate, freq, q)
      val a0 = 1 + alpha
      return Biquad((1 - c) / 2 / a0, (1 - c) / a0, (1 - c) / 2 / a0, -2 * c / a0, (1 - alpha) / a0)
    }

    fun peak(sampleRate: Int, freq: Double, q: Double, gainDb: Double): Biquad {
      val (c, alpha) = coefficients(sampleRate, freq, q)
      val a = 10.0.pow(gainDb / 40)
      val a0 = 1 + alpha / a
      return Biquad((1 + alpha * a) / a0, -2 * c / a0, (1 - alpha * a) / a0, -2 * c / a0, (1 - alpha / a) / a0)
    }

    private fun coefficients(sampleRate: Int, freq: Double, q: Double): Pair<Double, Double> {
      val w = 2 * PI * freq / sampleRate
      return cos(w) to sin(w) / (2 * q)
    }
  }
}

/** A small, dark Schroeder room: four damped combs into two allpasses. */
private class Room(sampleRate: Int) {
  private val combs = listOf(25.3, 26.9, 28.9, 30.7).map { Comb((it * sampleRate / 1000).toInt(), 0.78, 0.35) }
  private val allPasses = listOf(12.6, 10.0).map { AllPass((it * sampleRate / 1000).toInt()) }

  fun process(x: Double): Double {
    var y = combs.sumOf { it.process(x * 0.5) } * 0.25
    for (allPass in allPasses) y = allPass.process(y)
    return y
  }

  private class Comb(size: Int, private val feedback: Double, private val damp: Double) {
    private val buffer = DoubleArray(size)
    private var index = 0
    private var store = 0.0
    fun process(x: Double): Double {
      val out = buffer[index]
      store = out * (1 - damp) + store * damp
      buffer[index] = x + store * feedback
      index = (index + 1) % buffer.size
      return out
    }
  }

  private class AllPass(size: Int, private val gain: Double = 0.5) {
    private val buffer = DoubleArray(size)
    private var index = 0
    fun process(x: Double): Double {
      val stored = buffer[index]
      buffer[index] = x + stored * gain
      index = (index + 1) % buffer.size
      return stored - x
    }
  }
}
