package expo.modules.lainai

// Lain as a phone assistant (docs/PLAN-assistant.md): the phone-side tools, scheduled notices
// (reminders and the morning brief), and the entry point Android calls when Lain is the
// default digital assistant (long-press power / home).
//
// Everything here runs on the device. Notices are stored in SharedPreferences only so they can
// be re-armed after a reboot; the synced copy of a reminder lives (encrypted) in Gun.

import android.app.Activity
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.role.RoleManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.AlarmClock
import android.provider.CalendarContract
import android.provider.Settings
import android.util.Log
import org.json.JSONObject

private const val TAG = "LainAssistant"
private const val NOTICE_PREFS = "lain_notices"
private const val CHANNEL_ID = "lain"
private const val EXTRA_NOTICE_ID = "lainNoticeId"

/**
 * A notification Lain shows at a set time. `daily` re-arms it for the same time tomorrow; `repeat`
 * (daily, weekdays, weekends, weekly) re-arms it by that rule, so repeating reminders keep going
 * while the app is closed.
 */
data class Notice(val id: String, val at: Long, val title: String, val body: String, val url: String, val daily: Boolean, val repeat: String? = null) {
  val repeats get() = daily || repeat != null
  fun toJson(): String = JSONObject().put("id", id).put("at", at).put("title", title).put("body", body).put("url", url).put("daily", daily).put("repeat", repeat ?: JSONObject.NULL).toString()
  companion object {
    fun fromJson(raw: String): Notice? = runCatching {
      val o = JSONObject(raw)
      Notice(o.getString("id"), o.getLong("at"), o.getString("title"), o.getString("body"), o.getString("url"), o.optBoolean("daily"), o.optString("repeat").takeIf { it.isNotBlank() && it != "null" })
    }.getOrNull()
  }
}

object LainAssistant {
  // ---------- phone tools ----------

  /** Starts a countdown in the phone's clock app, without opening it. */
  fun setTimer(context: Context, activity: Activity?, seconds: Int, label: String?) {
    require(seconds in 1..86_400) { "A timer must be between 1 second and 24 hours." }
    start(context, activity, Intent(AlarmClock.ACTION_SET_TIMER).apply {
      putExtra(AlarmClock.EXTRA_LENGTH, seconds)
      if (!label.isNullOrBlank()) putExtra(AlarmClock.EXTRA_MESSAGE, label.take(60))
      putExtra(AlarmClock.EXTRA_SKIP_UI, true)
    }, "No clock app on this phone can set timers.")
  }

  /** Sets an alarm in the phone's clock app (the next time it's hour:minute). */
  fun setAlarm(context: Context, activity: Activity?, hour: Int, minute: Int, label: String?) {
    require(hour in 0..23 && minute in 0..59) { "That isn't a valid time." }
    start(context, activity, Intent(AlarmClock.ACTION_SET_ALARM).apply {
      putExtra(AlarmClock.EXTRA_HOUR, hour)
      putExtra(AlarmClock.EXTRA_MINUTES, minute)
      if (!label.isNullOrBlank()) putExtra(AlarmClock.EXTRA_MESSAGE, label.take(60))
      putExtra(AlarmClock.EXTRA_SKIP_UI, true)
    }, "No clock app on this phone can set alarms.")
  }

  /**
   * Opens the calendar app with a new event filled in. The user saves it there, so this needs no
   * calendar permission and the calendar app's own screen is the confirmation.
   */
  fun addCalendarEvent(context: Context, activity: Activity?, title: String, startMs: Long, endMs: Long, location: String?) {
    start(context, activity, Intent(Intent.ACTION_INSERT, CalendarContract.Events.CONTENT_URI).apply {
      putExtra(CalendarContract.Events.TITLE, title.take(120))
      putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, startMs)
      putExtra(CalendarContract.EXTRA_EVENT_END_TIME, maxOf(endMs, startMs + 60_000))
      if (!location.isNullOrBlank()) putExtra(CalendarContract.Events.EVENT_LOCATION, location.take(120))
    }, "No calendar app on this phone can add events.")
  }

  /** Events between `fromMs` and `toMs` from every calendar on the phone (needs READ_CALENDAR). */
  fun calendarEvents(context: Context, fromMs: Long, toMs: Long): List<Map<String, Any?>> {
    if (context.checkSelfPermission(android.Manifest.permission.READ_CALENDAR) != PackageManager.PERMISSION_GRANTED) {
      throw IllegalStateException("Calendar permission is off.")
    }
    val uri = CalendarContract.Instances.CONTENT_URI.buildUpon().also {
      android.content.ContentUris.appendId(it, fromMs)
      android.content.ContentUris.appendId(it, toMs)
    }.build()
    val columns = arrayOf(
      CalendarContract.Instances.TITLE, CalendarContract.Instances.BEGIN, CalendarContract.Instances.END,
      CalendarContract.Instances.ALL_DAY, CalendarContract.Instances.EVENT_LOCATION,
    )
    val out = mutableListOf<Map<String, Any?>>()
    context.contentResolver.query(uri, columns, null, null, "${CalendarContract.Instances.BEGIN} ASC")?.use { c ->
      while (c.moveToNext() && out.size < 30) {
        out += mapOf(
          "title" to (c.getString(0) ?: "(no title)"), "start" to c.getLong(1).toDouble(), "end" to c.getLong(2).toDouble(),
          "allDay" to (c.getInt(3) == 1), "location" to c.getString(4),
        )
      }
    }
    return out
  }

  // ---------- default assistant ----------

  fun isDefaultAssistant(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
    val roles = context.getSystemService(RoleManager::class.java) ?: return false
    return roles.isRoleAvailable(RoleManager.ROLE_ASSISTANT) && roles.isRoleHeld(RoleManager.ROLE_ASSISTANT)
  }

  /** Android doesn't let apps request the assistant role; open the screen where the user picks it. */
  fun openAssistantSettings(context: Context, activity: Activity?) {
    val choices = listOf(Intent(Settings.ACTION_VOICE_INPUT_SETTINGS), Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS), Intent(Settings.ACTION_SETTINGS))
    for (intent in choices) {
      try { start(context, activity, intent, ""); return } catch (_: Throwable) { /* try the next one */ }
    }
    throw IllegalStateException("Could not open Android's assistant settings.")
  }

  // ---------- notices ----------

  fun schedule(context: Context, notice: Notice) {
    prefs(context).edit().putString(notice.id, notice.toJson()).apply()
    arm(context, notice)
  }

  fun cancel(context: Context, id: String) {
    prefs(context).edit().remove(id).apply()
    alarms(context).cancel(pending(context, id))
  }

  fun list(context: Context): List<Notice> = prefs(context).all.values.mapNotNull { (it as? String)?.let(Notice::fromJson) }

  /** After a reboot or an app update: alarms are gone, the stored notices are not. */
  fun rearmAll(context: Context) {
    val now = System.currentTimeMillis()
    for (n in list(context)) {
      when {
        n.at > now -> arm(context, n)
        n.repeats -> schedule(context, n.copy(at = next(n, now)))
        // Missed while the phone was off: show it now rather than never.
        else -> fire(context, n.id)
      }
    }
  }

  fun fire(context: Context, id: String) {
    val notice = prefs(context).getString(id, null)?.let(Notice::fromJson) ?: return
    // A silent job, not a notification: Do Not Disturb "for 2 hours" ends here.
    if (id == PhoneControl.DND_OFF) { PhoneControl.endDnd(context); prefs(context).edit().remove(id).apply(); return }
    show(context, notice)
    if (notice.repeats) schedule(context, notice.copy(at = next(notice, System.currentTimeMillis())))
    else prefs(context).edit().remove(id).apply()
  }

  fun canNotify(context: Context): Boolean {
    val manager = context.getSystemService(NotificationManager::class.java)
    return manager?.areNotificationsEnabled() ?: false
  }

  /** The notice's next time after [now], by its rule (calendar days, so the clock time survives DST). */
  private fun next(n: Notice, now: Long): Long {
    val rule = n.repeat ?: "daily"
    val c = java.util.Calendar.getInstance().apply { timeInMillis = n.at }
    val weekday = c.get(java.util.Calendar.DAY_OF_WEEK)
    repeat(800) {
      val day = c.get(java.util.Calendar.DAY_OF_WEEK)
      val fits = when (rule) {
        "weekdays" -> day in java.util.Calendar.MONDAY..java.util.Calendar.FRIDAY
        "weekends" -> day == java.util.Calendar.SATURDAY || day == java.util.Calendar.SUNDAY
        "weekly" -> day == weekday
        else -> true
      }
      if (fits && c.timeInMillis > now) return c.timeInMillis
      c.add(java.util.Calendar.DAY_OF_MONTH, 1)
    }
    return n.at + 86_400_000L
  }

  private fun arm(context: Context, notice: Notice) {
    val manager = alarms(context)
    val intent = pending(context, notice.id)
    // Exact when the user allowed it ("Alarms & reminders"); otherwise Android may deliver it a few
    // minutes late while the phone is idle, which is fine for a reminder or a morning brief.
    val exact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S || manager.canScheduleExactAlarms()
    try {
      if (exact) manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, notice.at, intent)
      else manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, notice.at, intent)
    } catch (error: SecurityException) {
      Log.w(TAG, "Exact alarm refused; using an inexact one.", error)
      manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, notice.at, intent)
    }
  }

  private fun show(context: Context, notice: Notice) {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && manager.getNotificationChannel(CHANNEL_ID) == null) {
      manager.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Lain", NotificationManager.IMPORTANCE_HIGH).apply {
        description = "Reminders and the morning brief from Lain"
      })
    }
    val open = Intent(Intent.ACTION_VIEW, Uri.parse(notice.url)).setPackage(context.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    val tap = PendingIntent.getActivity(context, notice.id.hashCode(), open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val icon = context.applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.ic_popup_reminder
    @Suppress("DEPRECATION")
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) android.app.Notification.Builder(context, CHANNEL_ID) else android.app.Notification.Builder(context)
    val notification = builder
      .setSmallIcon(icon)
      .setContentTitle(notice.title)
      .setContentText(notice.body)
      .setStyle(android.app.Notification.BigTextStyle().bigText(notice.body))
      .setContentIntent(tap)
      .setAutoCancel(true)
      .setCategory(android.app.Notification.CATEGORY_REMINDER)
      .build()
    try { manager.notify(notice.id.hashCode(), notification) } catch (error: SecurityException) { Log.w(TAG, "Notifications are not allowed.", error) }
  }

  private fun pending(context: Context, id: String): PendingIntent {
    val intent = Intent(context, LainNoticeReceiver::class.java).putExtra(EXTRA_NOTICE_ID, id).setData(Uri.parse("lainio-notice://$id"))
    return PendingIntent.getBroadcast(context, id.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
  }

  private fun alarms(context: Context) = context.getSystemService(AlarmManager::class.java)
  private fun prefs(context: Context) = context.getSharedPreferences(NOTICE_PREFS, Context.MODE_PRIVATE)

  private fun start(context: Context, activity: Activity?, intent: Intent, missing: String) {
    try {
      if (activity != null) activity.startActivity(intent) else context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (error: android.content.ActivityNotFoundException) {
      throw IllegalStateException(missing.ifBlank { error.message ?: "No app can do that." }, error)
    }
  }

  internal fun noticeId(intent: Intent?): String? = intent?.getStringExtra(EXTRA_NOTICE_ID)
}

/** Fires a scheduled notice. */
class LainNoticeReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    LainAssistant.noticeId(intent)?.let { LainAssistant.fire(context, it) }
  }
}

/** Re-arms notices after a reboot or an app update. */
class LainBootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) {
      LainAssistant.rearmAll(context)
      // After an update the widget's pictures may be from an older renderer: redraw them.
      expo.modules.lainai.core.LainCore.init(context)
      val surfaces = expo.modules.lainai.surfaces.LainSurfaces
      if (surfaces.widgetIds(context).isNotEmpty()) {
        // Refresh the widget (its buttons point into the updated app) and redraw her if needed.
        val done = goAsync()
        if (surfaces.hasFrames(context)) {
          expo.modules.lainai.surfaces.LainWidget.requestUpdate(context.applicationContext)
          android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({ done.finish() }, 1500)
        } else surfaces.renderWidgetFrames(context) { done.finish() }
      }
    }
  }
}

/**
 * Opens Lain to talk: the widget's mic, a headset's voice button (VOICE_COMMAND), and the assist
 * gesture on phones where the assistant panel (overlay/LainInteractionService) isn't available.
 * With the panel, Lain answers over the current app; otherwise this opens the Lain tab listening,
 * through the app's own lainio:// link. Either way it gets out of the way.
 */
class LainAssistActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (expo.modules.lainai.overlay.LainInteractionService.open()) { finish(); return }
    val open = Intent(Intent.ACTION_VIEW, Uri.parse("lainio://assist")).setPackage(packageName)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
    try { startActivity(open) } catch (error: Throwable) {
      Log.w(TAG, "Could not open Lain from the assist gesture.", error)
      packageManager.getLaunchIntentForPackage(packageName)?.let { startActivity(it) }
    }
    finish()
  }
}
