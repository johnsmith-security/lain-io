package expo.modules.lainai.avatar

import android.content.Context
import android.view.MotionEvent
import android.view.TextureView
import android.view.ViewConfiguration
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView
import kotlin.math.abs

/**
 * The native avatar inside the app (docs/PLAN-3d-widget.md, phase 6): the same Filament renderer as
 * the panel and wallpaper, so Android has one animation implementation. A horizontal drag turns her
 * and she eases to a stop, like the Three.js view; vertical drags are left to the page.
 */
class LainAvatarView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val texture = TextureView(context).apply { isOpaque = true }
  private var avatar: AvatarRenderer? = null
  private var bust = false

  private val slop = ViewConfiguration.get(context).scaledTouchSlop
  private var downX = 0f
  private var downY = 0f
  private var startYaw = 0.0
  private var dragging = false
  private var lastX = 0f
  private var lastT = 0L
  private var velocity = 0.0

  init { addView(texture, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)) }

  fun setBust(value: Boolean) {
    bust = value
    avatar?.framing = Framing(bust = value)
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    texture.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
    texture.layout(0, 0, w, h)
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    texture.layout(0, 0, r - l, b - t)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (avatar == null) avatar = AvatarRenderer(context, Framing(bust = bust)).also { it.attach(texture) }
    else avatar?.resume()
  }

  override fun onDetachedFromWindow() {
    removeCallbacks(coast)
    avatar?.destroy()
    avatar = null
    super.onDetachedFromWindow()
  }

  override fun onInterceptTouchEvent(ev: MotionEvent): Boolean = true

  override fun onTouchEvent(ev: MotionEvent): Boolean {
    val a = avatar ?: return false
    when (ev.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        removeCallbacks(coast)
        downX = ev.x; downY = ev.y; lastX = ev.x; lastT = ev.eventTime
        startYaw = a.yaw; dragging = false; velocity = 0.0
        return true
      }
      MotionEvent.ACTION_MOVE -> {
        val dx = ev.x - downX
        val dy = ev.y - downY
        if (!dragging) {
          if (abs(dy) > slop && abs(dy) > abs(dx)) { parent?.requestDisallowInterceptTouchEvent(false); return false }
          if (abs(dx) > slop) { dragging = true; parent?.requestDisallowInterceptTouchEvent(true) }
        }
        if (dragging) {
          val density = resources.displayMetrics.density
          a.yaw = startYaw + dx / density * 0.012
          val dt = (ev.eventTime - lastT).coerceAtLeast(1)
          velocity = (ev.x - lastX) / density * 0.012 / dt * 16
          lastX = ev.x; lastT = ev.eventTime
        }
        return true
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        if (dragging) post(coast)
        dragging = false
        return true
      }
    }
    return false
  }

  /** After a flick she keeps turning and slows down. */
  private val coast = object : Runnable {
    override fun run() {
      val a = avatar ?: return
      a.yaw += velocity
      velocity *= 0.92
      if (abs(velocity) > 0.0005) postOnAnimation(this)
    }
  }
}
