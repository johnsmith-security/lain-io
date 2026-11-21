package expo.modules.lainai.overlay

import android.Manifest
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.service.voice.VoiceInteractionSession
import android.text.TextUtils
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import expo.modules.lainai.avatar.AvatarActivity
import expo.modules.lainai.avatar.AvatarFeed
import expo.modules.lainai.avatar.AvatarLook
import expo.modules.lainai.avatar.AvatarRenderer
import expo.modules.lainai.avatar.Framing
import expo.modules.lainai.avatar.hexColor
import expo.modules.lainai.core.LainCore
import expo.modules.lainai.core.Owner
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

private const val TAG = "LainOverlay"

/** Tools whose result is another app on screen: the panel steps aside for it. */
private val OPENS_AN_APP = setOf("add_event", "open_app", "navigate", "call", "text", "play_music")

/**
 * The panel long-press power opens (docs/PLAN-3d-widget.md, phase 3): Lain in 3D over the current
 * app, listening at once. She answers through the app's own brain (LainCore.ask → headless.ts),
 * speaks with lip-sync, listens once more for a follow-up, then closes. An action she wants to
 * take for you (post, message) waits for Cancel / Do it, or a spoken yes or no.
 */
class LainSession(context: Context) : VoiceInteractionSession(context) {
  private val main = Handler(Looper.getMainLooper())
  private var scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
  private var look = AvatarLook.load(context)
  private var avatar: AvatarRenderer? = null

  private lateinit var status: TextView
  private lateinit var heard: TextView
  private lateinit var reply: TextView
  private lateinit var approvals: LinearLayout
  private lateinit var mic: TextView

  /** What the panel is doing: drives the follow-up and closing rules. */
  private enum class Phase { LISTENING, THINKING, SPEAKING, IDLE }
  private var phase = Phase.IDLE
  private var followUps = 0
  private var hasPending = false
  private var closeAfterSpeaking = false
  private var visible = false
  /** Her streamed reply finished playing before the brain's answer arrived (short replies). */
  private var spokeAlready = false

  private val events = LainCore.Listener { name, body, owner ->
    main.post { onCoreEvent(name, body, owner) }
  }

  private fun dp(v: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, context.resources.displayMetrics)
  private fun dpi(v: Float) = dp(v).toInt()

  override fun onCreateContentView(): View {
    look = AvatarLook.load(context)
    val root = FrameLayout(context)
    // Tapping above the panel closes it, like any assistant.
    root.setOnClickListener { hide() }

    val panel = LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      isClickable = true
      background = GradientDrawable().apply {
        setColor(hexColor(look.panel))
        val r = dp(28f)
        cornerRadii = floatArrayOf(r, r, r, r, 0f, 0f, 0f, 0f)
        setStroke(dpi(1f), hexColor(look.lineStrong))
      }
      clipToOutline = true
      setPadding(0, 0, 0, dpi(12f))
    }
    val height = (context.resources.displayMetrics.heightPixels * 0.5).toInt()
    root.addView(panel, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, height, Gravity.BOTTOM))
    panel.setOnApplyWindowInsetsListener { v, insets ->
      @Suppress("DEPRECATION")
      v.setPadding(0, 0, 0, dpi(12f) + insets.systemWindowInsetBottom)
      insets
    }

    // Lain, head and shoulders.
    val stage = FrameLayout(context)
    val texture = TextureView(context).apply { isOpaque = true }
    stage.addView(texture, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    status = label(10f, look.cyan, bold = true).apply { letterSpacing = 0.18f; text = "LAIN" }
    stage.addView(status, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.START).apply { setMargins(dpi(18f), dpi(14f), 0, 0) })
    panel.addView(stage, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
    avatar = AvatarRenderer(context, Framing(bust = true, span = 0.46), look = look).also { it.attach(texture) }

    heard = label(12f, look.muted).apply { setTypeface(typeface, Typeface.ITALIC); maxLines = 2; ellipsize = TextUtils.TruncateAt.END }
    reply = label(15f, look.ink).apply { maxLines = 5; ellipsize = TextUtils.TruncateAt.END; setLineSpacing(0f, 1.15f) }
    panel.addView(heard, wide(top = 10f))
    panel.addView(reply, wide(top = 4f))

    approvals = LinearLayout(context).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.END
      visibility = View.GONE
      addView(chip("CANCEL", look.muted, filled = false) { answer(false) })
      addView(chip("DO IT", look.pink, filled = true) { answer(true) }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { marginStart = dpi(10f) })
    }
    panel.addView(approvals, wide(top = 10f))

    val bottom = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
    val open = label(10f, look.muted, bold = true).apply {
      text = "OPEN LAIN IO"
      letterSpacing = 0.14f
      setPadding(dpi(4f), dpi(10f), dpi(10f), dpi(10f))
      setOnClickListener { openApp() }
    }
    bottom.addView(open, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
    mic = TextView(context).apply {
      text = "●"
      textSize = 20f
      gravity = Gravity.CENTER
      setTextColor(hexColor(look.panel))
      background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(hexColor(look.cyan)) }
      contentDescription = "Talk to Lain"
      setOnClickListener { if (phase == Phase.LISTENING) LainCore.stopListening() else { LainCore.stopSpeaking(); listen() } }
    }
    bottom.addView(mic, LinearLayout.LayoutParams(dpi(52f), dpi(52f)))
    panel.addView(bottom, wide(top = 6f))
    return root
  }

  private fun label(size: Float, color: String, bold: Boolean = false) = TextView(context).apply {
    textSize = size
    setTextColor(hexColor(color))
    typeface = Typeface.create(Typeface.MONOSPACE, if (bold) Typeface.BOLD else Typeface.NORMAL)
  }

  private fun chip(text: String, color: String, filled: Boolean, onClick: () -> Unit) = label(11f, if (filled) look.panel else color, bold = true).apply {
    this.text = text
    letterSpacing = 0.12f
    setPadding(dpi(16f), dpi(10f), dpi(16f), dpi(10f))
    background = GradientDrawable().apply {
      cornerRadius = dp(18f)
      if (filled) setColor(hexColor(color)) else setStroke(dpi(1f), hexColor(color))
    }
    setOnClickListener { onClick() }
  }

  private fun wide(top: Float) = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
    setMargins(dpi(20f), dpi(top), dpi(20f), 0)
  }

  override fun onShow(args: Bundle?, showFlags: Int) {
    super.onShow(args, showFlags)
    visible = true
    // One Lain on screen: the widget's picture steps aside while the panel is open.
    expo.modules.lainai.surfaces.LainSurfaces.setPanelOpen(context, true)
    if (!scope.isActiveScope()) scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    LainCore.init(context)
    LainCore.addListener(events)
    // A conversation: she can be interrupted by voice while the panel is open.
    LainCore.interruptible = true
    avatar?.resume()
    followUps = 0
    hasPending = LainCore.state.pending != null
    heard.text = ""
    reply.text = LainCore.state.pending ?: ""
    approvals.visibility = if (hasPending) View.VISIBLE else View.GONE
    AvatarFeed.poke()
    listen()
  }

  override fun onHide() {
    visible = false
    expo.modules.lainai.surfaces.LainSurfaces.setPanelOpen(context, false)
    LainCore.removeListener(events)
    LainCore.interruptible = false
    LainCore.cancelListening()
    // A reply still being spoken finishes; the panel just isn't on screen.
    avatar?.pause()
    super.onHide()
  }

  override fun onDestroy() {
    scope.cancel()
    avatar?.destroy()
    avatar = null
    super.onDestroy()
  }

  private fun CoroutineScope.isActiveScope() = coroutineContext[kotlinx.coroutines.Job]?.isActive == true

  private fun setPhase(next: Phase, text: String) {
    phase = next
    status.text = text
    mic.alpha = if (next == Phase.THINKING) 0.4f else 1f
  }

  private fun listen() {
    if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      setPhase(Phase.IDLE, "LAIN")
      reply.text = "Open Lain IO once and allow the microphone, then I can hear you from here."
      return
    }
    try {
      LainCore.startListening(Owner.OVERLAY)
      setPhase(Phase.LISTENING, "LISTENING…")
    } catch (error: Throwable) {
      setPhase(Phase.IDLE, "LAIN")
      reply.text = error.message ?: "Speech recognition isn't available."
    }
  }

  private fun onCoreEvent(name: String, body: Map<String, Any?>, owner: Owner?) {
    if (!visible) return
    when (name) {
      "onSpeechPartial" -> if (owner == Owner.OVERLAY) heard.text = body["text"] as? String ?: ""
      "onSpeechResult" -> if (owner == Owner.OVERLAY) {
        val text = (body["text"] as? String).orEmpty().trim()
        if (text.isEmpty()) quietEnd() else ask(text)
      }
      "onSpeechError" -> if (owner == Owner.OVERLAY) {
        val message = body["message"] as? String
        if (message.isNullOrBlank()) quietEnd() else { setPhase(Phase.IDLE, "LAIN"); reply.text = message }
      }
      "onSpeechDone" -> when (phase) {
        Phase.SPEAKING -> afterSpeaking()
        Phase.THINKING -> spokeAlready = true
        else -> {}
      }
      // Her reply as she says it (streamed), before the brain has finished the turn.
      "onReplyText" -> if (phase == Phase.THINKING || phase == Phase.SPEAKING) reply.text = body["text"] as? String ?: ""
      "onSpeechState" -> if (owner == null && body["state"] == "speaking" && phase == Phase.THINKING) setPhase(Phase.THINKING, "LAIN")
      // You talked over her: she stopped; now she listens.
      "onBargeIn" -> listen()
    }
  }

  /** Nothing was said: after an answer, that ends the conversation; at the start, she waits for a tap. */
  private fun quietEnd() {
    setPhase(Phase.IDLE, "LAIN")
    if (hasPending) return
    if (followUps > 0 || reply.text.isNullOrBlank()) main.postDelayed({ if (phase == Phase.IDLE && visible) hide() }, 1200)
  }

  private fun answer(approved: Boolean) {
    LainCore.cancelListening()
    ask(if (approved) "Yes, do it." else "No, cancel that.")
  }

  private fun ask(text: String) {
    heard.text = text
    reply.text = ""
    approvals.visibility = View.GONE
    setPhase(Phase.THINKING, "THINKING…")
    spokeAlready = false
    val locked = (context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager).isKeyguardLocked
    scope.launch {
      try {
        val answer = LainCore.ask(text, locked)
        hasPending = answer.pending != null
        reply.text = answer.answer
        approvals.visibility = if (hasPending) View.VISIBLE else View.GONE
        closeAfterSpeaking = answer.ran.any { it in OPENS_AN_APP }
        setPhase(Phase.SPEAKING, "LAIN")
        when {
          // Streamed: she has been speaking while she wrote it (or already finished).
          answer.spoken && spokeAlready -> afterSpeaking()
          answer.spoken -> {}
          else -> LainCore.speak(answer.answer)
        }
      } catch (error: Throwable) {
        Log.w(TAG, "request failed", error)
        setPhase(Phase.IDLE, "LAIN")
        reply.text = LainCore.state.error.ifBlank { error.message ?: "Lain could not answer right now." }
        AvatarFeed.activity = AvatarActivity.ERROR
        main.postDelayed({ if (AvatarFeed.activity == AvatarActivity.ERROR) AvatarFeed.activity = AvatarActivity.IDLE }, 1500)
      }
    }
  }

  private fun afterSpeaking() {
    setPhase(Phase.IDLE, "LAIN")
    if (closeAfterSpeaking) { hide(); return }
    // A conversation: she listens again after every answer, until you stop talking (quietEnd).
    followUps++
    if (followUps <= 12 || hasPending) listen() else main.postDelayed({ if (phase == Phase.IDLE && visible) hide() }, 4000)
  }

  private fun openApp() {
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse("lainio://lain")).setPackage(context.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    runCatching { startAssistantActivity(intent) }.onFailure { runCatching { context.startActivity(intent) } }
    hide()
  }
}
