package expo.modules.lainai.surfaces

import android.app.Activity
import android.app.WallpaperManager
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import expo.modules.lainai.avatar.AvatarActivity
import expo.modules.lainai.avatar.AvatarFeed
import expo.modules.lainai.avatar.AvatarRenderer
import expo.modules.lainai.avatar.Framing
import expo.modules.lainai.core.LainCore
import java.io.File
import java.util.concurrent.CopyOnWriteArraySet

private const val TAG = "LainSurfaces"
private const val PREFS = "lain_avatar"

/**
 * Lain outside the app (docs/PLAN-3d-widget.md): the wallpaper's framing, the widget's pictures and
 * updates, and the app's controls for both (LainAiModule: getSurfaceStatus, openLiveWallpaper, ...).
 */
object LainSurfaces {
  private val main = Handler(Looper.getMainLooper())
  private val changes = CopyOnWriteArraySet<() -> Unit>()
  private var installed = false

  /** The frames the widget shows: a still for each state and a short loop while she speaks. */
  val STILLS = listOf("idle", "listening", "thinking")
  val TALK = listOf("talk0", "talk1", "talk2", "talk3")

  /** Called once per process (LainCore.init): keeps the widget in step with Lain. */
  fun install(context: Context) {
    if (installed) return
    installed = true
    val app = context.applicationContext
    var last: AvatarActivity? = null
    AvatarFeed.onActivity { activity -> if (activity != last) { last = activity; LainWidget.requestUpdate(app) } }
    LainCore.onState { LainWidget.requestUpdate(app) }
  }

  fun onChange(listener: () -> Unit): () -> Unit { changes += listener; return { changes -= listener } }

  /** True while the assistant panel is on screen: the widget and wallpaper hide their Lain. */
  @Volatile var panelOpen = false
    private set
  fun setPanelOpen(context: Context, open: Boolean) {
    if (panelOpen == open) return
    panelOpen = open
    changes.forEach { it() }
    LainWidget.requestUpdate(context.applicationContext)
  }

  /** The theme changed in the app: repaint the wallpaper and the widget's pictures. */
  fun lookChanged(context: Context) {
    changes.forEach { it() }
    if (widgetIds(context).isNotEmpty()) renderWidgetFrames(context)
  }

  // ---------------- wallpaper ----------------

  fun wallpaperFraming(context: Context): Framing {
    val p = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val bust = p.getBoolean("wallpaperBust", false)
    val side = when (p.getString("wallpaperSide", "right")) { "left" -> -1.0; "center" -> 0.0; else -> 1.0 }
    // Low and to one side, so the clock and the icons don't cover her face.
    return if (bust) Framing(bust = true, shiftX = side * 0.45, shiftY = 0.2, zoom = 0.6, span = 0.5)
    else Framing(bust = false, shiftX = side * 0.45, shiftY = 0.14, zoom = 0.5)
  }

  fun setWallpaperFraming(context: Context, framing: Map<String, Any?>) {
    val edit = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
    (framing["bust"] as? Boolean)?.let { edit.putBoolean("wallpaperBust", it) }
    (framing["side"] as? String)?.takeIf { it in setOf("left", "center", "right") }?.let { edit.putString("wallpaperSide", it) }
    edit.apply()
    changes.forEach { it() }
  }

  private fun wallpaperComponent(context: Context) = ComponentName(context, LainWallpaperService::class.java)

  fun isWallpaperActive(context: Context): Boolean = runCatching {
    WallpaperManager.getInstance(context).wallpaperInfo?.component == wallpaperComponent(context)
  }.getOrDefault(false)

  /** Android's own preview screen with Lain already chosen; the user confirms there. */
  fun openWallpaperPicker(context: Context, activity: Activity?) {
    val intent = Intent(WallpaperManager.ACTION_CHANGE_LIVE_WALLPAPER)
      .putExtra(WallpaperManager.EXTRA_LIVE_WALLPAPER_COMPONENT, wallpaperComponent(context))
    val fallback = Intent(WallpaperManager.ACTION_LIVE_WALLPAPER_CHOOSER)
    for (candidate in listOf(intent, fallback)) {
      try {
        if (activity != null) activity.startActivity(candidate) else context.startActivity(candidate.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return
      } catch (error: Throwable) { Log.w(TAG, "wallpaper picker: ${error.message}") }
    }
    throw IllegalStateException("This phone has no live wallpaper picker.")
  }

  // ---------------- widget ----------------

  fun widgetIds(context: Context): IntArray =
    AppWidgetManager.getInstance(context).getAppWidgetIds(ComponentName(context, LainWidget::class.java))

  /** Asks the launcher to add the widget (Android 8+, if the launcher supports it). */
  fun pinWidget(context: Context): Boolean {
    val manager = AppWidgetManager.getInstance(context)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || !manager.isRequestPinAppWidgetSupported) return false
    return manager.requestPinAppWidget(ComponentName(context, LainWidget::class.java), null, null)
  }

  /** Versioned: bump when the renderer or framing changes, so old pictures are redrawn. */
  fun framesDir(context: Context) = File(context.filesDir, "lain_widget_v3")
  fun hasFrames(context: Context) = (STILLS + TALK).all { File(framesDir(context), "$it.png").isFile }

  private var rendering = false

  /** Renders the widget's pictures with the native avatar (transparent, head and shoulders). */
  fun renderWidgetFrames(context: Context, done: (() -> Unit)? = null) {
    val app = context.applicationContext
    main.post {
      if (rendering) return@post
      rendering = true
      val renderer = try {
        AvatarRenderer(app, Framing(bust = true, span = 0.4), transparent = true)
      } catch (error: Throwable) {
        Log.w(TAG, "widget pictures: renderer failed", error)
        rendering = false
        return@post
      }
      val dir = framesDir(app).apply { mkdirs() }
      val size = 360
      // name, state, mouth open, lip shape
      val jobs = listOf(
        Triple("idle", AvatarActivity.IDLE, 0.0 to 0.0),
        Triple("listening", AvatarActivity.LISTENING, 0.0 to 0.0),
        Triple("thinking", AvatarActivity.THINKING, 0.0 to 0.0),
        Triple("talk0", AvatarActivity.SPEAKING, 0.15 to 0.3),
        Triple("talk1", AvatarActivity.SPEAKING, 0.7 to -0.4),
        Triple("talk2", AvatarActivity.SPEAKING, 0.95 to 0.6),
        Triple("talk3", AvatarActivity.SPEAKING, 0.4 to -0.8),
      )
      fun next(i: Int) {
        if (i >= jobs.size) {
          renderer.destroy()
          rendering = false
          LainWidget.requestUpdate(app)
          done?.invoke()
          return
        }
        val (name, state, mouth) = jobs[i]
        renderer.snapshot(size, size, 3.0 + i * 0.37, state, mouth.first, mouth.second) { pixels ->
          runCatching {
            val bitmap = Bitmap.createBitmap(pixels, size, size, Bitmap.Config.ARGB_8888)
            File(dir, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
            bitmap.recycle()
          }.onFailure { Log.w(TAG, "could not save $name", it) }
          next(i + 1)
        }
      }
      next(0)
    }
  }

  /** For Settings: what is set up. */
  fun status(context: Context): Map<String, Any?> {
    val p = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    return mapOf(
      "overlay" to (expo.modules.lainai.overlay.LainInteractionService.current != null),
      "wallpaper" to isWallpaperActive(context),
      "widgets" to widgetIds(context).size,
      "canPinWidget" to (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && AppWidgetManager.getInstance(context).isRequestPinAppWidgetSupported),
      "wallpaperBust" to p.getBoolean("wallpaperBust", false),
      "wallpaperSide" to (p.getString("wallpaperSide", "right") ?: "right"),
    )
  }
}
