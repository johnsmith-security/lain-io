// The fast path: clear, everyday commands ("timer 5 minutes", "torch on", "volume up", "what's 15%
// of 80") run their tool straight away and get a short spoken line, with no model call. That's how a
// phone assistant answers in well under a second, where a model turn takes about 3 s (two passes:
// the CALL, then the answer). Only a whole message matching a strict pattern qualifies; anything
// else ("set a timer for when the pasta's done") goes to the model as before. Tools that act for
// the user (post, message, call, reply) never take this path: they ask first. Pure: tested in Node.
import { calculate, convert } from './calc';
import type { ToolCall } from './protocol';

const WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40, 'forty-five': 45, fifty: 50, sixty: 60, ninety: 90, half: 0.5 };
const num = (s: string) => (s in WORDS ? WORDS[s] : Number(s.replace(',', '.')));
const N = String.raw`(\d+(?:[.,]\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|forty-five|fifty|sixty|ninety|half)`;

/** The message without her name, politeness and end punctuation: "Lain, torch on please!" → "torch on". */
export function bare(text: string): string {
  return text.toLowerCase().trim()
    .replace(/[.!?]+$/, '')
    .replace(/^(?:(?:hey|ok|okay|hi)\s+)?(?:lain|lane|elaine)\b[,!:]?\s*/, '')
    .replace(/^(?:(?:can|could|would|will) you\s+|please\s+)+/, '')
    .replace(/[,\s]+(?:please|thanks|thank you)$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const UNIT = String.raw`(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)`;
const minutesOf = (n: number, unit: string) => (/^h/.test(unit) ? n * 60 : /^s/.test(unit) ? n / 60 : n);

const PATTERNS: Array<[RegExp, (m: RegExpMatchArray) => ToolCall | null]> = [
  // timers
  [new RegExp(String.raw`^(?:set |start )?(?:a |an )?(?:timer|countdown)(?: for)? ${N} ${UNIT}$`), (m) => ({ tool: 'set_timer', args: { minutes: minutesOf(num(m[1]), m[2]) } })],
  [new RegExp(String.raw`^(?:set |start )?(?:a |an )?${N}[- ]${UNIT} (?:timer|countdown)$`), (m) => ({ tool: 'set_timer', args: { minutes: minutesOf(num(m[1]), m[2]) } })],
  [/^(?:cancel|stop) (?:the |my )?timer$/, () => ({ tool: 'clock', args: { action: 'cancel_timer' } })],
  // alarms ("7", "7:30", "7 am", "19:00")
  [/^(?:set (?:an |the |my )?alarm (?:for|at)|wake me(?: up)? at|alarm (?:for|at)?) ?(\d{1,2})(?::(\d{2}))? ?(am|pm|a\.m|p\.m)?$/, (m) => {
    let h = Number(m[1]);
    const min = Number(m[2] ?? 0);
    const pm = m[3]?.startsWith('p');
    if (m[3] && (h < 1 || h > 12)) return null;
    if (pm && h < 12) h += 12;
    if (m[3] && !pm && h === 12) h = 0;
    if (h > 23 || min > 59) return null;
    return { tool: 'set_alarm', args: { time: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}` } };
  }],
  [/^snooze(?: it| the alarm)?$/, () => ({ tool: 'clock', args: { action: 'snooze' } })],
  [/^(?:stop|dismiss|turn off) (?:the |my )?alarm$/, () => ({ tool: 'clock', args: { action: 'dismiss_alarm' } })],
  // torch
  [/^(?:turn |switch )?(?:the )?(?:torch|flash ?light) (on|off)$/, (m) => ({ tool: 'flashlight', args: { on: m[1] === 'on' } })],
  [/^(?:turn|switch) (on|off) (?:the )?(?:torch|flash ?light)$/, (m) => ({ tool: 'flashlight', args: { on: m[1] === 'on' } })],
  // volume
  [/^(?:turn )?(?:the )?volume (up|down)$|^turn (?:it|the volume) (up|down)$/, (m) => ({ tool: 'volume', args: { change: m[1] ?? m[2] } })],
  [/^louder$/, () => ({ tool: 'volume', args: { change: 'up' } })],
  [/^(?:quieter|softer)$/, () => ({ tool: 'volume', args: { change: 'down' } })],
  [/^mute$/, () => ({ tool: 'volume', args: { change: 'mute' } })],
  [/^(?:set )?(?:the )?volume (?:to )?(\d{1,3})(?: ?%| percent)?$/, (m) => (Number(m[1]) <= 100 ? { tool: 'volume', args: { level: Number(m[1]) } } : null)],
  // music
  [/^(?:pause|stop)(?: the)?(?: music| song)?$/, () => ({ tool: 'music', args: { action: 'pause' } })],
  [/^(?:resume|unpause|play)(?: the)?(?: music)?$/, () => ({ tool: 'music', args: { action: 'play' } })],
  [/^(?:next|skip)(?: song| track| this)?$/, () => ({ tool: 'music', args: { action: 'next' } })],
  [/^(?:previous|last|go back a)(?: song| track)$/, () => ({ tool: 'music', args: { action: 'previous' } })],
  // battery
  [/^(?:what'?s |what is |how much )?(?:my |the )?battery(?: level| left| at)?$|^how much battery(?: do i have)?(?: left)?$/, () => ({ tool: 'battery', args: {} })],
  // do not disturb
  [/^(?:turn |switch )?(on|off) do not disturb$|^do not disturb (on|off)$|^(?:turn |switch )?do not disturb (on|off)$/, (m) => ({ tool: 'do_not_disturb', args: { on: (m[1] ?? m[2] ?? m[3]) === 'on' } })],
];

/** A sum written plainly: digits, operators, "percent", "times"… (calculate() decides if it's valid). */
const SUM = /^(?:what'?s|what is|calculate|how much is) ([\d\s.,+\-*/x×÷^%()]+|[\d\s.,+\-*/x×÷^%()a-z]+?)$/;
const CONVERT = new RegExp(String.raw`^(?:convert |what'?s |what is |how much is )?(\d+(?:[.,]\d+)?) ([a-z°/]+(?: [a-z]+)?) (?:to|in|into) ([a-z°/]+(?: [a-z]+)?)$`);

/** The tool call a clear command asks for, if the fast path should take it; else null. */
export function quickCall(text: string, available: (tool: string) => boolean = () => true): ToolCall | null {
  const s = bare(text);
  if (!s || s.length > 60) return null;
  for (const [re, make] of PATTERNS) {
    const m = s.match(re);
    if (!m) continue;
    const call = make(m);
    if (call && available(call.tool)) return call;
    return null;
  }
  const sum = s.match(SUM);
  if (sum && /\d/.test(sum[1]) && available('calculate')) {
    try { calculate(sum[1]); return { tool: 'calculate', args: { expression: sum[1].trim() } }; } catch { /* not a sum */ }
  }
  const conv = s.match(CONVERT);
  if (conv && available('convert')) {
    try { convert(num(conv[1]), conv[2], conv[3]); return { tool: 'convert', args: { value: num(conv[1]), from: conv[2], to: conv[3] } }; } catch { /* unknown units */ }
  }
  return null;
}

const pick = (lines: string[], seed: number) => lines[Math.abs(Math.floor(seed)) % lines.length];

/**
 * What she says after the fast path ran `call` and got `result`, in her voice, or null when the
 * model should answer instead (an error, or something that needs explaining). `seed` picks the wording.
 */
export function quickAnswer(call: ToolCall, result: Record<string, unknown>, seed = Date.now()): string | null {
  if (!result || result.error || result.done === false) return null;
  const r = result as Record<string, string | boolean | undefined>;
  switch (call.tool) {
    case 'set_timer': {
      const what = r.label ? ` for ${r.label}` : '';
      return pick([`${r.length}${what}. I'll tell you when it's over.`, `Counting down ${r.length}${what}.`, `${r.length}${what}, starting now.`], seed);
    }
    case 'set_alarm':
      return pick([`Alarm at ${r.time}.`, `${r.time}. I'll wake you.`, `Set for ${r.time}.`], seed);
    case 'flashlight':
      return r.flashlight === 'on' ? pick(['Light\'s on.', 'There. Light.'], seed) : pick(['Light\'s off.', 'Dark again.'], seed);
    case 'volume':
      return r.volume ? `Volume at ${r.volume}.` : 'Done.';
    case 'battery':
      return `${r.battery}${r.charging ? ', charging' : ''}${r.full_in ? `, full in ${r.full_in}` : ''}.`;
    case 'clock':
      return ({ cancel_timer: 'Timer stopped.', snooze: 'Snoozed.', dismiss_alarm: 'Alarm off.' } as Record<string, string>)[String(call.args.action)] ?? null;
    case 'music':
      return ({ pause: 'Paused.', play: 'Playing.', next: 'Next one.', previous: 'Going back one.' } as Record<string, string>)[String(call.args.action)] ?? null;
    case 'do_not_disturb':
      return r.do_not_disturb === 'on' ? `Do Not Disturb is on${r.until ? ` until ${r.until}` : ''}.` : 'Do Not Disturb is off.';
    case 'calculate':
      return r.result !== undefined ? pick([`${r.result}.`, `It's ${r.result}.`], seed) : null;
    case 'convert': {
      const [from, to] = Object.entries(result)[0] ?? [];
      return from ? `${from} is ${to}.` : null;
    }
    default:
      return null;
  }
}
