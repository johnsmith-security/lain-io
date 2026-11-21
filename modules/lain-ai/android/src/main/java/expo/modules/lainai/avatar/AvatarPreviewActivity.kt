package expo.modules.lainai.avatar

import android.app.Activity
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.SurfaceView
import kotlin.math.sin
import kotlinx.coroutines.launch

/**
 * Developer check of the native avatar (docs/PLAN-3d-widget.md, phase 1). Only adb can open it
 * (it needs the DUMP permission, which the shell has):
 *
 *   adb shell am start -n com.lainio.app/expo.modules.lainai.avatar.AvatarPreviewActivity --ez bust true
 *
 * She cycles idle → listening → thinking → speaking (with a made-up mouth track) every 3 s.
 */
class AvatarPreviewActivity : Activity() {
  private var avatar: AvatarRenderer? = null
  private val handler = Handler(Looper.getMainLooper())
  private var step = 0

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val surface = SurfaceView(this)
    setContentView(surface)
    val framing = Framing(
      bust = intent.getBooleanExtra("bust", false),
      shiftX = intent.getFloatExtra("shiftX", 0f).toDouble(),
      shiftY = intent.getFloatExtra("shiftY", 0f).toDouble(),
    )
    avatar = AvatarRenderer(this, framing).also { it.attach(surface) }
    // `--es ask "set a timer for 1 minute"`: sends it through the panel's path (LainCore.ask), for testing.
    val ask = intent.getStringExtra("ask")
    // `--es eval routed|all`: measure tool choice on the real model (src/features/lain/assistant/eval.ts).
    val eval = intent.getStringExtra("eval")
    if (eval != null) {
      expo.modules.lainai.core.LainCore.init(this)
      kotlinx.coroutines.MainScope().launch {
        runCatching { expo.modules.lainai.core.LainCore.runEval(eval, intent.getStringExtra("model")) }.onFailure { android.util.Log.w("LainPreview", "eval failed", it) }
      }
      handler.post(cycle)
    } else if (ask != null) {
      expo.modules.lainai.core.LainCore.init(this)
      kotlinx.coroutines.MainScope().launch {
        val reply = runCatching { expo.modules.lainai.core.LainCore.ask(ask, locked = false) }
        android.util.Log.i("LainPreview", "ask \"$ask\" → $reply")
        reply.getOrNull()?.takeIf { !it.spoken }?.let { expo.modules.lainai.core.LainCore.speak(it.answer) }
      }
    } else handler.post(cycle)
  }

  private val cycle = object : Runnable {
    override fun run() {
      val states = listOf(AvatarActivity.IDLE, AvatarActivity.LISTENING, AvatarActivity.THINKING, AvatarActivity.SPEAKING)
      AvatarFeed.activity = states[step++ % states.size]
      if (AvatarFeed.activity == AvatarActivity.SPEAKING) {
        val now = System.currentTimeMillis().toDouble()
        val open = IntArray(150) { i -> (50 + 50 * sin(i * 0.5)).toInt().coerceIn(0, 100) }
        val shape = IntArray(150) { i -> (100 * sin(i * 0.13)).toInt() }
        AvatarFeed.driven = true
        AvatarFeed.mouth.push(now, 20.0, open, shape)
      }
      handler.postDelayed(this, 3000)
    }
  }

  override fun onResume() { super.onResume(); avatar?.resume() }
  override fun onPause() { avatar?.pause(); super.onPause() }
  override fun onDestroy() {
    handler.removeCallbacks(cycle)
    avatar?.destroy()
    avatar = null
    AvatarFeed.activity = AvatarActivity.IDLE
    super.onDestroy()
  }
}
