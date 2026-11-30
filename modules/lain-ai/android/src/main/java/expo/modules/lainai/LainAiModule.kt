package expo.modules.lainai

import android.os.StatFs
import android.util.Log
import androidx.core.os.bundleOf
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.lainai.avatar.AvatarLook
import expo.modules.lainai.core.CORE_PREFS
import expo.modules.lainai.core.LainCore
import expo.modules.lainai.core.Owner
import expo.modules.lainai.core.PREF_AUTO_LOAD
import expo.modules.lainai.core.PREF_VOICE_EFFECT
import expo.modules.lainai.surfaces.LainSurfaces
import expo.modules.lainai.notify.LainNotifications
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

private const val MODEL_DOWNLOAD_TAG = "LainAiDownload"
private const val DEFAULT_MODEL_FILE = "gemma-4-E2B-it.litertlm"

class LainAiModule : Module() {
  /** One voice download/unpack at a time; a second caller waits and then finds it installed. */
  private val voiceInstall = Mutex()

  // The model, voice and microphone live in LainCore (shared with the overlay and
  // widget, docs/PLAN-3d-widget.md); this module is the app's door to them. Speech results the
  // overlay asked for stay with the overlay.
  private val forward = LainCore.Listener { name, body, owner ->
    if (owner == Owner.OVERLAY) return@Listener
    sendEvent(name, bundleOf(*body.toList().toTypedArray()))
  }

  override fun definition() = ModuleDefinition {
    Name("LainAi")
    Events("onModelDownloadProgress", "onVoiceDownloadProgress", "onVoiceMouth", "onSpeechResult", "onSpeechError", "onSpeechState", "onSpeechDone", "onSpeechPartial", "onCoreRequest", "onBargeIn", "onReplyText")

    OnCreate {
      LainCore.init(context())
      LainCore.addListener(forward)
    }

    // The native avatar for the Lain tab (docs/PLAN-3d-widget.md, phase 6).
    View(expo.modules.lainai.avatar.LainAvatarView::class) {
      Prop("bust") { view: expo.modules.lainai.avatar.LainAvatarView, bust: Boolean -> view.setBust(bust) }
    }
    Function("hasAvatarView") { true }

    /**
     * The status bar's height in dp, from Android's resources. React Native's StatusBar.currentHeight
     * is 0 when its JS started before any screen (the assistant panel woke the app).
     */
    Function("statusBarHeight") {
      val res = context().resources
      val id = res.getIdentifier("status_bar_height", "dimen", "android")
      if (id > 0) res.getDimensionPixelSize(id) / res.displayMetrics.density else 24f
    }

    // Several models can be installed side by side (stock Gemma, the Lain fine-tune); each is one
    // .litertlm file in files/models, named by the JS model registry.
    Function("getModelStatus") { fileName: String? ->
      val file = modelFile(fileName)
      mapOf(
        "downloaded" to (file.exists() && file.length() > 0L), "path" to file.absolutePath, "bytes" to file.length(),
        "loaded" to (LainCore.isLoaded && LainCore.loadedPath == file.absolutePath), "loadedPath" to LainCore.loadedPath,
        "backend" to LainCore.loadedBackend, "autoLoad" to prefs().getBoolean(PREF_AUTO_LOAD, false)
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
        if (LainCore.loadedPath == file.absolutePath) LainCore.unload(forget = false)
        File(file.parentFile, file.name + ".part").delete()
        file.delete()
      }
    }

    Function("getVoiceStatus") {
      mapOf("installed" to LainVoice.isInstalled(LainCore.voiceDir()), "installing" to voiceInstall.isLocked, "effect" to LainCore.voiceEffect())
    }

    Function("setVoiceEffect") { effect: String ->
      require(effect == "wired" || effect == "clean") { "Unknown voice effect: $effect" }
      prefs().edit().putString(PREF_VOICE_EFFECT, effect).apply()
      true
    }

    AsyncFunction("downloadVoice") Coroutine { voiceUrl: String ->
      withContext(Dispatchers.IO) { voiceInstall.withLock {
        val dir = LainCore.voiceDir()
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
        LainCore.resetVoice()
        true
      } }
    }

    AsyncFunction("stopSpeaking") {
      LainCore.stopSpeaking()
      true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("loadModel") Coroutine { modelPath: String, systemPrompt: String? ->
      val backend = LainCore.load(modelPath, systemPrompt)
      mapOf("ready" to true, "backend" to backend)
    }

    AsyncFunction("generate") Coroutine { prompt: String -> LainCore.generate(prompt) }

    /** Like generate; with `speak`, plain-talk replies are spoken sentence by sentence as they're written. */
    // images: local photo paths (file:// or absolute) to show her with this message (a vision export only).
    AsyncFunction("generateStream") Coroutine { prompt: String, speak: Boolean, images: List<String>? ->
      val result = LainCore.generateStream(prompt, speak, images.orEmpty())
      mapOf("text" to result.text, "spoken" to result.spoken)
    }

    /** A spoken conversation is going on in the Lain tab: she can be interrupted by voice. */
    Function("setInterruptible") { on: Boolean -> LainCore.interruptible = on; true }

    // A fresh conversation on the loaded engine with a new system prompt (memory changed, or the
    // assistant's context needs rebuilding). Cheap: the weights stay in memory.
    AsyncFunction("resetConversation") Coroutine { systemPrompt: String -> LainCore.reset(systemPrompt); true }

    AsyncFunction("unloadModel") Coroutine { -> LainCore.unload(forget = true); true }

    AsyncFunction("startListening") {
      LainCore.startListening(Owner.APP)
      true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("stopListening") {
      LainCore.stopListening()
      true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("speak") { reply: String ->
      LainCore.speak(reply)
      true
    }.runOnQueue(Queues.MAIN)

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

    Function("scheduleNotice") { id: String, atMs: Double, title: String, body: String, url: String, daily: Boolean, repeat: String? ->
      LainAssistant.schedule(context(), Notice(id, atMs.toLong(), title, body, url, daily, repeat?.takeIf { it in setOf("daily", "weekdays", "weekends", "weekly") })); true
    }

    Function("cancelNotice") { id: String -> LainAssistant.cancel(context(), id); true }

    Function("listNotices") {
      LainAssistant.list(context()).map { mapOf("id" to it.id, "at" to it.at.toDouble(), "title" to it.title, "body" to it.body, "daily" to it.daily) }
    }

    Function("getAssistantStatus") {
      mapOf("isDefault" to LainAssistant.isDefaultAssistant(context()), "canNotify" to LainAssistant.canNotify(context()))
    }

    AsyncFunction("openAssistantSettings") {
      LainAssistant.openAssistantSettings(context(), appContext.currentActivity); true
    }.runOnQueue(Queues.MAIN)

    // ---------- phone controls (PhoneControl.kt) ----------

    AsyncFunction("findContacts") Coroutine { query: String -> withContext(Dispatchers.IO) { PhoneControl.findContacts(context(), query) } }
    AsyncFunction("placeCall") { number: String -> PhoneControl.call(context(), appContext.currentActivity, number) }.runOnQueue(Queues.MAIN)
    AsyncFunction("composeText") { number: String, body: String -> PhoneControl.composeText(context(), appContext.currentActivity, number, body); true }.runOnQueue(Queues.MAIN)
    AsyncFunction("setTorch") { on: Boolean -> PhoneControl.torch(context(), on); true }
    AsyncFunction("setVolume") { stream: String?, percent: Int?, step: Int? -> PhoneControl.volume(context(), stream, percent, step) }.runOnQueue(Queues.MAIN)
    AsyncFunction("setDoNotDisturb") { on: Boolean, minutes: Int? -> PhoneControl.dnd(context(), appContext.currentActivity, on, minutes) }.runOnQueue(Queues.MAIN)
    AsyncFunction("openApp") { name: String -> PhoneControl.openApp(context(), appContext.currentActivity, name) }.runOnQueue(Queues.MAIN)
    AsyncFunction("navigate") { destination: String, mode: String? -> PhoneControl.navigate(context(), appContext.currentActivity, destination, mode); true }.runOnQueue(Queues.MAIN)
    AsyncFunction("mediaControl") { action: String -> PhoneControl.media(context(), action); true }
    AsyncFunction("playMusic") { query: String -> PhoneControl.playSearch(context(), appContext.currentActivity, query); true }.runOnQueue(Queues.MAIN)
    Function("battery") { PhoneControl.battery(context()) }
    Function("nextAlarm") { PhoneControl.nextAlarm(context()) }
    AsyncFunction("nowPlaying") { PhoneControl.nowPlaying(context()) }.runOnQueue(Queues.MAIN)
    AsyncFunction("settingsPanel") { what: String -> PhoneControl.settingsPanel(context(), appContext.currentActivity, what); true }.runOnQueue(Queues.MAIN)
    AsyncFunction("openUrl") { url: String -> PhoneControl.openUrl(context(), appContext.currentActivity, url); true }.runOnQueue(Queues.MAIN)
    AsyncFunction("shareText") { packageName: String?, text: String -> PhoneControl.shareText(context(), appContext.currentActivity, packageName, text) }.runOnQueue(Queues.MAIN)

    AsyncFunction("lastLocation") Coroutine { -> withContext(Dispatchers.IO) { PhoneControl.lastLocation(context()) } }

    // ---------- notifications (notify/LainNotifications.kt) ----------
    Function("notificationAccess") { LainNotifications.allowed(context()) }
    AsyncFunction("openNotificationAccess") { LainNotifications.openSettings(context()); true }.runOnQueue(Queues.MAIN)
    AsyncFunction("listNotifications") Coroutine { app: String?, limit: Int -> withContext(Dispatchers.IO) { LainNotifications.list(context(), app, limit) } }
    AsyncFunction("replyToNotification") { key: String, text: String -> LainNotifications.reply(context(), key, text); true }.runOnQueue(Queues.MAIN)

    AsyncFunction("clockAction") { action: String -> PhoneControl.clock(context(), appContext.currentActivity, action); true }.runOnQueue(Queues.MAIN)

    // ---------- Lain outside the app (docs/PLAN-3d-widget.md) ----------

    /** headless.ts registered its handler: requests from the overlay can be answered. */
    Function("coreAttach") { LainCore.brainReady = true; true }

    // ---- Direct-message notifications (inbox/LainInbox.kt) ----
    Function("setMessageChecks") { enabled: Boolean -> expo.modules.lainai.inbox.LainInbox.schedule(context(), enabled); true }
    Function("messageChecksScheduled") { expo.modules.lainai.inbox.LainInbox.scheduled(context()) }
    Function("showMessageNotice") { conversationId: String, title: String, body: String, count: Int, atMs: Double ->
      expo.modules.lainai.inbox.LainInbox.show(context(), conversationId, title, body, count, atMs); true
    }
    Function("cancelMessageNotice") { conversationId: String -> expo.modules.lainai.inbox.LainInbox.cancel(context(), conversationId); true }
    Function("inboxDone") { LainCore.finishInbox(); true }

    Function("coreReply") { id: String, answer: String, pending: String?, ran: List<String>?, spoken: Boolean? ->
      LainCore.reply(id, answer, pending, ran ?: emptyList(), spoken == true); true
    }

    /** The app's status (LainProvider), so the overlay and widget show the same Lain. */
    Function("setAppActivity") { status: String -> LainCore.setAppActivity(status); true }
    /** True when the loaded model can be shown photos. */
    Function("canSeePhotos") { LainCore.visionLoaded }

    /** The chosen model's persona, for requests made while the app isn't running. */
    Function("setBasePrompt") { prompt: String -> LainCore.basePrompt = prompt; true }
    Function("getBasePrompt") { LainCore.basePrompt }

    /** The theme's colours for the native avatars. */
    Function("setAvatarLook") { look: Map<String, String> ->
      val d = AvatarLook()
      val next = AvatarLook(look["clear"] ?: d.clear, look["pink"] ?: d.pink, look["cyan"] ?: d.cyan, look["line"] ?: d.line,
        look["lineStrong"] ?: d.lineStrong, look["ink"] ?: d.ink, look["muted"] ?: d.muted, look["panel"] ?: d.panel, look["style"] ?: d.style)
      if (next != AvatarLook.load(context())) { AvatarLook.save(context(), next); LainSurfaces.lookChanged(context()) }
      true
    }

    AsyncFunction("endEval") Coroutine { -> LainCore.endEval(); true }

    Function("getKeepWarm") { LainCore.keepWarmMinutes }
    Function("setKeepWarm") { minutes: Int -> LainCore.keepWarmMinutes = minutes; true }

    Function("getSurfaceStatus") { LainSurfaces.status(context()) }
    AsyncFunction("pinWidget") { LainSurfaces.pinWidget(context()) }.runOnQueue(Queues.MAIN)

    OnDestroy {
      // The JS runtime is going away (reload or exit); the model and voice stay with LainCore.
      LainCore.removeListener(forward)
      LainCore.brainReady = false
    }
  }

  private fun modelFile(fileName: String? = null): File {
    val context = context()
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

  private fun prefs() = context().getSharedPreferences(CORE_PREFS, android.content.Context.MODE_PRIVATE)

  private fun context(): android.content.Context = requireNotNull(appContext.reactContext).applicationContext
}
