package expo.modules.lainai.surfaces

import android.app.WallpaperManager
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.service.wallpaper.WallpaperService
import android.util.Log
import android.view.SurfaceHolder
import expo.modules.lainai.LainAssistActivity
import expo.modules.lainai.avatar.AvatarActivity
import expo.modules.lainai.avatar.AvatarFeed
import expo.modules.lainai.avatar.AvatarLook
import expo.modules.lainai.avatar.AvatarRenderer
import expo.modules.lainai.core.LainCore
import expo.modules.lainai.overlay.LainInteractionService
import java.util.Calendar
import kotlin.math.abs

private const val TAG = "LainWallpaper"

/**
 * Lain on the home screen (docs/PLAN-3d-widget.md, phase 4): she stands behind the icons, breathes
 * and glances around, turns a little as you swipe between pages, looks at you when you tap her,
 * and opens the assistant panel on a double-tap. Renders only while visible, 30 fps while
 * something is happening and 20 fps at rest.
 */
class LainWallpaperService : WallpaperService() {
  override fun onCreateEngine(): Engine = LainEngine()

  inner class LainEngine : Engine() {
    private var avatar: AvatarRenderer? = null
    private val main = Handler(Looper.getMainLooper())
    private var lastTap = 0L
    private var pageYaw = 0.0
    private var yaw = 0.0
    private var busyUntil = 0L
    private val unsubscribers = ArrayList<() -> Unit>()

    override fun onCreate(surfaceHolder: SurfaceHolder) {
      super.onCreate(surfaceHolder)
      LainCore.init(applicationContext)
      setTouchEventsEnabled(false)
      setOffsetNotificationsEnabled(true)
      avatar = AvatarRenderer(applicationContext, LainSurfaces.wallpaperFraming(applicationContext), look = nightLook()).also {
        it.maxFps = 20
        it.attach(surfaceHolder)
        it.pause()
      }
      unsubscribers += AvatarFeed.onActivity { activity -> main.post { busy(if (activity == AvatarActivity.IDLE) 2500 else 60_000) } }
      unsubscribers += LainSurfaces.onChange { main.post { refresh() } }
    }

    /** The app's colours, a little cooler and dimmer at night. */
    private fun nightLook(): AvatarLook {
      val look = AvatarLook.load(applicationContext)
      val hour = Calendar.getInstance().get(Calendar.HOUR_OF_DAY)
      return if (hour >= 22 || hour < 6) look.copy(style = "wired") else look
    }

    private fun refresh() {
      // One Lain on screen: pause here while the assistant panel shows her.
      if (LainSurfaces.panelOpen) avatar?.pause() else if (isVisible) avatar?.resume()
      avatar?.look = nightLook()
      avatar?.framing = LainSurfaces.wallpaperFraming(applicationContext)
    }

    /** 30 fps for a while (she's reacting or the pages are moving), then back to 20. */
    private fun busy(ms: Long) {
      busyUntil = maxOf(busyUntil, System.currentTimeMillis() + ms)
      avatar?.maxFps = 30
      main.removeCallbacks(settle)
      main.postDelayed(settle, ms)
    }
    private val settle = Runnable {
      if (System.currentTimeMillis() >= busyUntil && AvatarFeed.activity == AvatarActivity.IDLE) avatar?.maxFps = 20
    }

    override fun onVisibilityChanged(visible: Boolean) {
      if (visible) { refresh(); avatar?.resume() } else avatar?.pause()
    }

    override fun onOffsetsChanged(xOffset: Float, yOffset: Float, xOffsetStep: Float, yOffsetStep: Float, xPixelOffset: Int, yPixelOffset: Int) {
      // Swiping between home pages turns her a little toward the page you're going to.
      val target = (xOffset - 0.5) * 0.5
      if (abs(target - pageYaw) > 1e-3) {
        pageYaw = target
        busy(1200)
        main.removeCallbacks(turn)
        main.post(turn)
      }
    }
    private val turn = object : Runnable {
      override fun run() {
        yaw += (pageYaw - yaw) * 0.2
        avatar?.yaw = yaw
        if (abs(pageYaw - yaw) > 1e-3) main.postDelayed(this, 16)
      }
    }

    override fun onCommand(action: String?, x: Int, y: Int, z: Int, extras: Bundle?, resultRequested: Boolean): Bundle? {
      if (action == WallpaperManager.COMMAND_TAP) {
        val now = System.currentTimeMillis()
        if (now - lastTap < 350) { lastTap = 0; openPanel() } else { lastTap = now; AvatarFeed.poke(); busy(2500) }
      }
      return null
    }

    private fun openPanel() {
      if (LainInteractionService.open()) return
      // Not the phone's assistant: open the app on the Lain tab, listening.
      runCatching {
        startActivity(Intent(applicationContext, LainAssistActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      }.onFailure { Log.w(TAG, "Could not open Lain", it) }
    }

    override fun onDestroy() {
      main.removeCallbacksAndMessages(null)
      unsubscribers.forEach { it() }
      avatar?.destroy()
      avatar = null
      super.onDestroy()
    }
  }
}
