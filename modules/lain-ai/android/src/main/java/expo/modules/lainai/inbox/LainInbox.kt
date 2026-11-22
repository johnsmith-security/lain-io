package expo.modules.lainai.inbox

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.util.Log
import expo.modules.lainai.core.LainCore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

private const val TAG = "LainInbox"
private const val JOB_ID = 0x4C41 // "LA"
private const val CHANNEL_ID = "lain-messages"
private const val PERIOD_MS = 15 * 60_000L // the shortest period Android allows

/**
 * Direct-message notifications without a push service. Messages are end-to-end encrypted and
 * travel through Gun, so nobody but this phone can tell that one has arrived. Instead of a push,
 * Android wakes this job about every 15 minutes (when there is a network). It starts the app's JS
 * without a screen (headless.ts, "LainInbox"), which syncs the mailboxes, decrypts what came in,
 * and posts a notification per conversation.
 */
object LainInbox {
  /** Turns the periodic check on or off. Safe to call repeatedly. */
  fun schedule(context: Context, enabled: Boolean) {
    val jobs = context.getSystemService(JobScheduler::class.java) ?: return
    if (!enabled) { jobs.cancel(JOB_ID); return }
    if (jobs.getPendingJob(JOB_ID) != null) return
    val job = JobInfo.Builder(JOB_ID, ComponentName(context, LainInboxJob::class.java))
      .setPeriodic(PERIOD_MS)
      .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
      .setPersisted(true) // survives reboots (RECEIVE_BOOT_COMPLETED)
      .build()
    val result = jobs.schedule(job)
    Log.i(TAG, "message checks scheduled: ${result == JobScheduler.RESULT_SUCCESS}")
  }

  fun scheduled(context: Context): Boolean = context.getSystemService(JobScheduler::class.java)?.getPendingJob(JOB_ID) != null

  /** One notification per conversation (tagged with its id), replaced as more messages arrive. */
  fun show(context: Context, conversationId: String, title: String, body: String, count: Int, at: Double) {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && manager.getNotificationChannel(CHANNEL_ID) == null) {
      manager.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Messages", NotificationManager.IMPORTANCE_HIGH).apply {
        description = "New direct messages"
      })
    }
    val open = Intent(Intent.ACTION_VIEW, Uri.parse("lainio://chat/${Uri.encode(conversationId)}")).setPackage(context.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    val tap = PendingIntent.getActivity(context, conversationId.hashCode(), open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val icon = context.applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.sym_action_chat
    @Suppress("DEPRECATION")
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) android.app.Notification.Builder(context, CHANNEL_ID) else android.app.Notification.Builder(context)
    val notification = builder
      .setSmallIcon(icon)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(android.app.Notification.BigTextStyle().bigText(body))
      .setNumber(count)
      .setWhen(at.toLong())
      .setShowWhen(true)
      .setContentIntent(tap)
      .setAutoCancel(true)
      .setCategory(android.app.Notification.CATEGORY_MESSAGE)
      .setGroup(CHANNEL_ID)
      // The lock screen shows "Lain IO · New message" until the phone is unlocked.
      .setVisibility(android.app.Notification.VISIBILITY_PRIVATE)
      .setPublicVersion(
        (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) android.app.Notification.Builder(context, CHANNEL_ID) else @Suppress("DEPRECATION") android.app.Notification.Builder(context))
          .setSmallIcon(icon).setContentTitle("Lain IO").setContentText("New message").build(),
      )
      .build()
    try { manager.notify(conversationId, 1, notification) } catch (error: SecurityException) { Log.w(TAG, "Notifications are not allowed.", error) }
  }

  fun cancel(context: Context, conversationId: String) {
    context.getSystemService(NotificationManager::class.java)?.cancel(conversationId, 1)
  }
}

/** Android's periodic wake-up; the work itself happens in JS (see [LainInbox]). */
class LainInboxJob : JobService() {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
  private var running: Job? = null

  override fun onStartJob(params: JobParameters): Boolean {
    LainCore.init(applicationContext)
    running = scope.launch {
      try { LainCore.checkInbox() } catch (error: Throwable) { Log.w(TAG, "message check failed", error) }
      jobFinished(params, false)
    }
    return true
  }

  override fun onStopJob(params: JobParameters): Boolean {
    running?.cancel()
    return false // periodic: Android runs it again next period
  }
}
