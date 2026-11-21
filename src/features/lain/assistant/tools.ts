// What Lain can do (docs/PLAN-assistant.md §1). Ten tools at most: a 2B model picks the right one
// far more reliably from a short list. Tools that speak for the user (post, message) never run
// straight away: Lain asks, and they run only after a yes.
import { PermissionsAndroid, Platform } from 'react-native';
import { LainAi } from '../../../../modules/lain-ai/src';
import type { LainDb, Settings } from '../../../db/native';
import { catchUpSince, markCaughtUp, newSignals } from '../digest';
import { scheduleReminder } from './notices';
import { hhmm, parseClock, parseWhen, spokenWhen, startOfDay } from './when';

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
  return allowed(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
}

async function resolveUser(env: ToolEnv, raw: unknown): Promise<{ pub: string; username: string }> {
  const username = text(raw, 40).replace(/^@/, '').toLowerCase();
  if (!username) throw new Error('Who to? Give a @username.');
  const pub = await env.db.usernames.resolve(username);
  if (!pub) throw new Error(`There is no @${username} in Lain IO.`);
  if (pub === env.db.session?.pub) throw new Error('That is the user themself.');
  return { pub, username };
}

/** Today's (or tomorrow's) calendar and reminders, as short lines. Shared with the morning brief. */
export async function dayPlan(env: ToolEnv, offsetDays = 0): Promise<{ day: string; events: string[]; reminders: string[]; calendar: 'ok' | 'off' | 'unavailable' }> {
  const from = startOfDay(env.now) + offsetDays * 86_400_000;
  const to = from + 86_400_000;
  const day = new Date(from).toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long' });
  const reminders = env.db.lain.listReminders().filter((r) => r.at >= from && r.at < to).map((r) => `${hhmm(r.at)} ${r.text}`);
  let events: string[] = [];
  let calendar: 'ok' | 'off' | 'unavailable' = 'unavailable';
  if (LainAi?.calendarEvents) {
    if (await allowed(PermissionsAndroid.PERMISSIONS.READ_CALENDAR)) {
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
    usage: '{"text": text, "time": "YYYY-MM-DD HH:MM" or "HH:MM"} or {"text": text, "in_minutes": number}: you notify the user then',
    async run(args, env) {
      const what = text(args.text ?? args.reminder, 300);
      if (!what) throw new Error('What should I remind them of?');
      const at = parseWhen({ time: args.time ?? args.at ?? args.when, in_minutes: args.in_minutes }, env.now);
      if (!at) throw new Error('When? Give a time.');
      if (at <= env.now) throw new Error('That time has already passed.');
      const reminder = await env.db.lain.addReminder({ text: what, at });
      const notify = await allowNotifications();
      scheduleReminder(reminder);
      return { saved: true, reminder: what, when: spokenWhen(at, env.now), ...(notify ? {} : { warning: 'notifications are off for Lain IO, so it will only show in the app' }) };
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

const STOP = new Set(['the', 'a', 'an', 'my', 'i', 'is', 'am', 'are', 'that', 'to', 'of', 'and', 'me', 'about', 'in', 'on']);
function words(s: string): Set<string> {
  return new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !STOP.has(w)));
}

export const TOOLS = new Map(TOOL_LIST.map((t) => [t.name, t]));
export const TOOL_NAMES = new Set(TOOLS.keys());

/** The part of the system prompt that teaches the tool format. */
export const TOOLS_PROMPT = [
  'You can also act for the user, on their phone and in Lain IO. When they ask for one of the things below, reply with ONLY one line:',
  'CALL {"tool": "<name>", "args": {...}}',
  'Then stop. A RESULT line comes back; answer from it in one or two short sentences and say plainly what was done, with exact times and names. '
    + 'Never say you did something without a RESULT. If something needed is missing (what time? what text? to whom?), ask instead of guessing. '
    + 'Times are the user\'s local time; the current time is at the top of each message. For anything else, just talk. '
    + 'Messages are often spoken: if your name comes through as Lane or Elaine, they mean you, Lain.',
  'Tools:',
  ...TOOL_LIST.map((t) => `- ${t.name} ${t.usage}`),
  'Example: "wake me at 7" → CALL {"tool": "set_alarm", "args": {"time": "07:00"}}',
].join('\n');
