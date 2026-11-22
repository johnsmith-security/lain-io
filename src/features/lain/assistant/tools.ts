// What Lain can do (docs/PLAN-assistant.md §1). Ten tools at most: a 2B model picks the right one
// far more reliably from a short list. Tools that speak for the user (post, message) never run
// straight away: Lain asks, and they run only after a yes.
import { PermissionsAndroid, Platform } from 'react-native';
import { LainAi } from '../../../../modules/lain-ai/src';
import { listName, type LainDb, type Settings } from '../../../db/native';
import { catchUpSince, markCaughtUp, newSignals } from '../digest';
import { calculate, convert, formatNumber } from './calc';
import { define, forecast, geocode, sunTimes, timeIn, webSearch, wikipedia, type Place } from './knowledge';
import { feedsById, headlines } from '../../../lib/news';
import { reminderNext, scheduleReminder } from './notices';
import { hhmm, nextOccurrence, nowText, parseClock, parseRepeat, parseWhen, repeatLabel, spokenWhen, startOfDay } from './when';

/** `locked`: the request came from the assistant panel over the lock screen (docs/PLAN-3d-widget.md §3). */
export type ToolEnv = { db: LainDb; settings: Settings; now: number; locked?: boolean };
type Args = Record<string, unknown>;

export type Tool = {
  name: string;
  /** One line in the system prompt: arguments and what it does. */
  usage: string;
  /** For tools that act as the user: validates and returns the question to ask. Throws when it can't run. */
  confirm?: (args: Args, env: ToolEnv) => Promise<string>;
  run: (args: Args, env: ToolEnv) => Promise<Record<string, unknown>>;
};

const text = (v: unknown, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const quote = (s: string) => `“${s.length > 140 ? `${s.slice(0, 140)}…` : s}”`;

function needsNative<K extends keyof NonNullable<typeof LainAi>>(name: K): NonNullable<NonNullable<typeof LainAi>[K]> {
  const fn = LainAi?.[name];
  if (typeof fn !== 'function') throw new Error('This needs a newer build of the app.');
  return (fn as any).bind(LainAi);
}

/** Android permission names; empty on desktop, where PermissionsAndroid doesn't exist. */
const PERMS = (PermissionsAndroid?.PERMISSIONS ?? {}) as typeof PermissionsAndroid.PERMISSIONS;

async function allowed(permission: (typeof PermissionsAndroid.PERMISSIONS)[keyof typeof PermissionsAndroid.PERMISSIONS]): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  try {
    if (await PermissionsAndroid.check(permission)) return true;
    return (await PermissionsAndroid.request(permission)) === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    // No activity to ask from (a request from the assistant panel while the app is closed).
    return false;
  }
}

/** Tools that read private data or act as the user don't run over the lock screen. */
function unlocked(env: ToolEnv) {
  if (env.locked) throw new Error('the phone is locked; ask the user to unlock it first');
}

/** Notifications need asking for on Android 13+; reminders still save without them. */
export async function allowNotifications(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  if (Number(Platform.Version) < 33) return true;
  return allowed(PERMS.POST_NOTIFICATIONS);
}

async function resolveUser(env: ToolEnv, raw: unknown): Promise<{ pub: string; username: string }> {
  const username = text(raw, 40).replace(/^@/, '').toLowerCase();
  if (!username) throw new Error('Who to? Give a @username.');
  const pub = await env.db.usernames.resolve(username);
  if (!pub) throw new Error(`There is no @${username} in Lain IO.`);
  if (pub === env.db.session?.pub) throw new Error('That is the user themself.');
  return { pub, username };
}

/**
 * The synced reminders. They arrive from the database in the background; when the app was closed
 * (the panel woke it), give them a moment.
 */
async function settledReminders(env: ToolEnv) {
  let list = env.db.lain.listReminders();
  for (let i = 0; i < 10 && !list.length; i++) { await new Promise((r) => setTimeout(r, 150)); list = env.db.lain.listReminders(); }
  return list;
}

/** Today's (or tomorrow's) calendar and reminders, as short lines. Shared with the morning brief. */
export async function dayPlan(env: ToolEnv, offsetDays = 0): Promise<{ day: string; events: string[]; reminders: string[]; calendar: 'ok' | 'off' | 'unavailable' }> {
  const from = startOfDay(env.now) + offsetDays * 86_400_000;
  const to = from + 86_400_000;
  const day = new Date(from).toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long' });
  // Reminders arrive from the database in the background; when the app was closed (the panel woke
  // it), give them a moment, and fall back to the ones scheduled on this phone.
  const saved = (await settledReminders(env)).map((r) => ({ at: nextOccurrence(r.at, r.repeat, from - 1), text: r.text }));
  const scheduled = saved.length ? [] : (LainAi?.listNotices?.() ?? []).filter((n) => n.id.startsWith('r:')).map((n) => ({ at: n.at, text: n.body || n.title }));
  const reminders = [...saved, ...scheduled].filter((r) => r.at >= from && r.at < to && r.text).sort((a, b) => a.at - b.at).map((r) => `${hhmm(r.at)} ${r.text}`);
  let events: string[] = [];
  let calendar: 'ok' | 'off' | 'unavailable' = 'unavailable';
  if (LainAi?.calendarEvents) {
    if (await allowed(PERMS.READ_CALENDAR)) {
      const found = await LainAi.calendarEvents(from, to).catch(() => []);
      events = found.map((e) => `${e.allDay ? 'all day' : `${hhmm(e.start)}–${hhmm(e.end)}`} ${e.title}${e.location ? ` (${e.location})` : ''}`);
      calendar = 'ok';
    } else calendar = 'off';
  }
  return { day, events, reminders, calendar };
}

const TOOL_LIST: Tool[] = [
  {
    name: 'set_timer',
    usage: '{"minutes": number, "label"?: text}: start a countdown on the phone',
    async run(args) {
      const minutes = Number(args.minutes ?? (Number(args.seconds) / 60));
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 1440) throw new Error('How long should the timer be?');
      const label = text(args.label, 60) || null;
      await needsNative('setTimer')(Math.round(minutes * 60), label);
      return { started: true, length: minutes >= 1 ? `${+minutes.toFixed(1)} min` : `${Math.round(minutes * 60)} s`, label };
    },
  },
  {
    name: 'set_alarm',
    usage: '{"time": "HH:MM" (24-hour), "label"?: text}: set an alarm in the phone\'s clock',
    async run(args) {
      const clock = parseClock(text(args.time, 20));
      if (!clock) throw new Error('What time should the alarm be?');
      const label = text(args.label, 60) || null;
      await needsNative('setAlarm')(clock.hour, clock.minute, label);
      return { set: true, time: `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`, label };
    },
  },
  {
    name: 'remind_me',
    usage: '{"text": text, "time": "YYYY-MM-DD HH:MM" or "HH:MM", "repeat"?: "daily" | "weekdays" | "weekends" | "weekly"} or {"text": text, "in_minutes": number}: you notify the user then (and again by "repeat")',
    async run(args, env) {
      const what = text(args.text ?? args.reminder, 300);
      if (!what) throw new Error('What should I remind them of?');
      const repeat = parseRepeat(args.repeat ?? args.every ?? args.recurring);
      let at = parseWhen({ time: args.time ?? args.at ?? args.when, in_minutes: args.in_minutes }, env.now);
      if (!at) throw new Error('When? Give a time.');
      // "every Monday at 8": the first Monday at 8 from now.
      if (repeat === 'weekly' && typeof (args.day ?? args.weekday) === 'string') {
        const want = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].indexOf(String(args.day ?? args.weekday).toLowerCase());
        if (want >= 0) { const d = new Date(at); while (d.getDay() !== want || d.getTime() <= env.now) d.setDate(d.getDate() + 1); at = d.getTime(); }
      }
      if (repeat) at = nextOccurrence(at, repeat, env.now - 1);
      if (at <= env.now) throw new Error('That time has already passed.');
      const reminder = await env.db.lain.addReminder({ text: what, at, ...(repeat ? { repeat } : {}) });
      const notify = await allowNotifications();
      scheduleReminder(reminder);
      return {
        saved: true, reminder: what, when: spokenWhen(at, env.now), ...(repeat ? { repeats: repeatLabel(repeat, at) } : {}),
        ...(notify ? {} : { warning: 'notifications are off for Lain IO, so it will only show in the app' }),
      };
    },
  },
  {
    name: 'my_reminders',
    usage: '{}: the user\'s upcoming reminders',
    async run(_args, env) {
      unlocked(env);
      const list = (await settledReminders(env)).map((r) => ({ r, next: reminderNext(r, env.now) })).filter((x) => x.next > env.now).sort((a, b) => a.next - b.next);
      if (!list.length) return { reminders: 'none' };
      return { reminders: list.slice(0, 10).map(({ r, next }) => `${spokenWhen(next, env.now)}: ${r.text}${r.repeat ? ` (${repeatLabel(r.repeat, r.at)})` : ''}`) };
    },
  },
  {
    name: 'cancel_reminder',
    usage: '{"text": words from the reminder}: delete the reminder that matches',
    async run(args, env) {
      unlocked(env);
      const wanted = words(text(args.text ?? args.reminder ?? args.what, 300));
      const list = await settledReminders(env);
      let best: { id: string; text: string; score: number } | null = null;
      for (const r of list) {
        const have = words(r.text);
        const score = [...wanted].filter((w) => have.has(w)).length / Math.max(1, Math.min(wanted.size, have.size));
        if (!best || score > best.score) best = { id: r.id, text: r.text, score };
      }
      if (!best || best.score < 0.5) return { cancelled: false, reason: 'no reminder matches', reminders: list.slice(0, 6).map((r) => r.text) };
      await env.db.lain.deleteReminder(best.id);
      LainAi?.cancelNotice?.(`r:${best.id}`);
      return { cancelled: best.text };
    },
  },
  {
    name: 'add_event',
    usage: '{"title": text, "start": "YYYY-MM-DD HH:MM", "minutes"?: number, "place"?: text}: open the calendar with the event filled in, for the user to save',
    async run(args, env) {
      const title = text(args.title, 120);
      if (!title) throw new Error('What is the event called?');
      const start = parseWhen({ time: args.start ?? args.time ?? args.when }, env.now);
      if (!start) throw new Error('When does it start?');
      const minutes = Number(args.minutes) > 0 ? Math.min(24 * 60, Number(args.minutes)) : 60;
      await needsNative('addCalendarEvent')(title, start, start + minutes * 60_000, text(args.place ?? args.location, 120) || null);
      return { opened_calendar: true, title, when: spokenWhen(start, env.now), note: 'the user taps save in their calendar' };
    },
  },
  {
    name: 'my_day',
    usage: '{"day"?: "today" | "tomorrow"}: the user\'s calendar events and reminders',
    async run(args, env) {
      unlocked(env);
      const plan = await dayPlan(env, text(args.day, 12).toLowerCase() === 'tomorrow' ? 1 : 0);
      return {
        day: plan.day,
        events: plan.events.length ? plan.events : 'none',
        reminders: plan.reminders.length ? plan.reminders : 'none',
        ...(plan.calendar === 'ok' ? {} : { calendar: plan.calendar === 'off' ? 'calendar permission is off' : 'calendar not available' }),
      };
    },
  },
  {
    name: 'catch_up',
    usage: '{}: new posts in the Wired since the user last asked',
    async run(_args, env) {
      unlocked(env);
      const { lines, count } = await newSignals(env.db, catchUpSince(env.db));
      markCaughtUp(env.db, env.now);
      return count ? { new_posts: count, posts: lines, note: 'only talk about these; mention people by @name' } : { new_posts: 0 };
    },
  },
  {
    name: 'post',
    usage: '{"text": text}: publish a post in the Wired as the user (the app asks them first)',
    async confirm(args, env) {
      unlocked(env);
      const body = text(args.text ?? args.body, 1000);
      if (!body) throw new Error('What should the post say?');
      return `Post this to the Wired? ${quote(body)}`;
    },
    async run(args, env) {
      unlocked(env);
      const post = await env.db.social.createPost(text(args.text ?? args.body, 1000));
      return { posted: true, id: post.id };
    },
  },
  {
    name: 'message',
    usage: '{"to": "@username", "text": text}: send a private message as the user (the app asks them first)',
    async confirm(args, env) {
      unlocked(env);
      const { username } = await resolveUser(env, args.to ?? args.username);
      const body = text(args.text ?? args.message, 2000);
      if (!body) throw new Error('What should the message say?');
      return `Send @${username} this? ${quote(body)}`;
    },
    async run(args, env) {
      unlocked(env);
      const { pub, username } = await resolveUser(env, args.to ?? args.username);
      const conversation = await env.db.messages.openDirect(pub);
      await env.db.messages.send(conversation.id, text(args.text ?? args.message, 2000));
      return { sent: true, to: `@${username}` };
    },
  },
  {
    name: 'remember',
    usage: '{"fact": text}: save something the user asked you to remember about them',
    async run(args, env) {
      if (env.settings.lainMemory === false) throw new Error('Memory is turned off in Settings.');
      const fact = text(args.fact ?? args.text, 300);
      if (!fact) throw new Error('What should I remember?');
      await env.db.lain.addMemory({ text: fact, source: 'explicit', confidence: 0.9 });
      return { remembered: fact };
    },
  },
  {
    name: 'forget',
    usage: '{"fact": text}: delete a saved memory that matches',
    async run(args, env) {
      unlocked(env);
      const wanted = words(text(args.fact ?? args.text, 300));
      const facts = env.db.lain.listMemory();
      let best: { id: string; text: string; score: number } | null = null;
      for (const f of facts) {
        const have = words(f.text);
        const shared = [...wanted].filter((w) => have.has(w)).length;
        const score = shared / Math.max(1, Math.min(wanted.size, have.size));
        if (!best || score > best.score) best = { id: f.id, text: f.text, score };
      }
      if (!best || best.score < 0.5) return { forgotten: false, reason: 'no saved memory matches', saved: facts.slice(0, 5).map((f) => f.text) };
      await env.db.lain.deleteMemory(best.id);
      return { forgotten: best.text };
    },
  },
];

// ---------------- phone controls (PhoneControl.kt) ----------------

type Contact = { name: string; number: string; type: string };

/** "mum", "Bob", "+33 6 12…": a phone number, from the contacts when it's a name. */
async function resolveContact(raw: unknown): Promise<Contact> {
  const who = text(raw, 60);
  if (!who) throw new Error('Who? Give a name or a number.');
  if (/^[+\d][\d\s().-]{4,}$/.test(who)) return { name: who, number: who.replace(/[^\d+]/g, ''), type: '' };
  if (!(await allowed(PERMS.READ_CONTACTS))) throw new Error('contacts permission is off; the user can allow it in the app');
  const found = await needsNative('findContacts')(who);
  if (!found.length) throw new Error(`no contact called ${who}`);
  const sameName = found.filter((c) => c.name.toLowerCase() === found[0].name.toLowerCase());
  if (sameName.length > 1 && !sameName.some((c) => c.type === 'mobile')) {
    throw new Error(`${found[0].name} has several numbers (${sameName.map((c) => c.type || c.number).join(', ')}); ask which one`);
  }
  if (new Set(found.map((c) => c.name.toLowerCase())).size > 1 && found[0].name.toLowerCase() !== who.toLowerCase()) {
    throw new Error(`several contacts match "${who}": ${[...new Set(found.map((c) => c.name))].slice(0, 4).join(', ')}; ask which one`);
  }
  return sameName.find((c) => c.type === 'mobile') ?? found[0];
}

const PHONE_TOOLS: Tool[] = [
  {
    name: 'call',
    usage: '{"who": name or number}: phone someone (the app asks the user first)',
    async confirm(args, env) {
      unlocked(env);
      const c = await resolveContact(args.who ?? args.name ?? args.to ?? args.number);
      return `Call ${c.name}${c.type ? ` (${c.type})` : ''}?`;
    },
    async run(args, env) {
      unlocked(env);
      const c = await resolveContact(args.who ?? args.name ?? args.to ?? args.number);
      await allowed(PERMS.CALL_PHONE);
      const how = await needsNative('placeCall')(c.number);
      return how === 'calling' ? { calling: c.name } : { opened_dialer: c.name, note: 'the user taps call' };
    },
  },
  {
    name: 'text',
    usage: '{"who": name or number, "text": text}: write an SMS; the messaging app opens for the user to send it',
    async run(args, env) {
      unlocked(env);
      const c = await resolveContact(args.who ?? args.name ?? args.to ?? args.number);
      const body = text(args.text ?? args.message ?? args.body, 1000);
      if (!body) throw new Error('What should the text say?');
      await needsNative('composeText')(c.number, body);
      return { opened_messages: c.name, text: body, note: 'the user taps send' };
    },
  },
  {
    name: 'flashlight',
    usage: '{"on": true | false}: the phone\'s flashlight',
    async run(args) {
      const on = args.on !== false && args.on !== 'false' && args.state !== 'off';
      await needsNative('setTorch')(on);
      return { flashlight: on ? 'on' : 'off' };
    },
  },
  {
    name: 'volume',
    usage: '{"level"?: 0-100, "change"?: "up" | "down" | "mute", "stream"?: "media" | "ring" | "alarm"}: the phone\'s volume',
    async run(args) {
      const change = text(args.change ?? args.direction, 10).toLowerCase();
      const level = args.level !== undefined ? Number(args.level) : change === 'mute' ? 0 : undefined;
      const step = level === undefined ? (change === 'down' ? -15 : change === 'up' ? 15 : undefined) : undefined;
      if (level === undefined && step === undefined) throw new Error('Louder, quieter, or a level from 0 to 100?');
      const stream = text(args.stream, 12) || 'media';
      const now = await needsNative('setVolume')(stream, level === undefined || !Number.isFinite(level) ? null : Math.round(level), step ?? null);
      return { stream, volume: `${now}%` };
    },
  },
  {
    name: 'do_not_disturb',
    usage: '{"on": true | false, "minutes"?: number}: Do Not Disturb, optionally for a while',
    async run(args) {
      const on = args.on !== false && args.on !== 'false';
      const minutes = Number(args.minutes ?? (Number(args.hours) * 60));
      const ok = await needsNative('setDoNotDisturb')(on, on && Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) : null);
      if (!ok) return { done: false, note: 'Android opened the Do Not Disturb access setting: the user allows Lain IO there, then asks again' };
      return { do_not_disturb: on ? 'on' : 'off', ...(on && minutes > 0 ? { until: spokenWhen(Date.now() + minutes * 60_000) } : {}) };
    },
  },
  {
    name: 'open_app',
    usage: '{"app": name}: open an app on the phone',
    async run(args, env) {
      unlocked(env);
      const name = text(args.app ?? args.name, 40);
      if (!name) throw new Error('Which app?');
      const opened = await needsNative('openApp')(name);
      if (!opened) throw new Error(`no app called ${name} on this phone`);
      return { opened };
    },
  },
  {
    name: 'navigate',
    usage: '{"to": place, "mode"?: "drive" | "walk" | "bike" | "transit"}: directions in the maps app',
    async run(args) {
      const to = text(args.to ?? args.destination ?? args.place, 120);
      if (!to) throw new Error('Where to?');
      await needsNative('navigate')(to, text(args.mode, 10) || null);
      return { directions_to: to };
    },
  },
  {
    name: 'music',
    usage: '{"action": "play" | "pause" | "next" | "previous", "search"?: artist or song}: control music, or play something',
    async run(args) {
      const search = text(args.search ?? args.query ?? args.song ?? args.artist, 120);
      const action = text(args.action, 12).toLowerCase() || 'play';
      if (search && action === 'play') { await needsNative('playMusic')(search); return { playing: search, note: 'the music app opens' }; }
      await needsNative('mediaControl')(action);
      return { done: action };
    },
  },
  {
    name: 'clock',
    usage: '{"action": "cancel_timer" | "dismiss_alarm" | "snooze" | "show_alarms" | "show_timers"}: the clock app\'s timers and alarms',
    async run(args) {
      const action = text(args.action, 20).toLowerCase();
      if (!['cancel_timer', 'dismiss_alarm', 'snooze', 'show_alarms', 'show_timers'].includes(action)) throw new Error('cancel the timer, dismiss or snooze the alarm, or show alarms?');
      await needsNative('clockAction')(action);
      return { done: action };
    },
  },
  {
    name: 'calculate',
    usage: '{"expression": sum, e.g. "15% * 80" or "(3+4)*2"}: exact arithmetic (never do sums yourself)',
    async run(args) {
      const expression = text(args.expression ?? args.sum ?? args.query, 200);
      if (!expression) throw new Error('What should I calculate?');
      return { expression, result: formatNumber(calculate(expression)) };
    },
  },
  {
    name: 'convert',
    usage: '{"value": number, "from": unit, "to": unit}: units (length, weight, volume, speed, temperature, time, data)',
    async run(args) {
      const value = Number(args.value ?? args.amount);
      const from = text(args.from, 30); const to = text(args.to, 30);
      if (!from || !to) throw new Error('From which unit to which?');
      return { [`${formatNumber(value)} ${from}`]: `${formatNumber(convert(value, from, to))} ${to}` };
    },
  },
];

// ---------------- knowledge and notifications ----------------

/** Where "the weather" means: a named place, else the phone's last rough location. */
async function weatherPlace(raw: unknown): Promise<Place> {
  const named = text(raw, 80);
  if (named && !/^(here|home|outside|my (place|area|city|location))$/i.test(named)) {
    const place = await geocode(named);
    if (!place) throw new Error(`I can't find a place called ${named}`);
    return place;
  }
  if (!(await allowed(PERMS.ACCESS_COARSE_LOCATION))) throw new Error('location permission is off; ask which city');
  const here = await needsNative('lastLocation')();
  if (!here) throw new Error('the phone doesn\'t know where it is right now; ask which city');
  return { name: 'here', lat: here.lat, lon: here.lon };
}

/** For the morning brief: today's weather here, or null when the location isn't allowed (never asks). */
export async function briefWeather(): Promise<string | null> {
  try {
    if (Platform.OS !== 'android' || !(await PermissionsAndroid.check(PERMS.ACCESS_COARSE_LOCATION))) return null;
    const here = await LainAi?.lastLocation?.();
    if (!here) return null;
    const f = await forecast(here.lat, here.lon);
    return `now ${f.now}; today ${f.today}`;
  } catch {
    return null;
  }
}

const ago = (at: number, now: number) => {
  const m = Math.round((now - at) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

/** Notification access is off: open Android's screen for it, and tell the model. */
async function needNotificationAccess(): Promise<Record<string, unknown> | null> {
  if (needsNative('notificationAccess')()) return null;
  await needsNative('openNotificationAccess')();
  return { done: false, note: 'Android opened the Notification access screen: the user allows Lain IO there, then asks again' };
}

/** The notification to reply to: the newest one from that person (or app) that takes replies. */
async function replyTarget(raw: unknown) {
  const who = text(raw, 60).replace(/^@/, '').toLowerCase();
  if (!who) throw new Error('Reply to whom?');
  const all = await needsNative('listNotifications')(null, 30);
  const match = all.find((n) => n.canReply && (n.title.toLowerCase().includes(who) || n.app.toLowerCase().includes(who)));
  if (!match) throw new Error(`there's no notification from ${who} that I can reply to`);
  return match;
}

/** "milk, eggs and bread" or ["milk", "eggs"] → ["milk", "eggs", "bread"]. */
function itemsOf(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw.map(String) : text(raw, 400).split(/,|\band\b|\n/);
  return parts.map((p) => p.trim().replace(/^(some|a|an)\s+/i, '')).filter(Boolean).slice(0, 20);
}

const LIST_TOOLS: Tool[] = [
  {
    name: 'list_add',
    usage: '{"list": "shopping" | "todo" | name, "items": text or [texts]}: add to one of the user\'s lists',
    async run(args, env) {
      const list = listName(text(args.list ?? args.name, 40) || 'todo');
      const items = itemsOf(args.items ?? args.item ?? args.text);
      if (!items.length) throw new Error('Add what?');
      for (const item of items) await env.db.lain.addListItem({ list, text: item });
      return { added: items, list, now_on_it: env.db.lain.listItems(list).length };
    },
  },
  {
    name: 'list_show',
    usage: '{"list"?: name}: what\'s on a list (or which lists there are)',
    async run(args, env) {
      unlocked(env);
      const wanted = text(args.list ?? args.name, 40);
      if (!wanted) {
        const all = env.db.lain.listItems();
        const names = [...new Set(all.map((i) => i.list))];
        return names.length ? { lists: names.map((n) => `${n} (${all.filter((i) => i.list === n).length})`) } : { lists: 'none yet' };
      }
      const list = listName(wanted);
      const items = env.db.lain.listItems(list).map((i) => i.text);
      return { list, items: items.length ? items : 'empty' };
    },
  },
  {
    name: 'list_remove',
    usage: '{"list"?: name, "items": text or [texts] or "all"}: take things off a list (bought, done)',
    async run(args, env) {
      const list = text(args.list ?? args.name, 40) ? listName(text(args.list ?? args.name, 40)) : undefined;
      const onList = env.db.lain.listItems(list);
      const asked = itemsOf(args.items ?? args.item ?? args.text);
      const all = asked.length === 1 && /^(all|everything|the whole list)$/i.test(asked[0]);
      const gone = all ? onList : onList.filter((i) => asked.some((a) => i.text.toLowerCase().includes(a.toLowerCase()) || a.toLowerCase().includes(i.text.toLowerCase())));
      if (!gone.length) return { removed: [], reason: 'nothing on the list matches', on_the_list: onList.map((i) => i.text) };
      for (const i of gone) await env.db.lain.removeListItem(i.id);
      return { removed: gone.map((i) => i.text), ...(list ? { list } : {}) };
    },
  },
];

/** Messaging apps Lain can hand a text to. */
const MESSENGERS: Record<string, string> = {
  whatsapp: 'com.whatsapp', signal: 'org.thoughtcrime.securesms', telegram: 'org.telegram.messenger',
  messenger: 'com.facebook.orca', instagram: 'com.instagram.android', discord: 'com.discord', element: 'im.vector.app',
};

const MORE_PHONE_TOOLS: Tool[] = [
  {
    name: 'battery',
    usage: '{}: the phone\'s battery level and charging',
    async run() {
      const b = needsNative('battery')();
      return { battery: `${b.percent}%`, charging: b.charging, ...(b.minutesToFull ? { full_in: `${b.minutesToFull} min` } : {}), ...(b.batterySaver ? { battery_saver: 'on' } : {}) };
    },
  },
  {
    name: 'now_playing',
    usage: '{}: the song or audio playing on the phone now',
    async run() {
      const off = await needNotificationAccess();
      if (off) return off;
      const p = await needsNative('nowPlaying')();
      if (!p) return { playing: 'nothing' };
      return { title: p.title, ...(p.artist ? { artist: p.artist } : {}), ...(p.album ? { album: p.album } : {}), app: p.app, state: p.playing ? 'playing' : 'paused' };
    },
  },
  {
    name: 'contact_info',
    usage: '{"who": name}: a contact\'s phone numbers',
    async run(args, env) {
      unlocked(env);
      const who = text(args.who ?? args.name, 60);
      if (!who) throw new Error('Whose number?');
      if (!(await allowed(PERMS.READ_CONTACTS))) throw new Error('contacts permission is off; the user can allow it in the app');
      const found = await needsNative('findContacts')(who);
      if (!found.length) return { found: false, who };
      return { contacts: found.map((c) => `${c.name}${c.type ? ` (${c.type})` : ''}: ${c.number}`) };
    },
  },
  {
    name: 'send_via',
    usage: '{"app": "whatsapp" | "signal" | "telegram" | "messenger", "text": text, "who"?: name}: open that app with the text written; the user picks the chat or taps send',
    async run(args, env) {
      unlocked(env);
      const app = text(args.app, 20).toLowerCase();
      const pkg = MESSENGERS[app];
      if (!pkg) throw new Error(`Lain can hand text to ${Object.keys(MESSENGERS).join(', ')}`);
      const body = text(args.text ?? args.message, 1000);
      if (!body) throw new Error('What should it say?');
      const who = text(args.who ?? args.to, 60);
      // WhatsApp opens the right chat straight away from an international number (wa.me).
      if (app === 'whatsapp' && who) {
        const contact = await resolveContact(who).catch(() => null);
        const digits = contact?.number.startsWith('+') ? contact.number.replace(/\D/g, '') : null;
        if (digits) { await needsNative('openUrl')(`https://wa.me/${digits}?text=${encodeURIComponent(body)}`); return { opened: `WhatsApp chat with ${contact!.name}`, text: body, note: 'the user taps send' }; }
      }
      const ok = await needsNative('shareText')(pkg, body);
      if (!ok) throw new Error(`${app} isn't installed`);
      return { opened: app, text: body, note: who ? `the user picks the chat with ${who} and taps send` : 'the user picks the chat and taps send' };
    },
  },
  {
    name: 'settings_panel',
    usage: '{"what": "wifi" | "bluetooth" | "internet" | "airplane" | "location" | "hotspot" | "battery" | "display" | "sound"}: open that setting for the user (Android doesn\'t let apps switch these)',
    async run(args) {
      const what = text(args.what ?? args.setting ?? args.name, 20).toLowerCase();
      if (!what) throw new Error('Which setting?');
      await needsNative('settingsPanel')(what);
      return { opened: `${what} settings`, note: 'the user switches it there' };
    },
  },
  {
    name: 'routine',
    usage: '{"name": "good_night" | "good_morning"}: good night turns on Do Not Disturb until the next alarm and says tomorrow\'s first plans; good morning gives the weather and today',
    async run(args, env) {
      const name = text(args.name ?? args.routine, 20).toLowerCase().replace(/[\s-]+/g, '_');
      if (name === 'good_morning' || name === 'morning') {
        const weather = await briefWeather();
        const day = env.locked ? null : await dayPlan(env, 0);
        const news = await headlines(feedsById(env.settings.newsFeeds), { limit: 3, now: env.now }).catch(() => null);
        return {
          weather: weather ?? 'unknown (location is off)',
          ...(day ? { today: [...day.events, ...day.reminders].length ? [...day.events, ...day.reminders] : 'nothing planned' } : {}),
          ...(news?.items.length ? { headlines: news.items.map((h) => `${h.title} (${h.source})`) } : {}),
        };
      }
      if (name !== 'good_night' && name !== 'night' && name !== 'bedtime') throw new Error('The routines are good night and good morning.');
      const alarm = LainAi?.nextAlarm?.() ?? null;
      const minutes = alarm ? Math.round((alarm - env.now) / 60_000) : null;
      const until = minutes && minutes > 0 && minutes <= 16 * 60 ? minutes : 8 * 60;
      const dnd = await needsNative('setDoNotDisturb')(true, until);
      const tomorrow = env.locked ? null : await dayPlan(env, 1);
      return {
        do_not_disturb: dnd ? `on until ${hhmm(env.now + until * 60_000)}` : 'needs access: Android opened the setting',
        next_alarm: alarm ? spokenWhen(alarm, env.now) : 'none set',
        ...(tomorrow ? { tomorrow: [...tomorrow.events, ...tomorrow.reminders].slice(0, 3).join('; ') || 'nothing planned' } : {}),
      };
    },
  },
];

const KNOWLEDGE_TOOLS: Tool[] = [
  {
    name: 'world_time',
    usage: '{"place": city}: the time in another city and how far ahead or behind it is',
    async run(args) {
      const where = text(args.place ?? args.city ?? args.location, 80);
      if (!where) throw new Error('Which city?');
      const place = await geocode(where);
      if (!place?.timezone) throw new Error(`I can't find a place called ${where}`);
      return { place: place.name, ...timeIn(place.timezone) };
    },
  },
  {
    name: 'sun',
    usage: '{"place"?: city, "day"?: "today" | "tomorrow"}: sunrise and sunset',
    async run(args) {
      const place = await weatherPlace(args.place ?? args.city ?? args.location);
      const s = await sunTimes(place.lat, place.lon);
      const day = text(args.day, 12).toLowerCase() === 'tomorrow' ? 'tomorrow' : 'today';
      return { place: place.name, day, ...s[day] };
    },
  },
  {
    name: 'define',
    usage: '{"word": word}: what a word means (Wiktionary)',
    async run(args) {
      const word = text(args.word ?? args.term ?? args.text, 60);
      if (!word) throw new Error('Which word?');
      return (await define(word)) ?? { found: false, word };
    },
  },
  {
    name: 'weather',
    usage: '{"place"?: city (default: where the phone is), "day"?: "now" | "today" | "tomorrow"}: the weather and forecast',
    async run(args) {
      const place = await weatherPlace(args.place ?? args.city ?? args.location);
      const f = await forecast(place.lat, place.lon);
      const when = text(args.day ?? args.when, 12).toLowerCase();
      return {
        place: place.name,
        ...(when === 'tomorrow' ? { tomorrow: f.tomorrow } : when === 'today' ? { today: f.today } : { now: f.now, today: f.today }),
        units: '°C, km/h',
      };
    },
  },
  {
    name: 'wikipedia',
    usage: '{"topic": text}: look up a person, place, thing or event; answer in two or three sentences from the summary',
    async run(args) {
      const topic = text(args.topic ?? args.query ?? args.subject, 120);
      if (!topic) throw new Error('Look up what?');
      const article = await wikipedia(topic);
      if (!article) return { found: false, topic };
      return { title: article.title, summary: article.summary };
    },
  },
  {
    name: 'web_search',
    usage: '{"query": text}: search the web (DuckDuckGo) for a fact or a well-known thing, e.g. "capital of Australia"; it knows little that is recent or local',
    async run(args) {
      const query = text(args.query ?? args.q ?? args.topic ?? args.text, 160);
      if (!query) throw new Error('Search for what?');
      const hit = await webSearch(query);
      if (hit.options) return { found: false, query: hit.query, could_mean: hit.options, note: 'ask which one they mean' };
      if (!hit.found) return { found: false, query: hit.query, note: 'no instant answer: say you couldn\'t find it (for recent events, the news tool)' };
      return { title: hit.title, answer: hit.answer, summary: hit.summary, facts: hit.facts, source: hit.source };
    },
  },
  {
    name: 'news',
    usage: '{"topic"?: "world" | "tech" | "science" | "japan" | a subject}: the latest headlines from the user\'s news sources; say the two or three that matter, each with its source',
    async run(args, env) {
      const topic = text(args.topic ?? args.subject ?? args.query ?? args.about, 80);
      const { items, failed } = await headlines(feedsById(env.settings.newsFeeds), { topic, limit: 6, now: env.now });
      if (!items.length) {
        if (failed.length && !topic) throw new Error('the news sources didn\'t answer; is the phone offline?');
        return { found: false, ...(topic ? { topic } : {}), note: 'nothing in today\'s headlines from their sources' };
      }
      return {
        ...(topic ? { topic } : {}),
        headlines: items.map((h) => `${h.title} (${h.source}${h.at ? `, ${ago(h.at, env.now)}` : ''})${h.summary ? `: ${h.summary.slice(0, 160)}` : ''}`),
      };
    },
  },
  {
    name: 'notifications',
    usage: '{"app"?: name}: the notifications on the phone now; summarize them and say which one matters',
    async run(args, env) {
      unlocked(env);
      const off = await needNotificationAccess();
      if (off) return off;
      const list = await needsNative('listNotifications')(text(args.app, 40) || null, 12);
      if (!list.length) return { notifications: 'none' };
      return {
        count: list.length,
        notifications: list.map((n) => `${n.app} · ${n.title}${n.text ? `: ${n.text}` : ''} (${ago(n.at, env.now)})${n.canReply ? ' [can reply]' : ''}`),
      };
    },
  },
  {
    name: 'reply',
    usage: '{"to": person or app, "text": text}: answer a notification (WhatsApp, Signal, Messages…) through its reply button (the app asks the user first)',
    async confirm(args, env) {
      unlocked(env);
      if (!needsNative('notificationAccess')()) throw new Error('notification access is off; ask them to allow it in Settings → Lain as assistant');
      const target = await replyTarget(args.to ?? args.who ?? args.name);
      const body = text(args.text ?? args.message, 1000);
      if (!body) throw new Error('What should the reply say?');
      return `Reply to ${target.title} on ${target.app}? ${quote(body)}`;
    },
    async run(args, env) {
      unlocked(env);
      const target = await replyTarget(args.to ?? args.who ?? args.name);
      await needsNative('replyToNotification')(target.key, text(args.text ?? args.message, 1000));
      return { replied: target.title, app: target.app };
    },
  },
];

const STOP = new Set(['the', 'a', 'an', 'my', 'i', 'is', 'am', 'are', 'that', 'to', 'of', 'and', 'me', 'about', 'in', 'on']);
function words(s: string): Set<string> {
  return new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !STOP.has(w)));
}

// ---------------- plugins (desktop) ----------------

const ALL_TOOLS = [...TOOL_LIST, ...LIST_TOOLS, ...PHONE_TOOLS, ...MORE_PHONE_TOOLS, ...KNOWLEDGE_TOOLS];
export const TOOLS = new Map(ALL_TOOLS.map((t) => [t.name, t]));
export const TOOL_NAMES = new Set(TOOLS.keys());

/**
 * The native functions each tool needs. A tool whose functions this build doesn't have (the
 * phone's timers and calls on desktop, for example) is never offered.
 */
const NEEDS: Record<string, string[]> = {
  set_timer: ['setTimer'], set_alarm: ['setAlarm'], add_event: ['addCalendarEvent'], clock: ['clockAction'],
  call: ['placeCall', 'findContacts'], text: ['composeText'], contact_info: ['findContacts'], send_via: ['shareText'],
  flashlight: ['setTorch'], volume: ['setVolume'], do_not_disturb: ['setDoNotDisturb'], routine: ['setDoNotDisturb'],
  open_app: ['openApp'], navigate: ['navigate'], music: ['mediaControl'], now_playing: ['nowPlaying'],
  battery: ['battery'], settings_panel: ['settingsPanel'], notifications: ['listNotifications'], reply: ['replyToNotification'],
};
export function toolAvailable(name: string): boolean {
  if (!TOOLS.has(name)) return false;
  const lain = LainAi as Record<string, unknown> | null;
  return (NEEDS[name] ?? []).every((fn) => typeof lain?.[fn] === 'function');
}

/** A plugin's tool (desktop, MCP), as lain-server lists it. */
export type PluginToolInfo = {
  name: string; plugin: string; tool: string; description: string; permission: 'ask' | 'allow' | 'off';
  inputSchema: { properties?: Record<string, { type?: string; description?: string }>; required?: string[] } | null;
};

/**
 * Makes plugin tools Lain tools (desktop). Tools set to "ask" in the plugin manager ask first,
 * like posting does; "allow" ones run straight away. Returns the names added.
 */
export function registerPluginTools(list: PluginToolInfo[], call: (name: string, args: Record<string, unknown>, approved: boolean) => Promise<{ result?: unknown; error?: string }>): string[] {
  for (const name of [...TOOLS.keys()]) if ((TOOLS.get(name) as Tool & { plugin?: boolean }).plugin) { TOOLS.delete(name); TOOL_NAMES.delete(name); }
  for (const t of list) {
    if (t.permission === 'off' || TOOLS.has(t.name)) continue;
    const props = Object.entries(t.inputSchema?.properties ?? {}).slice(0, 6);
    const shape = props.length ? `{${props.map(([k, v]) => `"${k}"${t.inputSchema?.required?.includes(k) ? '' : '?'}: ${v.type ?? 'value'}`).join(', ')}}` : '{}';
    const run = async (args: Record<string, unknown>, approved: boolean) => {
      const out = await call(t.name, args, approved);
      if (out.error) throw new Error(out.error);
      return { result: out.result };
    };
    const tool: Tool & { plugin: true } = {
      plugin: true,
      name: t.name,
      usage: `${shape}: ${t.description || t.tool} (plugin: ${t.plugin})`,
      ...(t.permission === 'ask' ? { confirm: async (args: Record<string, unknown>) => `Use ${t.plugin} to ${t.tool.replace(/_/g, ' ')}${Object.keys(args).length ? ` (${Object.entries(args).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ').slice(0, 160)})` : ''}?` } : {}),
      run: (args) => run(args, true),
    };
    TOOLS.set(t.name, tool);
    TOOL_NAMES.add(t.name);
  }
  return list.filter((t) => t.permission !== 'off').map((t) => t.name);
}

/**
 * The tools offered with one message (router.ts picks them), as the lines the model reads.
 * A 2B model chooses well from a few tools, so the system prompt teaches the format and each
 * message lists only the tools that fit it.
 */
export function toolsLine(names: string[], now = new Date()): string {
  const tools = names.map((n) => TOOLS.get(n)).filter((t): t is Tool => Boolean(t));
  const head = `[Context, not to be read out. Now: ${nowText(now)}.`;
  if (!tools.length) return `${head} No tools for this message: just talk.]`;
  return [`${head} Tools for this message:`, ...tools.map((t) => `- ${t.name} ${t.usage}`), ']'].join('\n');
}

/** The part of the system prompt that teaches the tool format. */
export const TOOLS_PROMPT = [
  'You can also act for the user, on their phone and in Lain IO. Each message starts with a [Context …] block: the current time and the tools you can use for that message. Never read that block out or repeat the date.',
  'When the user asks for one of the listed things, your whole reply is ONLY one line:',
  'CALL {"tool": "<name>", "args": {...}}',
  'Never say you did something (set, started, turned on or off, called, played, muted, reminded, remembered, opened) without a RESULT: to do it, reply with the CALL line.',
  'Then stop. A RESULT line comes back; answer from it in one or two short sentences and say plainly what was done, with exact times and names. '
    + 'Never say you did something without a RESULT. If something needed is missing (what time? what text? to whom?), ask instead of guessing. '
    + 'Times are the user\'s local time; the current time is at the top of each message. For anything else, just talk. '
    + 'Messages are often spoken: if your name comes through as Lane or Elaine, they mean you, Lain.',
  'If they ask you to do something on the phone and no listed tool can, say plainly that you can\'t do that yet.',
  'Never repeat the user\'s words and never write a RESULT yourself: the app sends it.',
  'Examples of the user\'s message and your whole reply, when the tool is listed:',
  'User: set a timer for 10 minutes\nYou: CALL {"tool": "set_timer", "args": {"minutes": 10}}',
  'User: wake me at 7\nYou: CALL {"tool": "set_alarm", "args": {"time": "07:00"}}',
  'User: remind me to call mum in 20 minutes\nYou: CALL {"tool": "remind_me", "args": {"text": "call mum", "in_minutes": 20}}',
  'User: remember that I like rain\nYou: CALL {"tool": "remember", "args": {"fact": "likes rain"}}',
  'User: call dad\nYou: CALL {"tool": "call", "args": {"who": "dad"}}',
  'User: torch on\nYou: CALL {"tool": "flashlight", "args": {"on": true}}',
  'User: play some jazz\nYou: CALL {"tool": "music", "args": {"action": "play", "search": "jazz"}}',
  'User: what\'s 15% of 80\nYou: CALL {"tool": "calculate", "args": {"expression": "15% * 80"}}',
  'User: any tech news?\nYou: CALL {"tool": "news", "args": {"topic": "tech"}}',
  'User: search the web for the capital of Australia\nYou: CALL {"tool": "web_search", "args": {"query": "capital of Australia"}}',
].join('\n');
