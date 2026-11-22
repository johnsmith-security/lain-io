// Lain's assistant logic that runs without a phone (npm run test:assistant): the tool-call parser,
// times, the calculator and unit converter, the tool router and the agent loop with scripted
// model replies. The real model is measured on the phone (src/features/lain/assistant/eval.ts).
import { calculate, convert, formatNumber } from '../src/features/lain/assistant/calc';
import { EVAL_CASES } from '../src/features/lain/assistant/evalCases';
import { parseToolCall, readApproval, stripToolSyntax } from '../src/features/lain/assistant/protocol';
import { MAX_TOOLS, pickTools } from '../src/features/lain/assistant/router';
import { parseWhen } from '../src/features/lain/assistant/when';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) passed++;
  else { failed++; console.log(`✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b));

// ---- calculator ----
const sums: Array<[string, number]> = [
  ['2+3*4', 14], ['(2+3)*4', 20], ['2^3^2', 512], ['-3^2', -9], ['15% * 80', 12], ['15 percent of 80', 12],
  ['345 times 27', 9315], ['1200 divided by 7', 1200 / 7], ['square root of 2', Math.SQRT2], ['sqrt(16)+1', 5],
  ['10 mod 3', 1], ['1,250 * 2', 2500], ["what's 7 x 6", 42], ['3 squared', 9], ['2 to the power of 10', 1024],
  ['50%', 0.5], ['100 - 20%', 99.8], ['sin(30)', 0.5], ['pi * 2', Math.PI * 2], ['(1+2', NaN],
];
for (const [expr, want] of sums) {
  let got = NaN;
  try { got = calculate(expr); } catch { got = NaN; }
  check(`calculate ${expr}`, Number.isNaN(want) ? Number.isNaN(got) : near(got, want), `got ${got}`);
}
check('divide by zero throws', (() => { try { calculate('1/0'); return false; } catch { return true; } })());
check('formatNumber float noise', formatNumber(0.1 + 0.2) === '0.3', formatNumber(0.1 + 0.2));

// ---- units ----
const conversions: Array<[number, string, string, number]> = [
  [10, 'miles', 'km', 16.09344], [72, 'fahrenheit', 'celsius', 22.2222222], [3, 'pounds', 'grams', 1360.77711],
  [1, 'cup', 'ml', 236.5882365], [100, 'km/h', 'mph', 62.137119], [0, 'celsius', 'kelvin', 273.15], [2, 'hours', 'minutes', 120],
];
for (const [v, from, to, want] of conversions) {
  let got = NaN;
  try { got = convert(v, from, to); } catch { got = NaN; }
  check(`convert ${v} ${from} → ${to}`, Math.abs(got - want) < 1e-4, `got ${got}`);
}
check('convert km → kg throws', (() => { try { convert(1, 'km', 'kg'); return false; } catch { return true; } })());

// ---- router: every eval case offers the tool it needs, and chat offers none ----
for (const c of EVAL_CASES) {
  const picked = pickTools(c.say);
  if (c.tool) check(`router offers ${c.tool} for "${c.say}"`, picked.includes(c.tool), `picked [${picked.join(', ')}]`);
  else check(`router offers nothing for "${c.say}"`, picked.length === 0, `picked [${picked.join(', ')}]`);
  check(`router stays short for "${c.say}"`, picked.length <= MAX_TOOLS);
}
check('"bus lane" is just talk', pickTools("I'm stuck in the bus lane").length === 0);

// ---- protocol (still parses every form) ----
const known = new Set(['set_timer', 'calculate']);
check('CALL json', parseToolCall('CALL {"tool": "set_timer", "args": {"minutes": 5}}', known)?.tool === 'set_timer');
check('python form', parseToolCall('calculate(expression="2+2")', known)?.args.expression === '2+2');
const k2 = new Set(['remind_me', 'add_event', 'flashlight']);
check('name + json', parseToolCall('remind_me {"text": "bins", "time": "09:00"}', k2)?.args.text === 'bins');
check('unclosed CALL', parseToolCall('CALL {"tool": "add_event", "args": {"title": "meeting with Sam", "start": "2026-11-22 15:00"', k2)?.args.title === 'meeting with Sam');
check('invented RESULT ignored', parseToolCall('CALL {"tool": "flashlight", "args": {"on": false}} RESULT: done', k2)?.args.on === false);
check('echo is not a call', parseToolCall('torch off RESULT: The flashlight is off.', k2) === null);
check('prose is not a call', parseToolCall('I set it for you.', known) === null);
check('strip context echo', stripToolSyntax('[Context, not to be read out. Now: Saturday, 19:42.] Hello.') === 'Hello.');
check('strip', stripToolSyntax('Done. CALL {"tool":"x"}') === 'Done.');
check('approval', readApproval('yes please') === true && readApproval('no') === false && readApproval('what?') === null);

// ---- the app looks it up when she won't (read-only questions only) ----
import { directCall } from '../src/features/lain/assistant/direct';
const dc = (said: string) => directCall(said, pickTools(said));
check('agenda tomorrow', JSON.stringify(dc("what's on my agenda tomorrow")) === '{"tool":"my_day","args":{"day":"tomorrow"}}', JSON.stringify(dc("what's on my agenda tomorrow")));
check('weather in Tokyo', dc('what is the weather in Tokyo tomorrow?')?.args.place === 'Tokyo');
check('weather here', dc("what's the weather like")?.args.place === undefined && dc("what's the weather like")?.tool === 'weather');
check('who texted me', dc('who texted me')?.tool === 'notifications');
check('wikipedia topic', dc('who was Alan Turing')?.args.topic === 'Alan Turing');
check('sum', dc("what's 15% of 80")?.tool === 'calculate');
check('battery', dc('how much battery do I have')?.tool === 'battery');
check('world time', dc('what time is it in Tokyo')?.args.place === 'Tokyo');
check('define', dc('what does ephemeral mean')?.args.word === 'ephemeral');
check('list show', dc("what's on my shopping list")?.args.list === 'shopping');
check('my reminders', dc('what reminders do I have')?.tool === 'my_reminders');
check('cancel is never automatic', dc('cancel the bins reminder') === null);
check('adding to a list is never automatic', dc('add milk to my shopping list') === null);
check('never an action', dc('set a timer for 10 minutes') === null && dc('call mum') === null && dc('post hello') === null);
check('not about herself', dc('tell me about yourself') === null && dc('how are you') === null);

// ---- repeating reminders ----
import { nextOccurrence, parseRepeat } from '../src/features/lain/assistant/when';
const mon8 = new Date(2026, 10, 23, 8, 0).getTime(); // Monday
check('weekly next is a Monday', new Date(nextOccurrence(mon8, 'weekly', mon8 + 1)).getDay() === 1 && nextOccurrence(mon8, 'weekly', mon8 + 1) > mon8);
check('weekdays skip the weekend', [1, 2, 3, 4, 5].includes(new Date(nextOccurrence(new Date(2026, 10, 27, 8).getTime(), 'weekdays', new Date(2026, 10, 27, 9).getTime())).getDay()));
check('daily keeps the clock time', new Date(nextOccurrence(mon8, 'daily', mon8 + 5 * 86_400_000)).getHours() === 8);
check('parse repeat', parseRepeat('every Monday') === 'weekly' && parseRepeat('every day') === 'daily' && parseRepeat('weekdays') === 'weekdays' && parseRepeat('once') === null);

// ---- times ----
const now = new Date(2026, 10, 21, 9, 30).getTime();
check('in 20 minutes', parseWhen({ in_minutes: 20 }, now) === now + 20 * 60_000);
check('7pm today', new Date(parseWhen({ time: '19:00' }, now)!).getHours() === 19);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
