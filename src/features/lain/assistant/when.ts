// Times as the model writes them ("07:30", "7pm", "2026-11-21 18:00", "tomorrow 9:00",
// in_minutes: 20) turned into epoch ms, always in the phone's local time zone. Small models
// get relative times right more often than absolute ones, so both are accepted.

const pad = (n: number) => String(n).padStart(2, '0');

/** What the model is told the time is, at the top of every message. */
const REPEATS = ['daily', 'weekdays', 'weekends', 'weekly'] as const;
export type Repeat = (typeof REPEATS)[number];

/** "every day" / "weekdays" / "on mondays"… → a repeat rule, or null. */
export function parseRepeat(raw: unknown): Repeat | null {
  const s = typeof raw === 'string' ? raw.toLowerCase().trim() : '';
  if (!s || /^(no|none|once|never|false)$/.test(s)) return null;
  if ((REPEATS as readonly string[]).includes(s)) return s as Repeat;
  if (/week ?days|work ?days|monday (to|through|-) friday/.test(s)) return 'weekdays';
  if (/week ?ends?|saturday and sunday/.test(s)) return 'weekends';
  // Weekday names first: "monday" contains "day".
  if (/week|monday|tuesday|wednesday|thursday|friday|saturday|sunday/.test(s)) return 'weekly';
  if (/day|daily|night|morning|evening/.test(s)) return 'daily';
  return null;
}

/** The first time a reminder that starts at `at` and repeats by `repeat` comes after `now` (at itself if it's still ahead). */
export function nextOccurrence(at: number, repeat: Repeat | undefined | null, now = Date.now()): number {
  if (!repeat) return at;
  const d = new Date(at);
  const weekday = d.getDay();
  for (let i = 0; i < 800; i++) {
    const t = d.getTime();
    const day = d.getDay();
    const fits = repeat === 'daily' || (repeat === 'weekdays' && day >= 1 && day <= 5) || (repeat === 'weekends' && (day === 0 || day === 6)) || (repeat === 'weekly' && day === weekday);
    if (fits && t > now) return t;
    d.setDate(d.getDate() + 1); // calendar days: keeps the clock time across daylight-saving changes
  }
  return at;
}

/** "every day", "on weekdays", "every Monday" */
export function repeatLabel(repeat: Repeat, at: number): string {
  if (repeat === 'daily') return 'every day';
  if (repeat === 'weekdays') return 'on weekdays';
  if (repeat === 'weekends') return 'on weekends';
  return `every ${new Date(at).toLocaleDateString('en-US', { weekday: 'long' })}`;
}

/** "Saturday, November 21, 2026, 09:30" */
export function nowText(now = new Date()): string {
  const day = now.toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  return `${day}, ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

/** The time line for prompts without tools (brief, catch-up); she's told not to read it out. */
export function nowLine(now = new Date()): string {
  return `[Context, not to be read out. Now: ${nowText(now)}.]`;
}

/** "18:05" */
export const hhmm = (at: number) => { const d = new Date(at); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/** "today 18:05", "tomorrow 09:00", "Mon 24 Nov 09:00" */
export function spokenWhen(at: number, now = Date.now()): string {
  const day = startOfDay(at);
  const today = startOfDay(now);
  const label = day === today ? 'today' : day === today + 86_400_000 ? 'tomorrow'
    : new Date(at).toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' });
  return `${label} ${hhmm(at)}`;
}

export function startOfDay(at: number): number {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Hours and minutes from "7", "07:30", "7.30", "7pm", "7:30 am", "19h30". */
export function parseClock(text: string): { hour: number; minute: number } | null {
  const m = /^\s*(\d{1,2})(?:\s*[:.h]\s*(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\s*$/i.exec(text);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const suffix = m[3]?.toLowerCase().replace(/\./g, '');
  if (suffix === 'pm' && hour < 12) hour += 12;
  if (suffix === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/**
 * A moment from the model's arguments. A bare clock time means the next time it comes round
 * (later today, else tomorrow). Returns null when it can't be read.
 */
export function parseWhen(input: { time?: unknown; in_minutes?: unknown }, now = Date.now()): number | null {
  const minutes = Number(input.in_minutes);
  if (input.in_minutes !== undefined && input.in_minutes !== null && Number.isFinite(minutes) && minutes > 0) {
    return now + Math.round(minutes * 60_000);
  }
  if (typeof input.time !== 'string') return null;
  let text = input.time.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!text) return null;
  const inMatch = /^in (\d+(?:\.\d+)?) ?(min|mins|minutes?|h|hours?)$/.exec(text);
  if (inMatch) return now + Number(inMatch[1]) * (inMatch[2].startsWith('h') ? 3_600_000 : 60_000);

  let dayStart: number | null = null;
  const dated = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ t]+(.+))?$/.exec(text);
  if (dated) {
    dayStart = new Date(Number(dated[1]), Number(dated[2]) - 1, Number(dated[3])).getTime();
    text = dated[4] ?? '09:00';
  } else if (/^(today|tonight)\b/.test(text)) {
    dayStart = startOfDay(now);
    text = text.replace(/^(today|tonight)\s*(at\s*)?/, '') || (text.startsWith('tonight') ? '20:00' : '');
  } else if (/^tomorrow\b/.test(text)) {
    dayStart = startOfDay(now) + 86_400_000;
    text = text.replace(/^tomorrow\s*(at\s*)?/, '') || '09:00';
  }
  // "at 18:00", and seconds the model sometimes adds ("18:00:00").
  text = text.replace(/^at\s*/, '').replace(/(\d{1,2}:\d{2}):\d{2}$/, '$1');
  const clock = parseClock(text);
  if (!clock) return null;
  if (dayStart !== null) {
    const d = new Date(dayStart);
    d.setHours(clock.hour, clock.minute, 0, 0);
    return d.getTime();
  }
  const d = new Date(now);
  d.setHours(clock.hour, clock.minute, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}
