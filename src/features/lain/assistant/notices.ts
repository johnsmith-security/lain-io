// Notifications Lain schedules on this phone: reminders (synced in Gun, so each of your devices
// schedules its own) and the daily morning brief. The native side keeps them across reboots.
import { LainAi } from '../../../../modules/lain-ai/src';
import type { LainReminder } from '../../../db/native';
import { nextOccurrence, parseClock } from './when';

const REMINDER_PREFIX = 'r:';
const BRIEF_ID = 'brief';
/** A reminder this far in the past is done; it is removed from the synced list. */
export const REMINDER_KEEP_MS = 24 * 3_600_000;

/** When this phone should next show `r` (a repeating reminder's next time). */
export const reminderNext = (r: LainReminder, now = Date.now()) => nextOccurrence(r.at, r.repeat, now);

export function scheduleReminder(r: LainReminder) {
  const at = reminderNext(r);
  if (at <= Date.now()) return;
  // Repeating ones re-arm themselves natively after each time, so they keep going with the app closed.
  LainAi?.scheduleNotice?.(`${REMINDER_PREFIX}${r.id}`, at, 'Lain', r.text, `lainio://reminder/${r.id}`, false, r.repeat ?? null);
}

/**
 * Makes this phone's scheduled reminders match the synced list. `cancel` is false until the list
 * has had time to load, so an empty list at start-up doesn't wipe what's scheduled.
 */
export function syncReminders(list: LainReminder[], { cancel }: { cancel: boolean }) {
  if (!LainAi?.listNotices || !LainAi.cancelNotice) return;
  const wanted = new Map(list.filter((r) => reminderNext(r) > Date.now()).map((r) => [`${REMINDER_PREFIX}${r.id}`, r]));
  const scheduled = new Map(LainAi.listNotices().filter((n) => n.id.startsWith(REMINDER_PREFIX)).map((n) => [n.id, n]));
  if (cancel) for (const id of scheduled.keys()) if (!wanted.has(id)) LainAi.cancelNotice(id);
  for (const [id, r] of wanted) if (scheduled.get(id)?.at !== reminderNext(r)) scheduleReminder(r);
}

/** The next time `clock` ('07:30') comes round. */
export function nextAt(clock: string, now = Date.now()): number | null {
  const c = parseClock(clock);
  if (!c) return null;
  const d = new Date(now);
  d.setHours(c.hour, c.minute, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** Schedules (or cancels, for '') the daily morning brief notification. */
export function syncBrief(clock: string | undefined) {
  if (!LainAi?.scheduleNotice || !LainAi.cancelNotice) return;
  const at = clock ? nextAt(clock) : null;
  if (!at) { LainAi.cancelNotice(BRIEF_ID); return; }
  const existing = LainAi.listNotices?.().find((n) => n.id === BRIEF_ID);
  // Same time of day already armed: leave it (re-arming would skip today's if it's already due).
  if (existing && new Date(existing.at).getHours() === new Date(at).getHours() && new Date(existing.at).getMinutes() === new Date(at).getMinutes()) return;
  LainAi.scheduleNotice(BRIEF_ID, at, 'Good morning', 'Lain has your morning brief: today’s plans and what happened in the Wired. Tap to hear it.', 'lainio://brief', true, null);
}
