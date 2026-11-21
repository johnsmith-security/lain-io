package expo.modules.lainai.surfaces

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.widget.RemoteViews
import expo.modules.lainai.LainAssistActivity
import expo.modules.lainai.LainAssistant
import expo.modules.lainai.R
import expo.modules.lainai.avatar.AvatarActivity
import expo.modules.lainai.avatar.AvatarFeed
import expo.modules.lainai.avatar.AvatarLook
import expo.modules.lainai.avatar.hexColor
import expo.modules.lainai.core.LainCore
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Lain as a home-screen widget (docs/PLAN-3d-widget.md, phase 5). Widgets can't run 3D, so she is
 * drawn by the native avatar into a few pictures: a still per state and a four-frame loop that
 * plays while she speaks. The wide size adds her last reply and your next reminder. The mic opens
 * the assistant panel (or the app, if Lain isn't the phone's assistant).
 */
class LainWidget : AppWidgetProvider() {
  override fun onEnabled(context: Context) {
    LainCore.init(context)
    if (!LainSurfaces.hasFrames(context)) LainSurfaces.renderWidgetFrames(context)
  }

  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
    LainCore.init(context)
    if (!LainSurfaces.hasFrames(context)) LainSurfaces.renderWidgetFrames(context)
    ids.forEach { update(context, manager, it) }
  }

  override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) {
    update(context, manager, id)
  }

  companion object {
    private val main = Handler(Looper.getMainLooper())
    private var queued = false

    /** Coalesces bursts of state changes into one update. */
    fun requestUpdate(context: Context) {
      if (queued) return
      queued = true
      main.postDelayed({
        queued = false
        val manager = AppWidgetManager.getInstance(context)
        LainSurfaces.widgetIds(context).forEach { update(context, manager, it) }
      }, 250)
    }

    private fun update(context: Context, manager: AppWidgetManager, id: Int) {
      if (!LainSurfaces.hasFrames(context)) LainSurfaces.renderWidgetFrames(context)
      val width = manager.getAppWidgetOptions(id).getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 110)
      val wide = width >= 200
      val views = RemoteViews(context.packageName, if (wide) R.layout.lain_widget_wide else R.layout.lain_widget)
      val look = AvatarLook.load(context)
      val state = LainCore.state
      val activity = AvatarFeed.activity

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        views.setColorStateList(R.id.lain_widget_root, "setBackgroundTintList", ColorStateList.valueOf(hexColor(look.panel)))
        views.setColorStateList(R.id.lain_mic, "setBackgroundTintList", ColorStateList.valueOf(hexColor(look.cyan)))
      }
      views.setTextColor(R.id.lain_status, hexColor(look.cyan))
      views.setTextViewText(R.id.lain_status, when (activity) {
        AvatarActivity.LISTENING -> "LISTENING…"
        AvatarActivity.THINKING -> "THINKING…"
        AvatarActivity.SPEAKING -> "LAIN"
        AvatarActivity.ERROR -> "LAIN · !"
        AvatarActivity.IDLE -> "LAIN"
      })

      // Pictures.
      val dir = LainSurfaces.framesDir(context)
      fun picture(name: String) = File(dir, "$name.png").takeIf { it.isFile }?.let { BitmapFactory.decodeFile(it.path) }
      val still = when (activity) { AvatarActivity.LISTENING -> "listening"; AvatarActivity.THINKING -> "thinking"; else -> "idle" }
      picture(still)?.let { views.setImageViewBitmap(R.id.lain_still, it) }
      val hidden = LainSurfaces.panelOpen
      val talking = !hidden && activity == AvatarActivity.SPEAKING && LainSurfaces.hasFrames(context)
      if (talking) {
        listOf(R.id.lain_talk0, R.id.lain_talk1, R.id.lain_talk2, R.id.lain_talk3).forEachIndexed { i, view ->
          picture(LainSurfaces.TALK[i])?.let { views.setImageViewBitmap(view, it) }
        }
      }
      views.setViewVisibility(R.id.lain_talk, if (talking) View.VISIBLE else View.GONE)
      views.setViewVisibility(R.id.lain_still, if (talking || hidden) View.GONE else View.VISIBLE)

      if (wide) {
        views.setTextColor(R.id.lain_reply, hexColor(look.ink))
        views.setTextColor(R.id.lain_next, hexColor(look.muted))
        val reply = when {
          state.pending != null -> state.pending
          activity == AvatarActivity.LISTENING && state.heard.isNotBlank() -> "“${state.heard}”"
          state.reply.isNotBlank() -> state.reply
          state.error.isNotBlank() -> state.error
          else -> "Tap the mic to talk to me."
        }
        views.setTextViewText(R.id.lain_reply, reply)
        views.setTextViewText(R.id.lain_next, nextReminder(context))
        views.setOnClickPendingIntent(R.id.lain_body, openApp(context))
      }

      // Taps: the mic talks to her; the picture opens the app.
      val talk = PendingIntent.getActivity(context, 1, Intent(context, LainAssistActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      views.setOnClickPendingIntent(R.id.lain_mic, talk)
      views.setOnClickPendingIntent(R.id.lain_still, openApp(context))
      views.setOnClickPendingIntent(R.id.lain_talk, openApp(context))
      manager.updateAppWidget(id, views)
    }

    private fun openApp(context: Context): PendingIntent {
      val intent = Intent(Intent.ACTION_VIEW, Uri.parse("lainio://lain")).setPackage(context.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      return PendingIntent.getActivity(context, 2, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    /** "17:30 · call mum": the next reminder on this phone, from the scheduled notices. */
    private fun nextReminder(context: Context): String {
      val now = System.currentTimeMillis()
      val next = LainAssistant.list(context).filter { it.id.startsWith("r:") && it.at > now }.minByOrNull { it.at } ?: return ""
      val sameDay = now / 86_400_000 == next.at / 86_400_000
      val time = SimpleDateFormat(if (sameDay) "HH:mm" else "EEE HH:mm", Locale.getDefault()).format(Date(next.at))
      return "$time · ${next.body.ifBlank { next.title }}"
    }
  }
}
