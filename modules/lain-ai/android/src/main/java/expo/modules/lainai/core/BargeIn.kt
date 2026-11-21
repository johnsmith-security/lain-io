package expo.modules.lainai.core

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.util.Log
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.sqrt

private const val TAG = "LainBargeIn"
private const val RATE = 16_000
private const val FRAME = RATE / 50 // 20 ms

/**
 * Lets you talk over Lain (docs/PLAN-assistant.md, step 1 of "what's left"): while she speaks, the
 * microphone listens through the phone's echo canceller, and when a voice louder than what's left
 * of her own comes in for a quarter of a second, [onVoice] runs (she stops and listens).
 *
 * Her own voice leaks through any echo canceller a little, so the first [LEARN_MS] of each reply
 * measures that leak, and a voice must be [MARGIN_DB] above it (and above an absolute floor).
 */
class BargeIn(private val context: Context, private val onVoice: () -> Unit) {
  companion object {
    const val LEARN_MS = 700
    const val MARGIN_DB = 14.0
    const val FLOOR_DB = -40.0
    const val HOLD_FRAMES = 12 // 240 ms
  }

  @Volatile private var running = false
  private var thread: Thread? = null

  /** True when the microphone may be used (the app has been allowed to). */
  fun allowed() = context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

  @SuppressLint("MissingPermission")
  fun start() {
    if (running || !allowed()) return
    running = true
    thread = Thread({
      var record: AudioRecord? = null
      var aec: AcousticEchoCanceler? = null
      var ns: NoiseSuppressor? = null
      try {
        val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        // VOICE_COMMUNICATION: the source the phone applies its echo canceller to.
        record = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, max(min, FRAME * 8))
        if (AcousticEchoCanceler.isAvailable()) aec = AcousticEchoCanceler.create(record.audioSessionId)?.apply { enabled = true }
        if (NoiseSuppressor.isAvailable()) ns = NoiseSuppressor.create(record.audioSessionId)?.apply { enabled = true }
        record.startRecording()
        val buffer = ShortArray(FRAME)
        var frames = 0
        var leak = FLOOR_DB
        var loud = 0
        var peak = -120.0
        while (running) {
          val n = record.read(buffer, 0, FRAME)
          if (n <= 0) continue
          var sum = 0.0
          for (i in 0 until n) { val v = buffer[i] / 32768.0; sum += v * v }
          val db = 20 * log10(sqrt(sum / n) + 1e-9)
          frames++
          peak = max(peak, db)
          if (frames * 20 < LEARN_MS) { leak = max(leak, db); continue }
          // Her leak can grow a little on louder sentences: follow it slowly upward.
          if (loud == 0) leak = max(leak, leak + (db - leak) * 0.02)
          if (db > leak + MARGIN_DB && db > FLOOR_DB) loud++ else loud = 0
          if (loud >= HOLD_FRAMES) {
            Log.i(TAG, "voice over Lain: ${"%.1f".format(db)} dB, her leak ${"%.1f".format(leak)} dB (aec=${aec != null})")
            running = false
            onVoice()
          }
        }
        Log.i(TAG, "stopped; loudest ${"%.1f".format(peak)} dB, leak ${"%.1f".format(leak)} dB, aec=${aec != null}")
      } catch (error: Throwable) {
        Log.w(TAG, "barge-in unavailable", error)
      } finally {
        runCatching { record?.stop() }
        record?.release(); aec?.release(); ns?.release()
        running = false
      }
    }, "lain-barge-in").apply { start() }
  }

  fun stop() {
    running = false
    thread?.join(300)
    thread = null
  }
}
