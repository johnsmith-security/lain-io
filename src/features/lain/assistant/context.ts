// What the model is given besides your message (docs/PLAN-assistant.md §3): her persona, the
// tools, what she knows about you ("What Lain knows", when memory is on), and the last few
// exchanges, so a fresh conversation (after a restart or a memory change) picks up where you were.
// All of it is built and used on the device.
import type { LainDb } from '../../../db/native';
import { catchUpSince, newSignals } from '../digest';
import { TOOLS_PROMPT, briefWeather, dayPlan, type ToolEnv } from './tools';

const MAX_FACTS = 25;
const RECENT_MESSAGES = 6;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function composeSystemPrompt(
  base: string,
  { facts, recent, username }: { facts: string[]; recent: Array<{ role: 'you' | 'lain'; text: string }>; username?: string },
): string {
  const parts = [base, TOOLS_PROMPT];
  if (username) parts.push(`The user is @${username} in Lain IO.`);
  if (facts.length) {
    parts.push([
      'What you know about the user (they told you, or saved it in "What Lain knows"). Use it naturally when it helps; never recite the list:',
      ...facts.slice(0, MAX_FACTS).map((f) => `- ${clip(f, 200)}`),
    ].join('\n'));
  }
  const tail = recent.slice(-RECENT_MESSAGES);
  if (tail.length) {
    parts.push([
      'Your conversation so far, most recent last (continue from it):',
      ...tail.map((m) => `${m.role === 'you' ? 'User' : 'You'}: ${clip(m.text.replace(/\s+/g, ' '), 200)}`),
    ].join('\n'));
  }
  return parts.join('\n\n');
}

/** Facts for the prompt, highest confidence first; none when memory is off. In memory already, so instant. */
export function memoryFacts(db: LainDb, enabled: boolean): string[] {
  if (!enabled || !db.session) return [];
  return db.lain.listMemory().sort((a, b) => b.confidence - a.confidence || b.updatedAt - a.updatedAt).slice(0, MAX_FACTS).map((f) => f.text);
}

const BRIEF = /\b(morning brief|brief me|my brief|daily brief|good morning)\b/i;
export const wantsBrief = (text: string) => BRIEF.test(text);

/** The morning brief: today's calendar and reminders, then the Wired since you last looked. */
export async function buildBrief(env: ToolEnv): Promise<string> {
  const [plan, weather] = await Promise.all([dayPlan(env, 0), briefWeather()]);
  const since = catchUpSince(env.db);
  const wired = await newSignals(env.db, since);
  const calendar = plan.calendar === 'off' ? '(calendar permission is off)' : plan.calendar === 'unavailable' ? '(no calendar)' : plan.events.length ? plan.events.map((e) => `- ${e}`).join('\n') : 'nothing';
  return [
    `[Morning brief · ${plan.day}]`,
    ...(weather ? [`Weather here: ${weather}`] : []),
    `Calendar today:\n${calendar}`,
    `Reminders today:\n${plan.reminders.length ? plan.reminders.map((r) => `- ${r}`).join('\n') : 'none'}`,
    `The Wired, ${wired.count} new signal${wired.count === 1 ? '' : 's'}:\n${wired.lines || 'quiet'}`,
    '',
    'Give me my morning brief in your own voice: the weather in a few words (if given), today\'s plans in time order, then the Wired in a sentence or two. '
      + 'Only use what is above; don\'t invent anything, and don\'t use a tool. Under 120 words.',
  ].join('\n');
}
