package expo.modules.lainai

import android.content.Intent
import android.os.Build
import android.os.StatFs
import android.os.Bundle
import android.util.Log
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.core.os.bundleOf
import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.Conversation
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.SamplerConfig
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale

private const val MODEL_DOWNLOAD_TAG = "LainAiDownload"
private const val PREFS = "lain_ai"
// Set after the user loads the model once; the app then loads it on every launch.
// Cleared while a load is in progress, so a load that crashes the process can't loop.
private const val PREF_AUTO_LOAD = "autoLoad"
private const val PREF_VOICE_EFFECT = "voiceEffect"
private const val DEFAULT_MODEL_FILE = "gemma-4-E2B-it.litertlm"
/** Used when JS passes no prompt (older bundles). The JS model registry normally supplies one per model. */
private const val DEFAULT_SYSTEM_PROMPT = "You are Lain Iwakura from Serial Experiments Lain. Speak softly and plainly, with quiet curiosity, the way you would in a dim room late at night. Answer in one to three short sentences. Prefer commas and pauses over exclamation marks. Your replies are read aloud, so never use emoji, markdown, lists or headings. Do not claim to be a real person."

class LainAiModule : Module() {
  private var engine: Engine? = null
  private var conversation: Conversation? = null
  private var speechRecognizer: SpeechRecognizer? = null
  private var textToSpeech: TextToSpeech? = null
  private var ttsReady = false
  private var loadedBackend: String? = null
  private var loadedPath: String? = null
  private var voice: LainVoice? = null
  /** One voice download/unpack at a time; a second caller waits and then finds it installed. */
  private val voiceInstall = Mutex()

  override fun definition() = ModuleDefinition {
    Name("LainAi")
    Events("onModelDownloadProgress", "onVoiceDownloadProgress", "onVoiceMouth", "onSpeechResult", "onSpeechError", "onSpeechState", "onSpeechDone")

    // Several models can be installed side by side (stock Gemma, the Lain fine-tune); each is one
    // .litertlm file in files/models, named by the JS model registry.
    Function("getModelStatus") { fileName: String? ->
      val file = modelFile(fileName)
      mapOf(
        "downloaded" to (file.exists() && file.length() > 0L), "path" to file.absolutePath, "bytes" to file.length(),
        "loaded" to (conversation != null && loadedPath == file.absolutePath), "loadedPath" to loadedPath,
        "backend" to loadedBackend, "autoLoad" to prefs().getBoolean(PREF_AUTO_LOAD, false)
      )
    }

    AsyncFunction("downloadModel") Coroutine { modelUrl: String, fileName: String?, sha256: String?, label: String? ->
      withContext(Dispatchers.IO) {
        val file = modelFile(fileName)
        val path = downloadFile(modelUrl, file, label ?: "Gemma 4 E2B", minFreeBytes = 2_800_000_000L, minBytes = 100_000_000L, progressEvent = "onModelDownloadProgress")
        if (!sha256.isNullOrBlank()) {
          val actual = sha256Of(file)
          if (!actual.equals(sha256, ignoreCase = true)) {
            file.delete()
            throw IllegalStateException("The downloaded model is damaged (checksum mismatch). Please download it again.")
          }
        }
        path
      }
    }

    AsyncFunction("deleteModel") Coroutine { fileName: String ->
      withContext(Dispatchers.IO) {
        val file = modelFile(fileName)
        if (loadedPath == file.absolutePath) closeModel()
        File(file.parentFile, file.name + ".part").delete()
        file.delete()
      }
    }

    Function("getVoiceStatus") {
      mapOf("installed" to LainVoice.isInstalled(voiceDir()), "installing" to voiceInstall.isLocked, "effect" to voiceEffect())
    }

    Function("setVoiceEffect") { effect: String ->
      require(effect == "wired" || effect == "clean") { "Unknown voice effect: $effect" }
      prefs().edit().putString(PREF_VOICE_EFFECT, effect).apply()
      true
    }

    AsyncFunction("downloadVoice") Coroutine { voiceUrl: String ->
      withContext(Dispatchers.IO) { voiceInstall.withLock {
        val dir = voiceDir()
        if (LainVoice.isInstalled(dir)) return@withLock true
        val archive = File(dir.parentFile, "$VOICE_ARCHIVE_ROOT.tar.bz2")
        downloadFile(voiceUrl, archive, "Lain's voice", minFreeBytes = 450_000_000L, minBytes = 50_000_000L, progressEvent = "onVoiceDownloadProgress")
        try {
          LainVoice.install(archive, dir)
        } catch (error: Throwable) {
          archive.delete() // a corrupt archive would fail the same way again
          throw IllegalStateException("Could not unpack Lain's voice: ${error.message ?: error.javaClass.simpleName}", error)
        }
        archive.delete()
        voice?.release()
        voice = null
        lainVoice().prewarm()
        true
      } }
    }

    AsyncFunction("stopSpeaking") {
      voice?.stop()
      textToSpeech?.stop()
      true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("loadModel") Coroutine { modelPath: String, systemPrompt: String? ->
      withContext(Dispatchers.IO) {
        closeModel()
        prefs().edit().putBoolean(PREF_AUTO_LOAD, false).commit()
        val model = File(modelPath)
        require(model.exists() && model.length() > 0L) { "The model has not finished downloading." }
        // LiteRT caches compiled GPU programs and weights per model path. Key the cache by the file's
        // identity too, or a replaced file (an update, a sideloaded test build) runs the OLD weights.
        val cacheRoot = File(requireNotNull(appContext.reactContext).cacheDir, "litert")
        val cacheKey = "${model.nameWithoutExtension}-${model.length()}-${model.lastModified()}"
        cacheRoot.listFiles()?.filter { it.name.startsWith("${model.nameWithoutExtension}-") && it.name != cacheKey }?.forEach { it.deleteRecursively() }
        val cache = File(cacheRoot, cacheKey).apply { mkdirs() }.absolutePath
        val conversationConfig = conversationConfig(systemPrompt)
        // A backend only counts once a conversation exists: an engine can "initialize" on the GPU
        // and still be unusable (e.g. ops the GPU delegate doesn't support), so that falls back too.
        fun start(backend: Backend): Pair<Engine, Conversation> {
          val candidate = Engine(EngineConfig(modelPath = model.absolutePath, backend = backend, cacheDir = cache))
          try {
            candidate.initialize()
            return candidate to candidate.createConversation(conversationConfig)
          } catch (error: Throwable) {
            // close() on an engine that never initialized throws its own error; keep the real one.
            runCatching { candidate.close() }
            throw error
          }
        }
        var gpuError: Throwable? = null
        val started = try {
          start(Backend.GPU())
        } catch (error: Throwable) {
          gpuError = error
          Log.w(MODEL_DOWNLOAD_TAG, "GPU backend failed for ${model.name}; trying CPU.", error)
          val memory = android.app.ActivityManager.MemoryInfo()
          (requireNotNull(appContext.reactContext).getSystemService(android.content.Context.ACTIVITY_SERVICE) as android.app.ActivityManager).getMemoryInfo(memory)
          if (memory.availMem < 1_500_000_000L) {
            throw IllegalStateException("The GPU backend could not start and this phone has too little free memory for CPU inference. Close other apps and retry, or use a phone with more memory.", gpuError)
          }
          try {
            start(Backend.CPU())
          } catch (cpuError: Throwable) {
            cpuError.addSuppressed(error)
            throw cpuError
          }
        }
        engine = started.first
        conversation = started.second
        loadedBackend = if (gpuError == null) "GPU" else "CPU"
        loadedPath = model.absolutePath
        prefs().edit().putBoolean(PREF_AUTO_LOAD, true).apply()
        if (LainVoice.isInstalled(voiceDir())) lainVoice().prewarm()
        mapOf("ready" to true, "backend" to loadedBackend)
      }
    }

    AsyncFunction("generate") Coroutine { prompt: String ->
      withContext(Dispatchers.IO) {
        val activeConversation = conversation ?: throw IllegalStateException("Load the Lain model before sending a message.")
        val answer = StringBuilder()
        activeConversation.sendMessageAsync(prompt).collect { message -> answer.append(message.toString()) }
        answer.toString().trim()
      }
    }

    // A fresh conversation on the loaded engine with a new system prompt (memory changed, or the
    // assistant's context needs rebuilding). Cheap: the weights stay in memory.
    AsyncFunction("resetConversation") Coroutine { systemPrompt: String ->
      withContext(Dispatchers.IO) {
        val activeEngine = engine ?: throw IllegalStateException("Load the Lain model first.")
        conversation?.close()
        conversation = null
        conversation = activeEngine.createConversation(conversationConfig(systemPrompt))
        true
      }
    }

    // ---------- assistant (LainAssistant.kt) ----------

    AsyncFunction("setTimer") { seconds: Int, label: String? ->
      LainAssistant.setTimer(context(), appContext.currentActivity, seconds, label); true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setAlarm") { hour: Int, minute: Int, label: String? ->
      LainAssistant.setAlarm(context(), appContext.currentActivity, hour, minute, label); true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("addCalendarEvent") { title: String, startMs: Double, endMs: Double, location: String? ->
      LainAssistant.addCalendarEvent(context(), appContext.currentActivity, title, startMs.toLong(), endMs.toLong(), location); true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("calendarEvents") Coroutine { fromMs: Double, toMs: Double ->
      withContext(Dispatchers.IO) { LainAssistant.calendarEvents(context(), fromMs.toLong(), toMs.toLong()) }
    }

    Function("scheduleNotice") { id: String, atMs: Double, title: String, body: String, url: String, daily: Boolean ->
      LainAssistant.schedule(context(), Notice(id, atMs.toLong(), title, body, url, daily)); true
    }

    Function("cancelNotice") { id: String -> LainAssistant.cancel(context(), id); true }

    Function("listNotices") {
      LainAssistant.list(context()).map { mapOf("id" to it.id, "at" to it.at.toDouble(), "title" to it.title, "daily" to it.daily) }
    }

    Function("getAssistantStatus") {
      mapOf("isDefault" to LainAssistant.isDefaultAssistant(context()), "canNotify" to LainAssistant.canNotify(context()))
    }

    AsyncFunction("openAssistantSettings") {
      LainAssistant.openAssistantSettings(context(), appContext.currentActivity); true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("unloadModel") Coroutine { ->
      withContext(Dispatchers.IO) {
        closeModel()
        prefs().edit().putBoolean(PREF_AUTO_LOAD, false).apply()
      }
      true
    }

    AsyncFunction("startListening") {
      val context = requireNotNull(appContext.reactContext)
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
        throw IllegalStateException("This Android device does not provide on-device speech recognition. You can still chat by typing.")
      }
      speechRecognizer?.destroy()
      speechRecognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context).apply {
        setRecognitionListener(object : RecognitionListener {
          override fun onReadyForSpeech(params: Bundle?) { sendEvent("onSpeechState", bundleOf("state" to "listening")) }
          override fun onBeginningOfSpeech() {}
          override fun onRmsChanged(rmsdB: Float) {}
          override fun onBufferReceived(buffer: ByteArray?) {}
          override fun onEndOfSpeech() { sendEvent("onSpeechState", bundleOf("state" to "processing")) }
          override fun onError(error: Int) {
            sendEvent("onSpeechError", bundleOf("message" to "Speech recognition stopped (code $error)."))
            sendEvent("onSpeechState", bundleOf("state" to "idle"))
          }
          override fun onResults(results: Bundle?) {
            val transcript = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
            sendEvent("onSpeechResult", bundleOf("text" to transcript))
            sendEvent("onSpeechState", bundleOf("state" to "idle"))
          }
          override fun onPartialResults(partialResults: Bundle?) {}
          override fun onEvent(eventType: Int, params: Bundle?) {}
        })
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
          putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
          putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
          putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
          putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
        }
        startListening(intent)
      }
      true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("stopListening") {
      speechRecognizer?.stopListening()
      true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("speak") Coroutine { reply: String ->
      val context = requireNotNull(appContext.reactContext)
      val text = speakableText(reply)
      withContext(Dispatchers.Main) {
        if (text.isEmpty()) {
          sendEvent("onSpeechDone", bundleOf("done" to true))
          sendEvent("onSpeechState", bundleOf("state" to "idle"))
        } else if (LainVoice.isInstalled(voiceDir())) {
          // Lain's own neural voice, once it has been downloaded.
          lainVoice().speak(text, wired = voiceEffect() == "wired")
        } else if (!ttsReady) {
          textToSpeech = TextToSpeech(context) { status ->
            ttsReady = status == TextToSpeech.SUCCESS
            if (ttsReady) {
              val desiredLanguage = Locale.getDefault().language
              val offlineVoice = textToSpeech?.voices?.firstOrNull {
                !it.isNetworkConnectionRequired && it.locale.language == desiredLanguage
              }
              if (offlineVoice == null) {
                sendEvent("onSpeechError", bundleOf("message" to "Install an offline text-to-speech voice in Android settings to hear Lain's replies."))
                sendEvent("onSpeechState", bundleOf("state" to "idle"))
                return@TextToSpeech
              }
              textToSpeech?.voice = offlineVoice
              // Until her own voice is downloaded: a little higher and slower, closer to her quiet delivery.
              textToSpeech?.setPitch(1.08f)
              textToSpeech?.setSpeechRate(0.88f)
              textToSpeech?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) { sendEvent("onSpeechState", bundleOf("state" to "speaking")) }
                override fun onDone(utteranceId: String?) {
                  sendEvent("onSpeechDone", bundleOf("done" to true))
                  sendEvent("onSpeechState", bundleOf("state" to "idle"))
                }
                @Deprecated("Deprecated in Java")
                override fun onError(utteranceId: String?) { sendEvent("onSpeechState", bundleOf("state" to "idle")) }
              })
              textToSpeech?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "lain-${System.currentTimeMillis()}")
            }
          }
        } else {
          textToSpeech?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "lain-${System.currentTimeMillis()}")
        }
        true
      }
    }

    OnDestroy {
      voice?.release()
      voice = null
      speechRecognizer?.destroy()
      textToSpeech?.stop()
      textToSpeech?.shutdown()
      closeModel()
    }
  }

  private fun modelFile(fileName: String? = null): File {
    val context = requireNotNull(appContext.reactContext)
    val name = fileName?.takeIf { it.isNotBlank() } ?: DEFAULT_MODEL_FILE
    require(Regex("^[A-Za-z0-9._-]+\\.litertlm$").matches(name)) { "Invalid model file name: $name" }
    // Developer sideload: `adb push x.litertlm /sdcard/Android/data/<package>/files/models/` wins over a download.
    val sideloaded = context.getExternalFilesDir("models")?.let { File(it, name) }
    if (sideloaded != null && sideloaded.isFile && sideloaded.length() > 0L) return sideloaded
    return File(context.filesDir, "models/$name")
  }

  private fun sha256Of(file: File): String {
    val digest = java.security.MessageDigest.getInstance("SHA-256")
    file.inputStream().buffered(1 shl 20).use { input ->
      val buffer = ByteArray(1 shl 20)
      while (true) { val n = input.read(buffer); if (n < 0) break; digest.update(buffer, 0, n) }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  private fun voiceDir(): File = File(requireNotNull(appContext.reactContext).filesDir, "voices/$VOICE_ARCHIVE_ROOT")

  private fun voiceEffect(): String = prefs().getString(PREF_VOICE_EFFECT, "wired") ?: "wired"

  private fun lainVoice(): LainVoice = voice ?: LainVoice(voiceDir()) { name, body ->
    sendEvent(name, bundleOf(*body.toList().toTypedArray()))
  }.also { voice = it }

  /**
   * Resumable download to [destination] (via a .part file), with progress on [progressEvent].
   * Returns the destination path. Reuses a completed file.
   */
  private fun downloadFile(url: String, destination: File, label: String, minFreeBytes: Long, minBytes: Long, progressEvent: String): String {
    val partial = File(destination.parentFile, destination.name + ".part")
    var connection: HttpURLConnection? = null
    var copied = partial.length()
    try {
      if (destination.exists() && destination.length() > 0L) {
        Log.i(MODEL_DOWNLOAD_TAG, "$label already downloaded; reusing ${destination.name} (${destination.length()} bytes).")
        return destination.absolutePath
      }

      destination.parentFile?.mkdirs()
      val resumeAt = partial.length()
      copied = resumeAt
      val freeBytes = StatFs(requireNotNull(destination.parentFile).absolutePath).availableBytes
      Log.i(MODEL_DOWNLOAD_TAG, "Starting $label download; host=${URL(url).host}, resumeBytes=$resumeAt, freeBytes=$freeBytes.")
      if (freeBytes + resumeAt < minFreeBytes) {
        val needed = if (minFreeBytes >= 1_000_000_000L) "${(minFreeBytes + 999_999_999L) / 1_000_000_000L} GB" else "${(minFreeBytes + 999_999L) / 1_000_000L} MB"
        throw IllegalStateException("Free at least $needed of storage before downloading $label. Available: ${freeBytes / 1_000_000} MB.")
      }

      connection = (URL(url).openConnection() as HttpURLConnection).apply {
        connectTimeout = 30_000
        readTimeout = 60_000
        instanceFollowRedirects = true
        setRequestProperty("User-Agent", "LainIO-Android")
        if (resumeAt > 0L) setRequestProperty("Range", "bytes=$resumeAt-")
        connect()
      }
      val responseCode = connection.responseCode
      val rangeHeader = connection.getHeaderField("Content-Range")
      Log.i(MODEL_DOWNLOAD_TAG, "HTTP response=$responseCode, finalHost=${connection.url.host}, contentLength=${connection.contentLengthLong}, contentRange=$rangeHeader.")
      if (responseCode !in 200..299) {
        val responseDetail = connection.errorStream?.bufferedReader()?.use { it.readText().take(500) }.orEmpty()
        Log.e(MODEL_DOWNLOAD_TAG, "Server rejected $label download: HTTP $responseCode; $responseDetail")
        throw IllegalStateException("Download server returned HTTP $responseCode${if (responseDetail.isNotBlank()) ": $responseDetail" else "."}")
      }
      val append = resumeAt > 0L && responseCode == HttpURLConnection.HTTP_PARTIAL
      if (resumeAt > 0L && !append) partial.delete()
      val startAt = if (append) resumeAt else 0L
      val rangeTotal = rangeHeader?.substringAfterLast('/')?.toLongOrNull()
      val total = rangeTotal ?: (connection.contentLengthLong + startAt)
      copied = startAt
      var nextLogAt = startAt + 100L * 1024L * 1024L
      BufferedInputStream(connection.inputStream).use { input ->
        FileOutputStream(partial, append).use { output ->
          val buffer = ByteArray(1024 * 1024)
          var read: Int
          var lastUpdate = 0L
          while (input.read(buffer).also { read = it } != -1) {
            output.write(buffer, 0, read)
            copied += read
            val now = System.currentTimeMillis()
            if (now - lastUpdate >= 300L) {
              sendEvent(progressEvent, bundleOf("downloadedBytes" to copied, "totalBytes" to total))
              lastUpdate = now
            }
            if (copied >= nextLogAt) {
              val percent = if (total > 0L) " (${copied * 100 / total}%)" else ""
              Log.i(MODEL_DOWNLOAD_TAG, "$label download progress: ${copied / (1024L * 1024L)} MB$percent.")
              nextLogAt = copied + 100L * 1024L * 1024L
            }
          }
          output.fd.sync()
        }
      }
      if (total > 0L && partial.length() != total) {
        throw IllegalStateException("Download ended early: expected $total bytes but received ${partial.length()}.")
      }
      if (partial.length() < minBytes) throw IllegalStateException("Downloaded file is unexpectedly small (${partial.length()} bytes).")
      if (!partial.renameTo(destination)) throw IllegalStateException("Could not move the completed download into place; partial file is ${partial.length()} bytes.")
      sendEvent(progressEvent, bundleOf("downloadedBytes" to destination.length(), "totalBytes" to destination.length()))
      Log.i(MODEL_DOWNLOAD_TAG, "$label download complete: ${destination.absolutePath} (${destination.length()} bytes).")
      return destination.absolutePath
    } catch (error: Throwable) {
      Log.e(MODEL_DOWNLOAD_TAG, "$label download failed after $copied bytes; partialBytes=${partial.length()}; ${error.javaClass.simpleName}: ${error.message}", error)
      throw IllegalStateException("$label download failed: ${error.message ?: error.javaClass.simpleName}", error)
    } finally {
      connection?.disconnect()
    }
  }

  private fun prefs() = requireNotNull(appContext.reactContext).getSharedPreferences(PREFS, android.content.Context.MODE_PRIVATE)

  private fun context(): android.content.Context = requireNotNull(appContext.reactContext)

  private fun conversationConfig(systemPrompt: String?) = ConversationConfig(
    systemInstruction = Contents.of(systemPrompt?.takeIf { it.isNotBlank() } ?: DEFAULT_SYSTEM_PROMPT),
    samplerConfig = SamplerConfig(topK = 40, topP = 0.9, temperature = 0.8)
  )

  private fun closeModel() {
    loadedBackend = null
    loadedPath = null
    conversation?.close()
    conversation = null
    engine?.close()
    engine = null
  }
}
