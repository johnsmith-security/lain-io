package expo.modules.lainai

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTimestamp
import android.media.AudioTrack
import android.util.Log
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsKokoroModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.ln
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.tanh
import kotlin.math.sqrt

private const val VOICE_TAG = "LainVoice"

/** Folder name inside the sherpa-onnx Kokoro archive. */
internal const val VOICE_ARCHIVE_ROOT = "kokoro-int8-en-v0_19"

/**
 * Kokoro v0.19 speaker 1 is af_bella (median pitch ~209 Hz). Raised 2 semitones she lands around
 * 233 Hz, a young teen's range. af_nicole (2, ~155 Hz) was softer but sounded too old.
 */
private const val LAIN_SPEAKER = 1
/**
 * Younger voice: generate slower, then play faster by the same factor. Pitch and formants rise
 * together (younger, smaller voice) while the pace stays the same. Keep this to about 3 semitones;
 * beyond that she starts to sound like a cartoon.
 */
private const val PITCH_SEMITONES = 2.0
/** Overall pace after the pitch lift: a little slower than normal speech. */
private const val LAIN_TEMPO = 0.92
private val PITCH_FACTOR = Math.pow(2.0, PITCH_SEMITONES / 12)
private val LAIN_SPEED = (LAIN_TEMPO / PITCH_FACTOR).toFloat()
private const val SENTENCE_PAUSE_MS = 320

/**
 * Lain's neural voice: Kokoro-82M through sherpa-onnx, fully on device. Text is generated a sentence
 * at a time and streamed to an AudioTrack, so she starts talking after the first sentence.
 *
 * Events go out through [emit]: onSpeechState (speaking / idle), onSpeechDone, onSpeechError.
 */
internal class LainVoice(private val dir: File, private val emit: (String, Map<String, Any>) -> Unit) {
  private val generator = Executors.newSingleThreadExecutor()
  /** Bumped by every speak() and stop(); work for an older id stops at the next chance. */
  private val generation = AtomicInteger(0)
  @Volatile private var tts: OfflineTts? = null

  companion object {
    fun isInstalled(dir: File) = File(dir, ".ready").exists()

    /** Unpacks the sherpa-onnx .tar.bz2 into [dir], replacing anything there, then marks it ready. */
    fun install(archive: File, dir: File) {
      val staging = File(dir.parentFile, dir.name + ".extracting")
      staging.deleteRecursively()
      staging.mkdirs()
      val root = staging.canonicalPath + File.separator
      TarArchiveInputStream(BZip2CompressorInputStream(BufferedInputStream(FileInputStream(archive), 1 shl 16))).use { tar ->
        while (true) {
          val entry = tar.nextEntry ?: break
          // Drop the archive's top-level folder; refuse anything that would land outside staging.
          val relative = entry.name.removePrefix("./").substringAfter('/', "")
          if (relative.isEmpty()) continue
          val target = File(staging, relative)
          require(target.canonicalPath.startsWith(root)) { "Voice archive contains an unsafe path: ${entry.name}" }
          if (entry.isDirectory) { target.mkdirs(); continue }
          target.parentFile?.mkdirs()
          FileOutputStream(target).use { tar.copyTo(it, 1 shl 16) }
        }
      }
      for (required in listOf("model.int8.onnx", "voices.bin", "tokens.txt", "espeak-ng-data")) {
        require(File(staging, required).exists()) { "Voice archive is missing $required." }
      }
      File(staging, ".ready").writeText("1")
      dir.deleteRecursively()
      check(staging.renameTo(dir)) { "Could not move the voice files into place." }
    }
  }

  /** Loads the voice in the background so the first reply doesn't wait for it. */
  fun prewarm() {
    generator.execute { runCatching { engine() }.onFailure { Log.w(VOICE_TAG, "Voice prewarm failed", it) } }
  }

  /** Speaks [text] (all at once; sentences are generated and played one after another). */
  fun speak(text: String, wired: Boolean) {
    Stream(wired).apply { append(text); finish() }
  }

  /**
   * One reply spoken as it arrives: [append] each sentence as the model writes it, then [finish].
   * Starting another stream (or speak / stop) cuts this one off.
   */
  inner class Stream(private val wired: Boolean) {
    private val id = generation.incrementAndGet()
    private var queue: LinkedBlockingQueue<Audio>? = null
    private var fx: WiredFx? = null
    private var sampleRate = 0
    private var failed = false

    fun append(text: String) {
      if (text.isBlank()) return
      generator.execute {
        if (id != generation.get() || failed) return@execute
        guard {
          val q = start()
          val effects = fx!!
          val rate = sampleRate
          // Must be a real class, not a lambda: sherpa's JNI looks up invoke([F)Ljava/lang/Integer;
          // by name, which Kotlin's invokedynamic lambdas don't have (NoSuchMethodError -> abort).
          val onSentence = object : (FloatArray) -> Int {
            override fun invoke(chunk: FloatArray): Int {
              if (id != generation.get()) return 0
              // The mouth follows the clean speech, before the Wired hiss and static.
              val hop = rate / MOUTH_FRAMES_PER_SECOND
              q.put(Audio(effects.process(chunk.copyOf()), mouthTrack(chunk, hop), mouthShape(chunk, hop, rate)))
              q.put(Audio(effects.pause(SENTENCE_PAUSE_MS)))
              return 1
            }
          }
          engine().generateWithCallback(text, LAIN_SPEAKER, LAIN_SPEED, onSentence)
        }
      }
    }

    /** No more text: the player finishes what's queued and then reports done. */
    fun finish() {
      generator.execute {
        if (failed) return@execute
        val q = queue
        if (q == null) {
          // Nothing was said.
          if (id == generation.get()) { emit("onSpeechDone", mapOf("done" to true)); emit("onSpeechState", mapOf("state" to "idle")) }
          return@execute
        }
        q.put(Audio(fx!!.close()))
        q.put(END)
      }
    }

    /** Opens the audio output on the first sentence. Runs on the generator thread. */
    private fun start(): LinkedBlockingQueue<Audio> {
      queue?.let { return it }
      val engine = engine()
      // Playing the samples at a higher rate than they were made at is the pitch lift.
      sampleRate = Math.round(engine.sampleRate() * PITCH_FACTOR).toInt()
      val effects = WiredFx(sampleRate, wired).also { fx = it }
      val q = LinkedBlockingQueue<Audio>().also { queue = it }
      val rate = sampleRate
      Thread({
        // Nothing above this thread catches: an escaped exception would kill the app.
        try {
          play(id, rate, q)
        } catch (error: Throwable) {
          Log.e(VOICE_TAG, "Lain's voice playback failed", error)
          if (generation.compareAndSet(id, id + 1)) { // also stops generation at the next sentence
            emit("onSpeechError", mapOf("message" to "Lain's voice could not play: ${error.message ?: error.javaClass.simpleName}"))
            emit("onSpeechState", mapOf("state" to "idle"))
          }
        }
      }, "lain-voice-player").start()
      q.put(Audio(effects.open()))
      return q
    }

    private fun guard(work: () -> Unit) {
      try {
        work()
      } catch (error: Throwable) {
        failed = true
        Log.e(VOICE_TAG, "Lain's voice failed", error)
        val damaged = tts == null && error.message?.contains("Load model") == true
        if (damaged) File(dir, ".ready").delete() // the app offers the download again
        queue?.put(END)
        if (id == generation.get()) {
          val message = if (damaged) "Lain's voice files are damaged. Download her voice again." else "Lain's voice failed: ${error.message ?: error.javaClass.simpleName}"
          emit("onSpeechError", mapOf("message" to message))
          emit("onSpeechState", mapOf("state" to "idle"))
        }
      }
    }
  }

  /** Stops speaking now. */
  fun stop() {
    generation.incrementAndGet()
    emit("onSpeechDone", mapOf("done" to true))
    emit("onSpeechState", mapOf("state" to "idle"))
  }

  fun release() {
    generation.incrementAndGet()
    generator.execute { tts?.release(); tts = null }
    generator.shutdown()
  }

  private fun engine(): OfflineTts = tts ?: OfflineTts(
    config = OfflineTtsConfig(
      model = OfflineTtsModelConfig(
        kokoro = OfflineTtsKokoroModelConfig(
          model = File(dir, "model.int8.onnx").path,
          voices = File(dir, "voices.bin").path,
          tokens = File(dir, "tokens.txt").path,
          dataDir = File(dir, "espeak-ng-data").path,
        ),
        numThreads = 4, // Gemma is idle while she speaks; 2 threads underran between sentences
        provider = "cpu",
      ),
      maxNumSentences = 1,
    ),
  ).also { tts = it }

  private fun play(id: Int, sampleRate: Int, queue: LinkedBlockingQueue<Audio>) {
    val minBuffer = AudioTrack.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_FLOAT)
    val track = AudioTrack.Builder()
      .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
      .setAudioFormat(AudioFormat.Builder().setSampleRate(sampleRate).setEncoding(AudioFormat.ENCODING_PCM_FLOAT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
      // A quarter second, in whole 4-byte float frames: the pitch-lifted rate is odd (26,939 Hz),
      // and a byte count that isn't a multiple of the frame size is rejected.
      .setBufferSizeInBytes(maxOf(minBuffer, sampleRate / 4 * 4))
      .setTransferMode(AudioTrack.MODE_STREAM)
      .build()
    var written = 0L
    // Mouth tracks wait here (with the frame their sentence starts at) until the track reports a
    // real playback timestamp; guessing the output latency made her mouth move before the sound.
    val pendingMouth = ArrayList<Triple<Long, IntArray, IntArray?>>()
    val stamp = AudioTimestamp()
    var latencyLogged = false
    fun flushMouth() {
      if (pendingMouth.isEmpty() || !track.getTimestamp(stamp) || stamp.framePosition <= 0L) return
      val nowNanos = System.nanoTime()
      val nowEpochMs = System.currentTimeMillis().toDouble()
      val heardAtMs = { frame: Long -> nowEpochMs + (stamp.nanoTime + (frame - stamp.framePosition) * 1e9 / sampleRate - nowNanos) / 1e6 }
      if (!latencyLogged) {
        latencyLogged = true
        val head = track.playbackHeadPosition.toLong() and 0xffffffffL
        Log.i(VOICE_TAG, "Audio output latency ≈ ${"%.0f".format(heardAtMs(head) - nowEpochMs)} ms at $sampleRate Hz")
      }
      for ((frame, open, shape) in pendingMouth) {
        val event = mutableMapOf<String, Any>("at" to heardAtMs(frame), "step" to 1000 / MOUTH_FRAMES_PER_SECOND, "open" to open.joinToString(","))
        if (shape != null) event["shape"] = shape.joinToString(",")
        emit("onVoiceMouth", event)
      }
      pendingMouth.clear()
    }
    var started = false
    try {
      while (id == generation.get()) {
        val audio = queue.poll(100, TimeUnit.MILLISECONDS) ?: continue
        if (audio === END) break
        val chunk = audio.samples
        if (chunk.isEmpty()) continue
        if (!started) {
          track.play()
          started = true
          emit("onSpeechState", mapOf("state" to "speaking"))
        }
        // Tell the avatar when this sentence will actually be heard, so her mouth moves with it.
        audio.mouth?.let { pendingMouth.add(Triple(written, it, audio.shape)) }
        flushMouth()
        // Non-blocking writes so stop() is never stuck behind a full buffer.
        var offset = 0
        while (offset < chunk.size && id == generation.get()) {
          val n = track.write(chunk, offset, chunk.size - offset, AudioTrack.WRITE_NON_BLOCKING)
          if (n < 0) throw IllegalStateException("Audio output failed ($n).")
          if (n == 0) { flushMouth(); Thread.sleep(10) } else offset += n
        }
        written += offset
        flushMouth()
      }
      // Let the buffered audio finish.
      while (started && id == generation.get() && (track.playbackHeadPosition.toLong() and 0xffffffffL) < written) {
        flushMouth()
        Thread.sleep(20)
      }
    } finally {
      runCatching { track.pause(); track.flush(); track.stop() }
      track.release()
    }
    if (id == generation.get()) {
      emit("onSpeechDone", mapOf("done" to true))
      emit("onSpeechState", mapOf("state" to "idle"))
    }
  }
}

/** Audio for the player, plus the mouth track for spoken sentences (null for pauses and static). */
private class Audio(val samples: FloatArray, val mouth: IntArray? = null, val shape: IntArray? = null)

private val END = Audio(FloatArray(0))

/** Mouth frames per second: one value per 20 ms of playback. */
private const val MOUTH_FRAMES_PER_SECOND = 50

/**
 * How open Lain's mouth is, 0–100, for each [hop] samples of a sentence (20 ms once played).
 * Driven by loudness relative to the sentence's peak: silence and soft consonants keep it nearly
 * shut, vowels open it. The lip shape ("ee" vs "oo") comes from [mouthShape].
 */
internal fun mouthTrack(samples: FloatArray, hop: Int): IntArray {
  val frames = (samples.size + hop - 1) / hop
  val rms = DoubleArray(frames) { f ->
    val start = f * hop
    val end = minOf(samples.size, start + hop)
    var energy = 0.0
    for (i in start until end) energy += samples[i] * samples[i]
    sqrt(energy / maxOf(1, end - start))
  }
  // A floor so a near-silent chunk doesn't open her mouth all the way.
  val peak = maxOf(rms.maxOrNull() ?: 0.0, 0.08)
  return IntArray(frames) { f ->
    val level = rms[f] / peak
    if (level < 0.1) 0 else (((level - 0.1) / 0.9).pow(0.6) * 100).toInt().coerceIn(0, 100)
  }
}

/**
 * Lip shape for each [hop] samples, −100 (rounded: "oo", "o") to +100 (spread: "ee", "i", "s").
 * The model has no visemes, so this is the cheap version: the vowel's second formant. Front
 * vowels ("ee", "e", "i") have it high (≈ 1.8–2.5 kHz), back rounded ones ("oo", "o") low (≈ 0.8 kHz),
 * so the energy around 2.2 kHz (plus sibilant hiss around 6 kHz) against the energy around 850 Hz
 * says which way her lips go. Each frame is measured against the sentence's own median, so her
 * voice's overall tone doesn't bias it. Quiet frames stay neutral (0).
 */
internal fun mouthShape(samples: FloatArray, hop: Int, sampleRate: Int): IntArray {
  val frames = (samples.size + hop - 1) / hop
  val low = bandPass(samples, 850.0, 1.2, sampleRate)
  val high = bandPass(samples, 2200.0, 1.4, sampleRate)
  val hiss = bandPass(samples, minOf(6000.0, sampleRate * 0.4), 0.8, sampleRate)
  val rms = DoubleArray(frames)
  val bright = DoubleArray(frames)
  for (f in 0 until frames) {
    val start = f * hop
    val end = minOf(samples.size, start + hop)
    var energy = 1e-9
    var lo = 1e-9
    var hi = 1e-9
    for (i in start until end) {
      energy += samples[i] * samples[i]
      lo += low[i] * low[i]
      hi += high[i] * high[i] + hiss[i] * hiss[i]
    }
    rms[f] = sqrt(energy / maxOf(1, end - start))
    bright[f] = ln(hi / lo)
  }
  val peak = maxOf(rms.maxOrNull() ?: 0.0, 0.08)
  val voiced = (0 until frames).filter { rms[it] / peak >= 0.1 }
  if (voiced.size < 3) return IntArray(frames)
  val sorted = voiced.map { bright[it] }.sorted()
  val middle = sorted[sorted.size / 2]
  val spread = maxOf(sqrt(voiced.sumOf { (bright[it] - middle).pow(2) } / voiced.size), 0.5)
  val raw = DoubleArray(frames) { f -> if (rms[f] / peak < 0.1) 0.0 else tanh(0.9 * (bright[f] - middle) / spread) }
  // A light 3-frame smoothing: lips don't change shape every 20 ms.
  return IntArray(frames) { f ->
    val a = raw[maxOf(0, f - 1)]
    val c = raw[minOf(frames - 1, f + 1)]
    ((0.25 * a + 0.5 * raw[f] + 0.25 * c) * 100).toInt().coerceIn(-100, 100)
  }
}

/** RBJ band-pass biquad (constant 0 dB peak gain) centred on [centre] Hz. */
private fun bandPass(x: FloatArray, centre: Double, q: Double, sampleRate: Int): DoubleArray {
  val w = 2 * PI * centre / sampleRate
  val alpha = sin(w) / (2 * q)
  val a0 = 1 + alpha
  val b0 = alpha / a0
  val b2 = -alpha / a0
  val a1 = -2 * cos(w) / a0
  val a2 = (1 - alpha) / a0
  val y = DoubleArray(x.size)
  var x1 = 0.0; var x2 = 0.0; var y1 = 0.0; var y2 = 0.0
  for (i in x.indices) {
    val v = x[i].toDouble()
    val out = b0 * v + b2 * x2 - a1 * y1 - a2 * y2
    x2 = x1; x1 = v; y2 = y1; y1 = out
    y[i] = out
  }
  return y
}

/** Makes a model reply sound right when read aloud: no markdown, emoji or symbols spoken as words. */
internal fun speakableText(text: String): String = text
  .replace(Regex("```[\\s\\S]*?```"), " ")
  .replace(Regex("\\[([^\\]]+)]\\([^)]*\\)"), "$1")
  .replace(Regex("https?://\\S+"), "a link")
  .replace(Regex("[*_#`>~|]"), "")
  .replace(Regex("^\\s*[-•]\\s+", RegexOption.MULTILINE), "")
  .replace(Regex("[\\p{So}\\p{Cs}\\x{FE0F}\\x{200D}]"), "")
  .replace("I/O", "I O")
  .replace(Regex("\\s+"), " ")
  .trim()
