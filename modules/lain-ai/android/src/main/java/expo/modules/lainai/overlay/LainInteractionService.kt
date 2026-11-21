package expo.modules.lainai.overlay

import android.content.Intent
import android.os.Bundle
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.speech.RecognitionService
import android.speech.RecognitionListener
import android.speech.SpeechRecognizer
import android.util.Log
import expo.modules.lainai.core.LainCore

private const val TAG = "LainOverlay"

/**
 * Lain as Android's digital assistant (docs/PLAN-3d-widget.md, phase 3). When the user picks Lain
 * IO under Settings → Default apps → Digital assistant app, Android binds this service and keeps
 * the process alive; long-press power opens [LainSession] over whatever is on screen.
 */
class LainInteractionService : VoiceInteractionService() {
  companion object {
    /** The running service while Lain is the assistant (the widget and wallpaper open the panel through it). */
    @Volatile var current: LainInteractionService? = null
      private set

    /** Opens the panel if Lain is the assistant. False otherwise (then open the app instead). */
    fun open(): Boolean {
      val service = current ?: return false
      return runCatching { service.showSession(Bundle(), 0); true }.getOrElse { Log.w(TAG, "showSession failed", it); false }
    }
  }

  override fun onReady() {
    super.onReady()
    LainCore.init(this)
    current = this
    Log.i(TAG, "Lain is the phone's assistant")
  }

  override fun onShutdown() {
    current = null
    super.onShutdown()
  }
}

class LainSessionService : VoiceInteractionSessionService() {
  override fun onNewSession(args: Bundle?): VoiceInteractionSession = LainSession(this)
}

/**
 * Android requires an assistant to name a recognition service, and makes it the phone's default
 * speech recognizer while Lain is the assistant. Other apps that ask for speech recognition get
 * the phone's own on-device recognizer through this.
 */
class LainRecognitionService : RecognitionService() {
  private var inner: SpeechRecognizer? = null

  override fun onStartListening(recognizerIntent: Intent, listener: Callback) {
    inner?.destroy()
    inner = null
    if (!SpeechRecognizer.isOnDeviceRecognitionAvailable(this)) {
      runCatching { listener.error(SpeechRecognizer.ERROR_CLIENT) }
      return
    }
    inner = SpeechRecognizer.createOnDeviceSpeechRecognizer(this).apply {
      setRecognitionListener(object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) { runCatching { listener.readyForSpeech(params ?: Bundle()) } }
        override fun onBeginningOfSpeech() { runCatching { listener.beginningOfSpeech() } }
        override fun onRmsChanged(rmsdB: Float) { runCatching { listener.rmsChanged(rmsdB) } }
        override fun onBufferReceived(buffer: ByteArray?) { buffer?.let { b -> runCatching { listener.bufferReceived(b) } } }
        override fun onEndOfSpeech() { runCatching { listener.endOfSpeech() } }
        override fun onError(error: Int) { runCatching { listener.error(error) } }
        override fun onResults(results: Bundle?) { runCatching { listener.results(results ?: Bundle()) } }
        override fun onPartialResults(partialResults: Bundle?) { runCatching { listener.partialResults(partialResults ?: Bundle()) } }
        override fun onEvent(eventType: Int, params: Bundle?) {}
      })
      startListening(recognizerIntent)
    }
  }

  override fun onStopListening(listener: Callback) { inner?.stopListening() }
  override fun onCancel(listener: Callback) { inner?.cancel() }
  override fun onDestroy() { inner?.destroy(); inner = null; super.onDestroy() }
}
