package expo.modules.lainai

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.app.SearchManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.AlarmClock
import android.provider.ContactsContract
import android.provider.MediaStore
import android.provider.Settings
import android.view.KeyEvent
import kotlin.math.roundToInt

/**
 * Lain's phone controls (docs/PLAN-assistant.md, "what's left" step 2): calls and texts, the
 * flashlight, volume, Do Not Disturb, opening apps, directions, music and the clock app. Anything
 * that speaks as the user (a call) is confirmed in JS first; a text opens the messaging app for
 * the user to send.
 */
object PhoneControl {
  const val DND_OFF = "dnd:off"

  private fun start(context: Context, activity: Activity?, intent: Intent) {
    if (activity != null) activity.startActivity(intent) else context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
  }

  // ---------- people ----------

  /** Contacts whose name matches [query], with a phone number (needs READ_CONTACTS). */
  fun findContacts(context: Context, query: String): List<Map<String, String>> {
    if (context.checkSelfPermission(Manifest.permission.READ_CONTACTS) != PackageManager.PERMISSION_GRANTED) throw IllegalStateException("contacts permission is off")
    val uri = Uri.withAppendedPath(ContactsContract.CommonDataKinds.Phone.CONTENT_FILTER_URI, Uri.encode(query))
    val projection = arrayOf(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME, ContactsContract.CommonDataKinds.Phone.NUMBER, ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.IS_SUPER_PRIMARY)
    val out = ArrayList<Map<String, String>>()
    val seen = HashSet<String>()
    context.contentResolver.query(uri, projection, null, null, "${ContactsContract.CommonDataKinds.Phone.IS_SUPER_PRIMARY} DESC")?.use { c ->
      while (c.moveToNext() && out.size < 6) {
        val name = c.getString(0) ?: continue
        val number = c.getString(1) ?: continue
        if (!seen.add(number.filter { it.isDigit() || it == '+' })) continue
        val type = ContactsContract.CommonDataKinds.Phone.getTypeLabel(context.resources, c.getInt(2), "").toString().lowercase()
        out += mapOf("name" to name, "number" to number, "type" to type)
      }
    }
    return out
  }

  /** Calls [number] directly when allowed (CALL_PHONE), else opens the dialer with it. Returns "calling" or "dialer". */
  fun call(context: Context, activity: Activity?, number: String): String {
    val direct = context.checkSelfPermission(Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED
    start(context, activity, Intent(if (direct) Intent.ACTION_CALL else Intent.ACTION_DIAL, Uri.fromParts("tel", number, null)))
    return if (direct) "calling" else "dialer"
  }

  /** Opens the messaging app with the text written; the user sends it. */
  fun composeText(context: Context, activity: Activity?, number: String, body: String) {
    start(context, activity, Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:${Uri.encode(number)}")).putExtra("sms_body", body))
  }

  // ---------- the phone ----------

  fun torch(context: Context, on: Boolean) {
    val cameras = context.getSystemService(CameraManager::class.java) ?: throw IllegalStateException("no camera service")
    val id = cameras.cameraIdList.firstOrNull { cameras.getCameraCharacteristics(it).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true }
      ?: throw IllegalStateException("this phone has no flashlight")
    cameras.setTorchMode(id, on)
  }

  private fun stream(name: String?) = when (name?.lowercase()) {
    "ring", "ringer", "ringtone", "calls" -> AudioManager.STREAM_RING
    "alarm", "alarms" -> AudioManager.STREAM_ALARM
    "notification", "notifications" -> AudioManager.STREAM_NOTIFICATION
    else -> AudioManager.STREAM_MUSIC
  }

  /** Sets a volume to [percent] (0–100) or changes it by [step] (±percent). Returns the new percent. */
  fun volume(context: Context, streamName: String?, percent: Int?, step: Int?): Int {
    val audio = context.getSystemService(AudioManager::class.java)
    val s = stream(streamName)
    val max = audio.getStreamMaxVolume(s)
    val current = audio.getStreamVolume(s)
    val target = when {
      percent != null -> (percent.coerceIn(0, 100) / 100.0 * max).roundToInt()
      step != null -> (current + (step / 100.0 * max).roundToInt().let { if (it == 0) (if (step > 0) 1 else -1) else it }).coerceIn(0, max)
      else -> current
    }
    try {
      audio.setStreamVolume(s, target, AudioManager.FLAG_SHOW_UI)
    } catch (error: SecurityException) {
      throw IllegalStateException("Android only lets apps with Do Not Disturb access silence the ringer", error)
    }
    return (audio.getStreamVolume(s) * 100.0 / max).roundToInt()
  }

  /** Do Not Disturb on (priority only) or off. False when the user hasn't allowed it: the settings screen opens. */
  fun dnd(context: Context, activity: Activity?, on: Boolean, minutes: Int?): Boolean {
    val nm = context.getSystemService(NotificationManager::class.java)
    if (!nm.isNotificationPolicyAccessGranted) {
      start(context, activity, Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS))
      return false
    }
    nm.setInterruptionFilter(if (on) NotificationManager.INTERRUPTION_FILTER_PRIORITY else NotificationManager.INTERRUPTION_FILTER_ALL)
    if (on && minutes != null && minutes > 0) {
      LainAssistant.schedule(context, Notice(DND_OFF, System.currentTimeMillis() + minutes * 60_000L, "", "", "", false))
    } else LainAssistant.cancel(context, DND_OFF)
    return true
  }

  fun endDnd(context: Context) {
    val nm = context.getSystemService(NotificationManager::class.java)
    if (nm.isNotificationPolicyAccessGranted) nm.setInterruptionFilter(NotificationManager.INTERRUPTION_FILTER_ALL)
  }

  // ---------- apps ----------

  /** Opens the installed app whose name best matches [name]. Returns its name, or null when none matches. */
  fun openApp(context: Context, activity: Activity?, name: String): String? {
    val pm = context.packageManager
    val launchers = pm.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
    val wanted = name.lowercase().replace(Regex("[^\\p{L}\\p{N} ]"), "").trim()
    if (wanted.isEmpty()) return null
    fun score(label: String): Int {
      val l = label.lowercase()
      return when {
        l == wanted -> 100
        l.startsWith(wanted) -> 80
        l.split(' ').any { it == wanted } -> 70
        l.contains(wanted) -> 60
        wanted.contains(l) && l.length >= 3 -> 50
        else -> 0
      }
    }
    val best = launchers.map { it to it.loadLabel(pm).toString() }.filter { it.second.isNotBlank() }
      .maxByOrNull { score(it.second) * 1000 - it.second.length }?.takeIf { score(it.second) > 0 } ?: return null
    val intent = pm.getLaunchIntentForPackage(best.first.activityInfo.packageName) ?: return null
    start(context, activity, intent)
    return best.second
  }

  /** Directions in the phone's maps app. [mode]: drive, walk, bike or transit. */
  fun navigate(context: Context, activity: Activity?, destination: String, mode: String?) {
    val m = when (mode?.lowercase()) { "walk", "walking" -> "w"; "bike", "cycling", "bicycle" -> "b"; "transit", "bus", "train" -> "r"; else -> "d" }
    try {
      start(context, activity, Intent(Intent.ACTION_VIEW, Uri.parse("google.navigation:q=${Uri.encode(destination)}&mode=$m")))
    } catch (_: android.content.ActivityNotFoundException) {
      start(context, activity, Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=${Uri.encode(destination)}")))
    }
  }

  // ---------- music ----------

  /** Play, pause, next or previous in whatever is playing (no permission needed). */
  fun media(context: Context, action: String) {
    val code = when (action.lowercase()) {
      "play", "resume" -> KeyEvent.KEYCODE_MEDIA_PLAY
      "pause", "stop" -> KeyEvent.KEYCODE_MEDIA_PAUSE
      "next", "skip" -> KeyEvent.KEYCODE_MEDIA_NEXT
      "previous", "back", "prev" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS
      else -> KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
    }
    val audio = context.getSystemService(AudioManager::class.java)
    val now = SystemClock.uptimeMillis()
    audio.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, code, 0))
    audio.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_UP, code, 0))
  }

  /** Asks the music app to find and play [query] ("Boards of Canada", "lofi"). */
  fun playSearch(context: Context, activity: Activity?, query: String) {
    start(context, activity, Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH)
      .putExtra(SearchManager.QUERY, query)
      .putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*"))
  }

  // ---------- where the phone is (for the weather) ----------

  /** The last rough location the phone knows, or null (needs ACCESS_COARSE_LOCATION). No GPS fix is started. */
  fun lastLocation(context: Context): Map<String, Double>? {
    if (context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED) throw IllegalStateException("location permission is off")
    val lm = context.getSystemService(android.location.LocationManager::class.java)
    val best = lm.getProviders(true).mapNotNull { runCatching { lm.getLastKnownLocation(it) }.getOrNull() }.maxByOrNull { it.time } ?: return null
    return mapOf("lat" to best.latitude, "lon" to best.longitude, "age" to (System.currentTimeMillis() - best.time).toDouble())
  }

  // ---------- status ----------

  /** Battery percent, whether it's charging, and (charging) about how long until full. */
  fun battery(context: Context): Map<String, Any?> {
    val bm = context.getSystemService(android.os.BatteryManager::class.java)
    val level = bm.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY)
    val charging = bm.isCharging
    val untilFull = if (charging && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) bm.computeChargeTimeRemaining().takeIf { it > 0 } else null
    val saver = context.getSystemService(android.os.PowerManager::class.java)?.isPowerSaveMode == true
    return mapOf("percent" to level, "charging" to charging, "minutesToFull" to untilFull?.let { (it / 60_000).toInt() }, "batterySaver" to saver)
  }

  /** The next alarm set in any clock app (epoch ms), or null. */
  fun nextAlarm(context: Context): Double? =
    context.getSystemService(android.app.AlarmManager::class.java)?.nextAlarmClock?.triggerTime?.toDouble()

  /**
   * What's playing: title, artist, app, playing or paused. Media sessions are visible to apps with
   * notification access (the same permission as reading notifications).
   */
  fun nowPlaying(context: Context): Map<String, Any?>? {
    val sessions = context.getSystemService(android.media.session.MediaSessionManager::class.java)
    val controllers = try {
      sessions.getActiveSessions(ComponentName(context, expo.modules.lainai.notify.LainNotificationListener::class.java))
    } catch (_: SecurityException) { throw IllegalStateException("notification access is off") }
    val c = controllers.firstOrNull { it.playbackState?.state == android.media.session.PlaybackState.STATE_PLAYING } ?: controllers.firstOrNull() ?: return null
    val m = c.metadata ?: return null
    val title = m.getString(android.media.MediaMetadata.METADATA_KEY_TITLE) ?: return null
    val app = runCatching { context.packageManager.getApplicationLabel(context.packageManager.getApplicationInfo(c.packageName, 0)).toString() }.getOrDefault(c.packageName)
    return mapOf(
      "title" to title,
      "artist" to (m.getString(android.media.MediaMetadata.METADATA_KEY_ARTIST) ?: m.getString(android.media.MediaMetadata.METADATA_KEY_ALBUM_ARTIST)),
      "album" to m.getString(android.media.MediaMetadata.METADATA_KEY_ALBUM),
      "app" to app,
      "playing" to (c.playbackState?.state == android.media.session.PlaybackState.STATE_PLAYING),
    )
  }

  // ---------- settings panels and sharing ----------

  /** Android's quick panel or settings page for [what]: apps can't switch Wi-Fi or Bluetooth themselves. */
  fun settingsPanel(context: Context, activity: Activity?, what: String) {
    val action = when (what.lowercase()) {
      "wifi", "wi-fi" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) Settings.Panel.ACTION_WIFI else Settings.ACTION_WIFI_SETTINGS
      "internet", "data", "mobile data" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) Settings.Panel.ACTION_INTERNET_CONNECTIVITY else Settings.ACTION_WIRELESS_SETTINGS
      "bluetooth" -> Settings.ACTION_BLUETOOTH_SETTINGS
      "nfc" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) Settings.Panel.ACTION_NFC else Settings.ACTION_NFC_SETTINGS
      "airplane", "airplane mode", "flight mode" -> Settings.ACTION_AIRPLANE_MODE_SETTINGS
      "location", "gps" -> Settings.ACTION_LOCATION_SOURCE_SETTINGS
      "hotspot", "tethering" -> Settings.ACTION_WIRELESS_SETTINGS
      "battery", "battery saver" -> Settings.ACTION_BATTERY_SAVER_SETTINGS
      "display", "brightness", "dark mode" -> Settings.ACTION_DISPLAY_SETTINGS
      "sound", "volume" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) Settings.Panel.ACTION_VOLUME else Settings.ACTION_SOUND_SETTINGS
      else -> throw IllegalStateException("no settings panel for $what")
    }
    start(context, activity, Intent(action))
  }

  /** Opens a link (wa.me chats, web pages) in the app that handles it. */
  fun openUrl(context: Context, activity: Activity?, url: String) {
    require(url.startsWith("https://") || url.startsWith("http://")) { "only web links" }
    start(context, activity, Intent(Intent.ACTION_VIEW, Uri.parse(url)))
  }

  /** Shares [text] to [packageName] (the app's own picker of chats), or to any app when null. */
  fun shareText(context: Context, activity: Activity?, packageName: String?, text: String): Boolean {
    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
    if (packageName != null) {
      if (context.packageManager.getLaunchIntentForPackage(packageName) == null) return false
      start(context, activity, send.setPackage(packageName))
    } else start(context, activity, Intent.createChooser(send, null))
    return true
  }

  // ---------- the clock app ----------

  /** cancel_timer, dismiss_alarm, snooze, show_alarms, show_timers. */
  fun clock(context: Context, activity: Activity?, action: String) {
    val intent = when (action) {
      "cancel_timer" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) Intent(AlarmClock.ACTION_DISMISS_TIMER) else Intent(AlarmClock.ACTION_SHOW_TIMERS)
      "dismiss_alarm" -> Intent(AlarmClock.ACTION_DISMISS_ALARM).putExtra(AlarmClock.EXTRA_ALARM_SEARCH_MODE, AlarmClock.ALARM_SEARCH_MODE_NEXT)
      "snooze" -> Intent(AlarmClock.ACTION_SNOOZE_ALARM)
      "show_timers" -> Intent(AlarmClock.ACTION_SHOW_TIMERS)
      else -> Intent(AlarmClock.ACTION_SHOW_ALARMS)
    }
    start(context, activity, intent)
  }
}
