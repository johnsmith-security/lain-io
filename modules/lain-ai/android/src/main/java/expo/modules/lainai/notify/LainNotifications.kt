package expo.modules.lainai.notify

import android.app.Notification
import android.app.RemoteInput
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log

private const val TAG = "LainNotifications"

/**
 * Lain reads your notifications and replies to them (docs/PLAN-assistant.md, "what's left" step 3).
 * Android binds this service once the user allows "Notification access" for Lain IO. Nothing is
 * stored or sent anywhere: she reads the notifications on screen when asked, and the model that
 * summarizes them runs on the phone.
 */
class LainNotificationListener : NotificationListenerService() {
  companion object {
    @Volatile var current: LainNotificationListener? = null
      private set
  }

  override fun onListenerConnected() { current = this; Log.i(TAG, "notification access on") }
  override fun onListenerDisconnected() { if (current === this) current = null }
  override fun onDestroy() { if (current === this) current = null; super.onDestroy() }
}

object LainNotifications {
  fun component(context: Context) = ComponentName(context, LainNotificationListener::class.java)

  /** True when the user has given Lain IO notification access. */
  fun allowed(context: Context): Boolean =
    Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners")?.contains(component(context).flattenToString()) == true

  /** Opens Android's notification access screen (for Lain IO directly where Android allows it). */
  fun openSettings(context: Context) {
    val direct = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R)
      Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS).putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, component(context).flattenToString())
    else null
    for (intent in listOfNotNull(direct, Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))) {
      try { context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); return } catch (_: Throwable) { /* next */ }
    }
  }

  private fun appName(context: Context, pkg: String): String = runCatching {
    val pm = context.packageManager
    pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
  }.getOrDefault(pkg)

  private fun replyAction(n: Notification): Notification.Action? =
    n.actions?.firstOrNull { a -> a.remoteInputs?.any { it.allowFreeFormInput } == true }

  private fun body(n: Notification): String {
    val extras = n.extras
    // Chats: the last few messages, "Sam: on my way".
    val messages = extras.getParcelableArray(Notification.EXTRA_MESSAGES)?.mapNotNull { (it as? Bundle) }?.takeLast(4)?.mapNotNull { m ->
      val text = m.getCharSequence("text")?.toString() ?: return@mapNotNull null
      val sender = m.getCharSequence("sender")?.toString()
      if (sender.isNullOrBlank()) text else "$sender: $text"
    }
    if (!messages.isNullOrEmpty()) return messages.joinToString(" / ")
    extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.takeIf { it.isNotEmpty() }?.let { lines -> return lines.takeLast(4).joinToString(" / ") }
    return (extras.getCharSequence(Notification.EXTRA_BIG_TEXT) ?: extras.getCharSequence(Notification.EXTRA_TEXT))?.toString().orEmpty()
  }

  private fun visible(context: Context, sbn: StatusBarNotification): Boolean {
    val n = sbn.notification
    if (sbn.packageName == context.packageName) return false
    if (n.flags and Notification.FLAG_ONGOING_EVENT != 0) return false // music, navigation, downloads
    if (n.flags and Notification.FLAG_GROUP_SUMMARY != 0) return false
    if (!sbn.isClearable) return false
    val title = n.extras.getCharSequence(Notification.EXTRA_TITLE)
    return !title.isNullOrBlank() || body(n).isNotBlank()
  }

  /**
   * The notifications on screen now, newest first: app, title (often the sender), text, when,
   * and whether Lain can reply. Throws when notification access is off.
   */
  fun list(context: Context, app: String?, limit: Int): List<Map<String, Any>> {
    val service = LainNotificationListener.current ?: throw IllegalStateException(if (allowed(context)) "notification access is still connecting; try again in a moment" else "notification access is off")
    val wanted = app?.lowercase()?.trim()?.takeIf { it.isNotEmpty() }
    return service.activeNotifications.orEmpty()
      .filter { visible(context, it) }
      .sortedByDescending { it.postTime }
      .map { sbn -> sbn to appName(context, sbn.packageName) }
      .filter { (_, name) -> wanted == null || name.lowercase().contains(wanted) }
      .take(limit)
      .map { (sbn, name) ->
        val n = sbn.notification
        mapOf(
          "key" to sbn.key,
          "app" to name,
          "title" to (n.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: ""),
          "text" to body(n).take(400),
          "at" to sbn.postTime.toDouble(),
          "canReply" to (replyAction(n) != null),
          "conversation" to (n.category == Notification.CATEGORY_MESSAGE || n.extras.containsKey(Notification.EXTRA_MESSAGES)),
        )
      }
  }

  /** Replies through the notification's own reply button (WhatsApp, Signal, Messages…). */
  fun reply(context: Context, key: String, text: String) {
    val service = LainNotificationListener.current ?: throw IllegalStateException("notification access is off")
    val sbn = service.activeNotifications.orEmpty().firstOrNull { it.key == key } ?: throw IllegalStateException("that notification is gone")
    val action = replyAction(sbn.notification) ?: throw IllegalStateException("that app doesn't take replies from notifications")
    val inputs = action.remoteInputs ?: emptyArray()
    val results = Bundle().apply { for (input in inputs) putCharSequence(input.resultKey, text) }
    val fill = Intent().addFlags(Intent.FLAG_RECEIVER_FOREGROUND)
    RemoteInput.addResultsToIntent(inputs, fill, results)
    action.actionIntent.send(context, 0, fill)
  }
}
