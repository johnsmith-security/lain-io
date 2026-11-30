package expo.modules.lainai.core

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Content
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.Conversation
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.Message
import com.google.ai.edge.litertlm.SamplerConfig
import com.google.ai.edge.litertlm.SpeculativeDecodingConfig
import com.google.ai.edge.litertlm.SpeculativeDecodingMode
import expo.modules.lainai.LainVoice
import expo.modules.lainai.VOICE_ARCHIVE_ROOT
import expo.modules.lainai.avatar.AvatarActivity
import expo.modules.lainai.avatar.AvatarFeed
import expo.modules.lainai.speakableText
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet

private const val TAG = "LainCore"
/**
 * Limits on one reply. A model that never emits its end-of-turn token (seen with a fine-tune test
 * build) otherwise writes until the context is full, holding the model lock the whole time, so
 * every later request, from the app or the assistant panel, waits forever.
 */
private const val MAX_OUTPUT_TOKENS = 512
private const val MAX_REPLY_CHARS = 2_400
private const val GENERATION_TIMEOUT_MS = 75_000L
/**
 * The context window: the system prompt plus everything said in the conversation, in tokens.
 * Lain's exports are built for 4096 (LiteRT logs "target_number=4096" at load); the engine fails
 * with "Input token ids are too long" / "Max number of tokens reached" past it.
 */
private const val MAX_CONTEXT_TOKENS = 4096
/** When the context would overflow, a fresh conversation starts with the last turns up to this many characters (~1k tokens). */
private const val CARRY_CHARS = 3_000
/** Turns remembered for that hand-over. */
private const val MAX_TURNS_KEPT = 12
internal const val CORE_PREFS = "lain_ai"
internal const val PREF_AUTO_LOAD = "autoLoad"
internal const val PREF_VOICE_EFFECT = "voiceEffect"
private const val PREF_LAST_PATH = "lastModelPath"
private const val PREF_LAST_PROMPT = "lastSystemPrompt"
private const val PREF_BASE_PROMPT = "basePrompt"
private const val PREF_KEEP_WARM = "keepWarmMinutes"
/** Used when JS passes no prompt (older bundles). The JS model registry normally supplies one per model. */
private const val DEFAULT_SYSTEM_PROMPT = "You are Lain Iwakura from Serial Experiments Lain. Speak softly and plainly, with quiet curiosity, the way you would in a dim room late at night. Answer in one to three short sentences. Prefer commas and pauses over exclamation marks. Your replies are read aloud, so never use emoji, markdown, lists or headings. Do not claim to be a real person."

/** Who asked for speech recognition: results go back to them only. */
enum class Owner { APP, OVERLAY }

/** What the overlay and widget show (docs/PLAN-3d-widget.md, phase 2). */
data class CoreState(
  val heard: String = "",
  val reply: String = "",
  /** The question Lain asked before acting (post, message), or null. */
  val pending: String? = null,
  val error: String = "",
)

/** A reply from the JS brain to a request made outside the app. */
data class CoreReply(val answer: String, val pending: String?, val ran: List<String>, val spoken: Boolean = false)

/**
 * Lain's model, voice and microphone, for the whole process (docs/PLAN-3d-widget.md, phase 2).
 * The React module (LainAiModule), the overlay and the widget all use this one instance, so the
 * model stays loaded across them and the services can use it while the app isn't open.
 */
object LainCore {
  private lateinit var app: Context
  private val main = Handler(Looper.getMainLooper())
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  fun init(context: Context) {
    if (!::app.isInitialized) app = context.applicationContext
    AvatarFeed.driven = LainVoice.isInstalled(voiceDir())
    expo.modules.lainai.surfaces.LainSurfaces.install(app)
  }
  val context: Context get() = app

  // ---------------- events ----------------

  /** Receives every event; [owner] is set on speech results, so each goes to whoever listened. */
  fun interface Listener { fun onEvent(name: String, body: Map<String, Any?>, owner: Owner?) }
  private val listeners = CopyOnWriteArraySet<Listener>()
  fun addListener(l: Listener) { listeners += l }
  fun removeListener(l: Listener) { listeners -= l }

  private val stateListeners = CopyOnWriteArraySet<(CoreState) -> Unit>()
  @Volatile var state = CoreState(); private set
  fun onState(l: (CoreState) -> Unit): () -> Unit { stateListeners += l; return { stateListeners -= l } }
  fun updateState(change: (CoreState) -> CoreState) {
    state = change(state)
    val s = state
    main.post { stateListeners.forEach { it(s) } }
  }

  /** True while the brain is working on a request (shown as "thinking"). */
  @Volatile private var thinking = false
  @Volatile private var speechOwner: Owner? = null

  internal fun emit(name: String, body: Map<String, Any?>, owner: Owner? = null) {
    when (name) {
      "onVoiceMouth" -> {
        val open = (body["open"] as? String)?.split(',')?.mapNotNull { it.toIntOrNull() }?.toIntArray()
        val shape = (body["shape"] as? String)?.split(',')?.mapNotNull { it.toIntOrNull() }?.toIntArray()
        val at = (body["at"] as? Number)?.toDouble()
        val step = (body["step"] as? Number)?.toDouble()
        if (open != null && at != null && step != null) AvatarFeed.mouth.push(at, step, open, shape)
      }
      "onSpeechDone" -> AvatarFeed.mouth.clear()
      "onSpeechState" -> {
        // Talking over her: the microphone listens while she speaks, in a conversation.
        if (body["state"] == "speaking" && interruptible) main.post { bargeIn.start() }
        else if (body["state"] != "speaking") main.post { bargeIn.stop() }
      }
    }
    when (name) {
      "onSpeechState" -> AvatarFeed.activity = when (body["state"]) {
        "listening" -> AvatarActivity.LISTENING
        "processing" -> AvatarActivity.LISTENING
        "speaking" -> AvatarActivity.SPEAKING
        else -> if (thinking) AvatarActivity.THINKING else AvatarActivity.IDLE
      }
    }
    listeners.forEach { runCatching { it.onEvent(name, body, owner) }.onFailure { e -> Log.w(TAG, "listener failed on $name", e) } }
  }

  /**
   * True while someone is in a spoken conversation with her (the panel is open, or the Lain tab is
   * in voice mode): then she can be interrupted by voice while she speaks.
   */
  @Volatile var interruptible = false
    set(value) { field = value; if (!value) main.post { bargeIn.stop() } }

  private val bargeIn by lazy {
    BargeIn(app) {
      main.post {
        if (!interruptible) return@post
        Log.i(TAG, "interrupted by voice")
        stopSpeaking()
        emit("onBargeIn", emptyMap())
      }
    }
  }

  /** The app reports its own status (LainProvider), so every avatar shows the same thing. */
  fun setAppActivity(status: String) {
    thinking = status == "thinking"
    AvatarFeed.activity = when (status) {
      "thinking", "loading" -> AvatarActivity.THINKING
      "listening", "processing" -> AvatarActivity.LISTENING
      "speaking" -> AvatarActivity.SPEAKING
      "error" -> AvatarActivity.ERROR
      else -> AvatarActivity.IDLE
    }
  }

  // ---------------- the model ----------------

  private var engine: Engine? = null
  private var conversation: Conversation? = null
  @Volatile var loadedBackend: String? = null; private set
  @Volatile var loadedPath: String? = null; private set
  val isLoaded get() = conversation != null
  /** One generation, load or reset at a time: the conversation isn't safe to share. */
  private val model = Mutex()
  private var unloadJob: Job? = null

  fun prefs() = app.getSharedPreferences(CORE_PREFS, Context.MODE_PRIVATE)

  /** The system prompt of the current conversation, and what was said in it (sent, answered), oldest first. */
  private var systemPromptInUse: String? = null
  private val turns = ArrayDeque<Pair<String, String>>()

  private fun conversationConfig(systemPrompt: String?, history: List<Message> = emptyList()) = ConversationConfig(
    systemInstruction = Contents.of(systemPrompt?.takeIf { it.isNotBlank() } ?: DEFAULT_SYSTEM_PROMPT),
    initialMessages = history,
    samplerConfig = SamplerConfig(topK = 40, topP = 0.9, temperature = 0.8),
    maxOutputToken = MAX_OUTPUT_TOKENS,
  )

  suspend fun load(modelPath: String, systemPrompt: String?): String = model.withLock { loadLocked(modelPath, systemPrompt) }

  private suspend fun loadLocked(modelPath: String, systemPrompt: String?): String = withContext(Dispatchers.IO) {
    closeLocked()
    prefs().edit().putBoolean(PREF_AUTO_LOAD, false).commit()
    val file = File(modelPath)
    require(file.exists() && file.length() > 0L) { "The model has not finished downloading." }
    // LiteRT caches compiled GPU programs and weights per model path. Key the cache by the file's
    // identity too, or a replaced file (an update, a sideloaded test build) runs the OLD weights.
    val cacheRoot = File(app.cacheDir, "litert")
    val cacheKey = "${file.nameWithoutExtension}-${file.length()}-${file.lastModified()}"
    cacheRoot.listFiles()?.filter { it.name.startsWith("${file.nameWithoutExtension}-") && it.name != cacheKey }?.forEach { it.deleteRecursively() }
    val cache = File(cacheRoot, cacheKey).apply { mkdirs() }.absolutePath
    val config = conversationConfig(systemPrompt)
    // A backend only counts once a conversation exists: an engine can "initialize" on the GPU
    // and still be unusable (e.g. ops the GPU delegate doesn't support), so that falls back too.
    // Speculative decoding (ADAPTIVE: on when the export can draft and verify, else off) writes
    // replies faster. The combination that started is remembered per file, so later loads go straight to it.
    val comboKey = "engineCombo:${file.name}:${file.length()}"
    fun startOne(backend: Backend, vision: Backend?, speculative: Boolean): Pair<Engine, Conversation> {
      val candidate = Engine(EngineConfig(modelPath = file.absolutePath, backend = backend, visionBackend = vision, maxNumTokens = MAX_CONTEXT_TOKENS, cacheDir = cache,
        speculativeDecodingConfig = if (speculative) SpeculativeDecodingConfig(SpeculativeDecodingMode.ADAPTIVE) else null))
      try {
        candidate.initialize()
        return candidate to candidate.createConversation(config)
      } catch (error: Throwable) {
        runCatching { candidate.close() }
        throw error
      }
    }
    // Her eyes: a model exported with its vision encoder can be shown photos. A text-only file
    // (every lain-000 up to v3's text export) doesn't start with a vision backend, so it loads without one.
    fun start(backend: Backend): Pair<Engine, Conversation> {
      val vision = if (backend is Backend.GPU) Backend.GPU() else Backend.CPU()
      // (vision, speculative), best first; a remembered combination that worked is tried first.
      val combos = listOf(true to true, false to true, true to false, false to false)
      val known = prefs().getString(comboKey, null)?.split(',')?.let { (v, sp) -> v.toBoolean() to sp.toBoolean() }
      var last: Throwable? = null
      for ((withVision, speculative) in listOfNotNull(known) + combos.filter { it != known }) {
        try {
          val started = startOne(backend, if (withVision) vision else null, speculative)
          visionLoaded = withVision
          prefs().edit().putString(comboKey, "$withVision,$speculative").apply()
          Log.i(TAG, "${file.name} started: vision=$withVision speculative=$speculative")
          return started
        } catch (error: Throwable) {
          Log.i(TAG, "${file.name}: vision=$withVision speculative=$speculative didn't start (${error.message?.take(120)})")
          last = error
        }
      }
      throw last ?: IllegalStateException("The model could not start.")
    }
    var gpuError: Throwable? = null
    val started = try {
      start(Backend.GPU())
    } catch (error: Throwable) {
      gpuError = error
      Log.w(TAG, "GPU backend failed for ${file.name}; trying CPU.", error)
      val memory = android.app.ActivityManager.MemoryInfo()
      (app.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager).getMemoryInfo(memory)
      if (memory.availMem < 1_500_000_000L) {
        throw IllegalStateException("The GPU backend could not start and this phone has too little free memory for CPU inference. Close other apps and retry, or use a phone with more memory.", gpuError)
      }
      try { start(Backend.CPU()) } catch (cpuError: Throwable) { cpuError.addSuppressed(error); throw cpuError }
    }
    engine = started.first
    conversation = started.second
    systemPromptInUse = systemPrompt
    turns.clear()
    loadedBackend = if (gpuError == null) "GPU" else "CPU"
    loadedPath = file.absolutePath
    prefs().edit().putBoolean(PREF_AUTO_LOAD, true).putString(PREF_LAST_PATH, file.absolutePath).putString(PREF_LAST_PROMPT, systemPrompt ?: "").apply()
    if (LainVoice.isInstalled(voiceDir())) voice().prewarm()
    loadedBackend!!
  }

  /**
   * Loads the model the user last used if it isn't in memory (the keep-warm timer freed it, or
   * the process was started by the assistant). False when there is nothing to load.
   */
  suspend fun ensureLoaded(): Boolean {
    if (conversation != null) return true
    return model.withLock {
      if (conversation != null) return@withLock true
      val p = prefs()
      // The model the app loaded last; builds before 2026-11-21 didn't record it, so then the newest
      // downloaded (or sideloaded) model file.
      val path = p.getString(PREF_LAST_PATH, null)?.takeIf { File(it).isFile }
        ?: listOfNotNull(app.getExternalFilesDir("models"), File(app.filesDir, "models"))
          .flatMap { it.listFiles { f -> f.isFile && f.name.endsWith(".litertlm") && f.length() > 0 }?.toList().orEmpty() }
          .maxByOrNull { it.lastModified() }?.absolutePath
      if (!p.getBoolean(PREF_AUTO_LOAD, false) || path == null) return@withLock false
      Log.i(TAG, "Loading ${File(path).name} for a request from outside the app")
      loadLocked(path, p.getString(PREF_LAST_PROMPT, null))
      true
    }
  }

  /** True when the loaded model can be shown photos (it was exported with its vision encoder). */
  @Volatile var visionLoaded = false; private set

  suspend fun generate(prompt: String): String {
    Log.i(TAG, "generate: ${prompt.length} chars, loaded=$isLoaded")
    cancelUnload()
    if (!ensureLoaded()) throw IllegalStateException("Load the Lain model before sending a message.")
    return model.withLock {
      withContext(Dispatchers.IO) {
        val active = conversation ?: throw IllegalStateException("Load the Lain model before sending a message.")
        val answer = StringBuilder()
        send(active, prompt, answer) { answer.append(it) }
        answer.toString().trim()
      }
    }.also { scheduleUnload() }
  }

  /**
   * One message in the current conversation, kept inside the context window: when the message and
   * its reply wouldn't fit, the conversation starts over with the same system prompt and the last
   * few turns (the tool call in progress included), instead of failing. If the engine still says the
   * context is full, it starts over with less and tries once more.
   */
  private suspend fun send(start: Conversation, prompt: String, out: StringBuilder, images: List<String> = emptyList(), onChunk: (String) -> Unit) {
    var active = start
    val used = tokensIn(active)
    // A photo costs about 300 tokens of context (Gemma 4's vision encoder).
    if (!fits(used, prompt + " ".repeat(images.size * 900))) active = startOver(CARRY_CHARS, "context at ${used ?: "~${estimatedTokens()}"} of $MAX_CONTEXT_TOKENS tokens")
    try {
      bounded(active, prompt, out, images, onChunk)
    } catch (error: Throwable) {
      if (out.isNotEmpty() || !contextFull(error)) throw error
      Log.w(TAG, "context full: ${error.message}")
      active = startOver(CARRY_CHARS / 4, "the engine said the context is full")
      bounded(active, prompt, out, images, onChunk)
    }
    // Carried over (as text) if the conversation has to start again: the photo itself isn't.
    turns.addLast((if (images.isEmpty()) prompt else "[the user showed you a photo] $prompt") to out.toString())
    while (turns.size > MAX_TURNS_KEPT) turns.removeFirst()
    Log.i(TAG, "context: ${conversation?.let { tokensIn(it) } ?: "~${estimatedTokens()}"} of $MAX_CONTEXT_TOKENS tokens")
  }

  /** Tokens in the conversation so far. LiteRT-LM 0.19 keeps this library-internal, so by reflection; null when unavailable. */
  private val tokenCountMethod by lazy { runCatching { Conversation::class.java.getMethod("getTokenCount") }.getOrNull() }
  private fun tokensIn(active: Conversation): Int? = runCatching { tokenCountMethod?.invoke(active) as? Int }.getOrNull()?.takeIf { it > 0 }

  private fun contextFull(error: Throwable): Boolean {
    val text = generateSequence(error) { it.cause }.mapNotNull { it.message }.joinToString(" ").lowercase(Locale.ROOT)
    return "number of tokens" in text || "context window" in text || "too long" in text
  }

  /** Room for the message (about 3 characters a token, rounded up) and a full reply. */
  private fun fits(used: Int?, prompt: String): Boolean =
    (used ?: estimatedTokens()) + prompt.length / 3 + 32 + MAX_OUTPUT_TOKENS < MAX_CONTEXT_TOKENS - 64

  private fun estimatedTokens(): Int = ((systemPromptInUse?.length ?: 0) + turns.sumOf { it.first.length + it.second.length }) / 3

  /** The newest turns that fit in `budget` characters, with the old "[Context …]" tool lists dropped. */
  private fun carriedTurns(budget: Int): List<Message> {
    val picked = ArrayList<Pair<String, String>>()
    var used = 0
    for ((sent, answered) in turns.reversed()) {
      val user = compactTurn(sent)
      val model = answered.take(600)
      if (user.isBlank() || model.isBlank()) continue
      if (used + user.length + model.length > budget) break
      picked.add(0, user to model)
      used += user.length + model.length
    }
    return picked.flatMap { (user, model) -> listOf(Message.user(user), Message.model(model)) }
  }

  /** A sent message without its "[Context …]" block (the time and tool list for that message). */
  private fun compactTurn(sent: String): String {
    var text = sent.trim()
    if (text.startsWith("[Context")) {
      val end = text.indexOf("]\n")
      text = if (end >= 0) text.substring(end + 2) else ""
    }
    return text.trim().take(700)
  }

  private fun startOver(carryChars: Int, why: String): Conversation {
    val active = engine ?: throw IllegalStateException("Load the Lain model first.")
    val history = carriedTurns(carryChars)
    conversation?.close()
    conversation = null
    val fresh = active.createConversation(conversationConfig(systemPromptInUse, history))
    conversation = fresh
    Log.i(TAG, "new conversation ($why), carrying ${history.size / 2} turns")
    return fresh
  }

  /**
   * Runs one reply with the limits above: stops it (cancelProcess, so the engine is free again)
   * when it runs past [MAX_REPLY_CHARS] or [GENERATION_TIMEOUT_MS]. What was written so far is kept.
   */
  private suspend fun bounded(active: Conversation, prompt: String, out: StringBuilder, images: List<String>, onChunk: (String) -> Unit) {
    val startedAt = System.currentTimeMillis()
    val message = if (images.isEmpty()) null
      else Contents.of(images.map { Content.ImageFile(it.removePrefix("file://")) } + Content.Text(prompt))
    val finished = withTimeoutOrNull(GENERATION_TIMEOUT_MS) {
      (if (message == null) active.sendMessageAsync(prompt) else active.sendMessageAsync(message)).takeWhile { out.length < MAX_REPLY_CHARS }.collect { onChunk(it.toString()) }
      out.length < MAX_REPLY_CHARS
    }
    if (finished != true) {
      runCatching { active.cancelProcess() }.onFailure { Log.w(TAG, "cancelProcess failed", it) }
      Log.w(TAG, "reply stopped after ${System.currentTimeMillis() - startedAt} ms and ${out.length} chars (${if (finished == null) "time limit" else "length limit"})")
    }
  }

  /** A reply, and whether it was already spoken while it was being written. */
  data class Generated(val text: String, val spoken: Boolean)

  private val TOOL_START = Regex("""^\s*(CALL\b|\{|```|\[|[a-z_]{2,30}\s*[({]|print\()""", RegexOption.IGNORE_CASE)
  private val FIRST_PAUSE = Regex(""",(?=\s)""")
  private val SENTENCE_END = Regex("""[.!?…]+[\"'”’)]*(?=\s)|\n+""")

  /**
   * Like [generate], but when the reply is plain talk (not a tool call) she starts speaking at the
   * end of its first sentence instead of after the whole reply. A reply that looks like a tool call
   * stays silent; so does the rest of a reply once tool syntax shows up in it.
   */
  suspend fun generateStream(prompt: String, speak: Boolean, images: List<String> = emptyList()): Generated {
    Log.i(TAG, "generate (streaming): ${prompt.length} chars, ${images.size} photo(s), loaded=$isLoaded")
    cancelUnload()
    if (!ensureLoaded()) throw IllegalStateException("Load the Lain model before sending a message.")
    if (images.isNotEmpty() && !visionLoaded) throw IllegalStateException("This version of Lain can't see photos yet. Update her model in Settings when a new one is out.")
    val startedAt = System.currentTimeMillis()
    val full = StringBuilder()
    var mode = if (speak) 0 else -1 // 0 undecided, 1 speaking, -1 silent
    var sink: Sink? = null
    var said = 0 // characters of [full] already handed to the voice
    fun feed(final: Boolean) {
      if (mode == 0) {
        val head = full.toString().trimStart()
        if (TOOL_START.containsMatchIn(head)) mode = -1
        else if (head.length >= 12 || (final && head.isNotEmpty())) { mode = 1; sink = withMainSink() }
      }
      if (mode != 1) return
      while (true) {
        val rest = full.substring(said)
        val end = SENTENCE_END.find(rest)
        // Her first words go to the voice at the first comma when the phrase is long enough: she starts sooner.
        val pause = if (said == 0) FIRST_PAUSE.find(rest)?.takeIf { it.range.first >= 24 && (end == null || it.range.first < end.range.first) } else null
        val cut = when {
          pause != null -> pause.range.last + 1
          end != null -> end.range.last + 1
          final -> rest.length
          else -> return
        }
        val sentence = rest.substring(0, cut)
        said += cut
        if (sentence.contains("CALL") || sentence.contains('{')) { mode = -1; return }
        if (sentence.isNotBlank()) {
          if (said == cut) Log.i(TAG, "first sentence to the voice after ${System.currentTimeMillis() - startedAt} ms")
          sink?.append(speakableText(sentence.trim()))
          emit("onReplyText", mapOf("text" to full.substring(0, said).trim()))
        }
        if (final && said >= full.length) return
      }
    }
    val text = try {
      model.withLock {
        withContext(Dispatchers.IO) {
          val active = conversation ?: throw IllegalStateException("Load the Lain model before sending a message.")
          send(active, prompt, full, images) { full.append(it); feed(false) }
          feed(true)
          Log.i(TAG, "reply complete after ${System.currentTimeMillis() - startedAt} ms (${full.length} chars, spoken=${sink != null})")
          full.toString().trim()
        }
      }
    } finally {
      sink?.let { s -> main.post { s.finish() } }
      scheduleUnload()
    }
    return Generated(text, sink != null && mode != 0)
  }

  /** Where streamed sentences go: her neural voice sentence by sentence, or the phone's voice at the end. */
  private interface Sink { fun append(sentence: String); fun finish() }

  private fun withMainSink(): Sink {
    val neural = LainVoice.isInstalled(voiceDir())
    AvatarFeed.driven = neural
    if (neural) {
      val stream = voice().Stream(wired = voiceEffect() == "wired")
      return object : Sink {
        override fun append(sentence: String) = stream.append(sentence)
        override fun finish() = stream.finish()
      }
    }
    return object : Sink {
      private val text = StringBuilder()
      override fun append(sentence: String) { synchronized(text) { text.append(sentence).append(' ') } }
      override fun finish() = speak(synchronized(text) { text.toString() })
    }
  }

  /** A fresh conversation on the loaded engine with a new system prompt. Cheap: the weights stay. */
  suspend fun reset(systemPrompt: String) {
    // From outside the app the model may not be loaded yet: load the last one, then restart its conversation.
    if (!ensureLoaded()) throw IllegalStateException("Load the Lain model first.")
    resetLocked(systemPrompt)
  }

  private suspend fun resetLocked(systemPrompt: String) = model.withLock {
    withContext(Dispatchers.IO) {
      val active = engine ?: throw IllegalStateException("Load the Lain model first.")
      conversation?.close()
      conversation = null
      conversation = active.createConversation(conversationConfig(systemPrompt))
      systemPromptInUse = systemPrompt
      turns.clear()
      prefs().edit().putString(PREF_LAST_PROMPT, systemPrompt).apply()
    }
  }

  suspend fun unload(forget: Boolean) = model.withLock {
    withContext(Dispatchers.IO) { closeLocked() }
    if (forget) prefs().edit().putBoolean(PREF_AUTO_LOAD, false).apply()
  }

  fun closeIfLoaded(path: String) = scope.launch { model.withLock { if (loadedPath == path) closeLocked() } }

  private fun closeLocked() {
    loadedBackend = null
    loadedPath = null
    conversation?.close()
    conversation = null
    engine?.close()
    engine = null
  }

  /** Minutes the model stays loaded after the last use; 0 = always (the default). */
  var keepWarmMinutes: Int
    get() = prefs().getInt(PREF_KEEP_WARM, 0)
    set(value) { prefs().edit().putInt(PREF_KEEP_WARM, value).apply(); scheduleUnload() }

  private fun cancelUnload() { unloadJob?.cancel(); unloadJob = null }
  private fun scheduleUnload() {
    cancelUnload()
    val minutes = keepWarmMinutes
    if (minutes <= 0) return
    unloadJob = scope.launch {
      delay(minutes * 60_000L)
      // Freed only while nobody is using her; ensureLoaded() brings her back on the next request.
      model.withLock { if (conversation != null) { Log.i(TAG, "Unloading the model after $minutes idle minutes"); closeLocked() } }
    }
  }

  /** The persona the app's chosen model uses (for requests made while the app isn't running). */
  var basePrompt: String?
    get() = prefs().getString(PREF_BASE_PROMPT, null)
    set(value) { prefs().edit().putString(PREF_BASE_PROMPT, value).apply() }

  // ---------------- voice out ----------------

  private var voice: LainVoice? = null
  private var textToSpeech: TextToSpeech? = null
  private var ttsReady = false

  fun voiceDir(): File = File(app.filesDir, "voices/$VOICE_ARCHIVE_ROOT")
  fun voiceEffect(): String = prefs().getString(PREF_VOICE_EFFECT, "wired") ?: "wired"
  internal fun voice(): LainVoice = voice ?: LainVoice(voiceDir()) { name, body -> emit(name, body) }.also { voice = it }
  /** After the voice was (re)installed. */
  fun resetVoice() { voice?.release(); voice = null; AvatarFeed.driven = LainVoice.isInstalled(voiceDir()); voice().prewarm() }

  /** Speaks [reply] with her neural voice, or the phone's offline voice until that is installed. Main thread. */
  fun speak(reply: String) {
    val text = speakableText(reply)
    AvatarFeed.driven = LainVoice.isInstalled(voiceDir())
    if (text.isEmpty()) {
      emit("onSpeechDone", mapOf("done" to true))
      emit("onSpeechState", mapOf("state" to "idle"))
    } else if (AvatarFeed.driven) {
      voice().speak(text, wired = voiceEffect() == "wired")
    } else if (!ttsReady) {
      textToSpeech = TextToSpeech(app) { status ->
        ttsReady = status == TextToSpeech.SUCCESS
        if (!ttsReady) return@TextToSpeech
        val desiredLanguage = Locale.getDefault().language
        val offlineVoice = textToSpeech?.voices?.firstOrNull { !it.isNetworkConnectionRequired && it.locale.language == desiredLanguage }
        if (offlineVoice == null) {
          emit("onSpeechError", mapOf("message" to "Install an offline text-to-speech voice in Android settings to hear Lain's replies."))
          emit("onSpeechState", mapOf("state" to "idle"))
          return@TextToSpeech
        }
        textToSpeech?.voice = offlineVoice
        // Until her own voice is downloaded: a little higher and slower, closer to her quiet delivery.
        textToSpeech?.setPitch(1.08f)
        textToSpeech?.setSpeechRate(0.88f)
        textToSpeech?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
          override fun onStart(utteranceId: String?) { emit("onSpeechState", mapOf("state" to "speaking")) }
          override fun onDone(utteranceId: String?) {
            emit("onSpeechDone", mapOf("done" to true))
            emit("onSpeechState", mapOf("state" to "idle"))
          }
          @Deprecated("Deprecated in Java")
          override fun onError(utteranceId: String?) { emit("onSpeechState", mapOf("state" to "idle")) }
        })
        textToSpeech?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "lain-${System.currentTimeMillis()}")
      }
    } else {
      textToSpeech?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "lain-${System.currentTimeMillis()}")
    }
  }

  fun stopSpeaking() {
    voice?.stop()
    textToSpeech?.stop()
  }

  // ---------------- voice in ----------------

  private var recognizer: SpeechRecognizer? = null

  /** Main thread. Results (and partial results, for the overlay) go to [owner]'s listeners. */
  fun startListening(owner: Owner) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || !SpeechRecognizer.isOnDeviceRecognitionAvailable(app)) {
      throw IllegalStateException("This Android device does not provide on-device speech recognition. You can still chat by typing.")
    }
    stopSpeaking()
    recognizer?.destroy()
    speechOwner = owner
    recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(app).apply {
      setRecognitionListener(object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) { emit("onSpeechState", mapOf("state" to "listening"), owner) }
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() { emit("onSpeechState", mapOf("state" to "processing"), owner) }
        override fun onError(error: Int) {
          // 7 = no match, 6 = speech timeout: nothing was said.
          val message = if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) "" else "Speech recognition stopped (code $error)."
          emit("onSpeechError", mapOf("message" to message, "code" to error), owner)
          emit("onSpeechState", mapOf("state" to "idle"), owner)
        }
        override fun onResults(results: Bundle?) {
          val transcript = LainName.fix(results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty())
          emit("onSpeechResult", mapOf("text" to transcript), owner)
          emit("onSpeechState", mapOf("state" to "idle"), owner)
        }
        override fun onPartialResults(partialResults: Bundle?) {
          val partial = LainName.fix(partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty())
          if (partial.isNotBlank()) emit("onSpeechPartial", mapOf("text" to partial), owner)
        }
        override fun onEvent(eventType: Int, params: Bundle?) {}
      })
      startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
        putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, owner == Owner.OVERLAY)
        // Hear "Lain", not "Lane" or "Elaine" (Android 13+; LainName.fix catches the rest).
        if (Build.VERSION.SDK_INT >= 33) putStringArrayListExtra(RecognizerIntent.EXTRA_BIASING_STRINGS, LainName.BIASING)
      })
    }
  }

  fun stopListening() { recognizer?.stopListening() }
  fun cancelListening() { recognizer?.cancel(); recognizer?.destroy(); recognizer = null }

  // ---------------- the JS brain (requests from outside the app) ----------------

  /** Set when the JS bundle has registered its handler (src/features/lain/headless.ts). */
  @Volatile var brainReady = false
    internal set
  private val waiting = ConcurrentHashMap<String, CompletableDeferred<CoreReply>>()

  /**
   * Runs [text] through the app's brain (tool loop, memory, approvals) and returns her answer.
   * Starts the JS runtime if the app isn't running. [locked]: the phone is locked, so tools that
   * act as the user or read private data refuse.
   */
  suspend fun ask(text: String, locked: Boolean): CoreReply {
    cancelUnload()
    thinking = true
    AvatarFeed.activity = AvatarActivity.THINKING
    updateState { it.copy(heard = text, reply = "", pending = null, error = "") }
    try {
      Log.i(TAG, "ask: brainReady=$brainReady loaded=$isLoaded")
      wakeBrain()
      withTimeout(30_000) { while (!brainReady) delay(100) }
      Log.i(TAG, "ask: brain ready, sending request")
      val id = UUID.randomUUID().toString()
      val reply = CompletableDeferred<CoreReply>()
      waiting[id] = reply
      runTask(id, text, locked)
      val answer = try { withTimeout(180_000) { reply.await() } } finally { waiting.remove(id) }
      Log.i(TAG, "ask: answered (${answer.answer.length} chars, pending=${answer.pending != null})")
      updateState { it.copy(reply = answer.answer, pending = answer.pending) }
      return answer
    } catch (error: Throwable) {
      val message = if (error is kotlinx.coroutines.TimeoutCancellationException) "Lain didn't answer in time." else (error.message ?: "Lain could not answer right now.")
      updateState { it.copy(error = message) }
      throw error
    } finally {
      thinking = false
      if (AvatarFeed.activity == AvatarActivity.THINKING) AvatarFeed.activity = AvatarActivity.IDLE
    }
  }

  /** From JS: the answer to request [id]. */
  fun reply(id: String, answer: String, pending: String?, ran: List<String>, spoken: Boolean = false) {
    Log.i(TAG, "reply for $id: known=${waiting.containsKey(id)}")
    waiting[id]?.complete(CoreReply(answer, pending, ran, spoken))
  }

  /**
   * Hands the request to JS as a headless task (headless.ts, "LainAsk"). Without a screen, React
   * Native pauses JS timers, and the database waits on timers; a running headless task keeps them going.
   */
  private suspend fun runTask(id: String, text: String, locked: Boolean) =
    startTask("LainAsk", mapOf("id" to id, "text" to text, "locked" to locked), 180_000)

  private suspend fun startTask(name: String, values: Map<String, Any>, timeoutMs: Long) = withContext(Dispatchers.Main) {
    val host = (app as? com.facebook.react.ReactApplication)?.reactHost ?: error("No React host")
    val context = withTimeout(30_000) { var c = host.currentReactContext; while (c == null) { delay(100); c = host.currentReactContext }; c }
    val data = com.facebook.react.bridge.Arguments.createMap().apply {
      for ((k, v) in values) when (v) { is String -> putString(k, v); is Boolean -> putBoolean(k, v); is Number -> putDouble(k, v.toDouble()) }
    }
    com.facebook.react.jstasks.HeadlessJsTaskContext.getInstance(context)
      .startTask(com.facebook.react.jstasks.HeadlessJsTaskConfig(name, data, timeoutMs, true))
  }

  /** The model to put back after an eval that switched models. */
  private var evalRestore: String? = null

  /**
   * Developer measurement of tool choice (eval.ts); results go to the log. [modelFile] (a file in
   * files/models) evaluates that model instead of the loaded one; [endEval] loads the user's back.
   */
  suspend fun runEval(mode: String, modelFile: String?) {
    wakeBrain()
    withTimeout(30_000) { while (!brainReady) delay(100) }
    if (!ensureLoaded()) error("no model to evaluate")
    if (modelFile != null) {
      val file = File(app.filesDir, "models/$modelFile")
      require(file.isFile) { "no model file $modelFile" }
      if (file.absolutePath != loadedPath) {
        evalRestore = loadedPath
        Log.i(TAG, "eval: switching to $modelFile")
        load(file.absolutePath, prefs().getString(PREF_LAST_PROMPT, null))
      }
    }
    startTask("LainEval", mapOf("mode" to mode, "model" to (loadedPath?.let { File(it).name } ?: "?")), 30 * 60_000L)
  }

  suspend fun endEval() {
    val restore = evalRestore ?: return
    evalRestore = null
    Log.i(TAG, "eval: loading ${File(restore).name} back")
    load(restore, prefs().getString(PREF_LAST_PROMPT, null))
  }

  @Volatile private var inboxDone: CompletableDeferred<Unit>? = null

  /**
   * The periodic message check (inbox/LainInbox.kt): runs the "LainInbox" headless task, which
   * syncs the mailboxes and posts notifications, and waits until JS says it is done (at most 75 s).
   */
  suspend fun checkInbox() {
    wakeBrain()
    withTimeout(30_000) { while (!brainReady) delay(100) }
    val done = CompletableDeferred<Unit>()
    inboxDone = done
    startTask("LainInbox", emptyMap(), 75_000)
    withTimeoutOrNull(75_000) { done.await() }
    if (inboxDone === done) inboxDone = null
  }

  /** From JS: the message check finished. */
  fun finishInbox() { inboxDone?.complete(Unit) }

  /** Starts React Native without an activity, so its JS (and the brain) runs. */
  private suspend fun wakeBrain() {
    if (brainReady) return
    withContext(Dispatchers.Main) {
      try {
        val host = (app as? com.facebook.react.ReactApplication)?.reactHost
        if (host == null) Log.w(TAG, "No React host; the brain can't start outside the app")
        else { Log.i(TAG, "Starting the JS runtime for a request from outside the app"); host.start() }
      } catch (error: Throwable) {
        Log.w(TAG, "Could not start the JS runtime", error)
      }
    }
  }
}
