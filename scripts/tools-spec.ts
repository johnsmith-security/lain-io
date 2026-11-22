// Writes docs/TOOLS-for-training.md: Lain's tools and the exact message format the app uses,
// built from the code (tools.ts, router.ts, agent.ts, context.ts, evalCases.ts), so training data
// for the next lain-000 matches what the app sends and parses.
//   npm run tools:spec
// tools.ts imports phone-only modules (react-native, the native lain-ai module); they're stubbed
// here, since only the tool table and prompts are read, and nothing runs.

import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';

const stub: any = new Proxy(function () {}, { get: (_t, key) => (key === '__esModule' ? false : key === 'default' ? stub : stub), apply: () => stub });
const STUBBED = /^(react-native|expo-modules-core|expo-[\w-]+|@react-native[\w/-]*|react-native-[\w-]+)$/;
const loader = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const realLoad = loader._load;
loader._load = function (request, parent, isMain) {
  if (STUBBED.test(request)) return stub;
  return realLoad.call(this, request, parent, isMain);
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { TOOLS, TOOLS_PROMPT, toolsLine } = require('../src/features/lain/assistant/tools');
const { TRIGGERS, MAX_TOOLS, pickTools } = require('../src/features/lain/assistant/router');
const { ANSWER_FROM_IT, NUDGE } = require('../src/features/lain/assistant/agent');
const { EVAL_CASES } = require('../src/features/lain/assistant/evalCases');
const { composeSystemPrompt } = require('../src/features/lain/assistant/context');
const { MODELS } = require('../modules/lain-ai/src/models');

type Tool = { name: string; usage: string; confirm?: unknown };
const tools: Tool[] = [...TOOLS.values()];
const now = new Date(2026, 10, 22, 9, 30);

const GROUPS: Array<[string, string[]]> = [
  ['Time: timers, alarms, reminders, calendar', ['set_timer', 'set_alarm', 'clock', 'remind_me', 'my_reminders', 'cancel_reminder', 'add_event', 'my_day', 'routine']],
  ['Lain IO: the Wired, messages, her memory, lists', ['catch_up', 'post', 'message', 'remember', 'forget', 'list_add', 'list_show', 'list_remove']],
  ['The phone', ['call', 'text', 'contact_info', 'send_via', 'notifications', 'reply', 'flashlight', 'volume', 'do_not_disturb', 'settings_panel', 'open_app', 'navigate', 'music', 'now_playing', 'battery']],
  ['Knowledge (online lookups)', ['weather', 'sun', 'world_time', 'wikipedia', 'web_search', 'define', 'news']],
  ['Maths', ['calculate', 'convert']],
];
const grouped = new Set(GROUPS.flatMap(([, names]) => names));
const others = tools.map((t) => t.name).filter((n) => !grouped.has(n));
if (others.length) GROUPS.push(['Other', others]);

const fence = (s: string) => ['```', s, '```'].join('\n');
const examplesFor = (name: string) => EVAL_CASES.filter((c: { tool: string | null }) => c.tool === name).map((c: { say: string }) => c.say);

const lines: string[] = [];
const out = (...s: string[]) => lines.push(...s);

out(
  '# Lain: tools and tool-calling format (for training lain-000)',
  '',
  `Generated from the Lain IO code by \`npm run tools:spec\` on ${new Date().toISOString().slice(0, 10)}. ${tools.length} tools. Regenerate after changing a tool; don't edit by hand.`,
  '',
  'Training examples should use exactly the formats below: the app builds these messages and parses her replies with them, so any other shape is lost.',
  '',
  '## 1. How a conversation looks',
  '',
  '### System prompt',
  'Built by `composeSystemPrompt` (context.ts): the model\'s base prompt, then the tool instructions, then (when present) the username, what she knows about the user (up to 25 facts) and the last 6 chat messages. With lain-000\'s base prompt and a sample user, it reads:',
  '',
  fence(composeSystemPrompt(MODELS['lain-000'].systemPrompt, {
    facts: ['likes rain', 'works night shifts'],
    recent: [{ role: 'you', text: 'hi Lain' }, { role: 'lain', text: 'Hi. The Wired is quiet tonight.' }],
    username: 'alice',
  })),
  '',
  'Without facts or history those sections are left out. The conversation then continues turn by turn; when it nears the 4096-token context, the app starts a new one with the same system prompt and the last few turns (with their [Context …] blocks removed).',
  '',
  '### Each user message',
  `The app puts a [Context …] block first: the time, and only the tools the router picked for this message (at most ${MAX_TOOLS}; see §3). Then the user's words. For "what's the weather tomorrow in Kyoto":`,
  '',
  fence(`${toolsLine(pickTools("what's the weather tomorrow in Kyoto"), now)}\nwhat's the weather tomorrow in Kyoto`),
  '',
  'When no tool fits, the block says so, and she just talks:',
  '',
  fence(`${toolsLine([], now)}\nI can't sleep`),
  '',
  'If she had asked a yes/no question (an action waiting for approval) and the user said something else, a note comes before their words: `(The user didn\'t answer your question, so post did not run.)`',
  '',
  '### Her reply when she uses a tool',
  'Her whole reply is one line, nothing before or after it:',
  '',
  fence('CALL {"tool": "weather", "args": {"place": "Kyoto", "day": "tomorrow"}}'),
  '',
  'The parser also accepts near-misses (`weather {"place": "Kyoto"}`, `weather(place="Kyoto")`, a CALL line missing its closing braces), but training data should always use the complete CALL line. Only tools listed in that message\'s [Context …] block can be called. She never writes a RESULT line herself.',
  '',
  '### The RESULT the app sends back',
  'The next user-side message is the tool\'s output as JSON (cut at 2400 characters), then a fixed instruction line (the weather values here are an example):',
  '',
  fence(`RESULT weather: {"place":"Kyoto, Japan","tomorrow":"light rain, 9° to 14°, 80% chance of rain","units":"°C, km/h"}\n${ANSWER_FROM_IT}`),
  '',
  'She answers from it in one to three short sentences, as herself (her replies are spoken): exact names, times and numbers, written as digits; no mention of the result, the tool or the search. If the RESULT holds a CALL-worthy follow-up she may call again (the app allows 4 tool rounds per message).',
  '',
  'Failures come back the same way, with an `error`:',
  '',
  fence(`RESULT wikipedia: {"error":"no internet connection"}\n${ANSWER_FROM_IT}`),
  '',
  'Lookups that find nothing return `found: false` (often with a `note` saying what to tell the user). She says plainly that she couldn\'t find it; she never makes up an answer.',
  '',
  '### When she claims an action without calling',
  'If tools were offered and she writes "I\'ve set a timer…" instead of a CALL line, the app sends:',
  '',
  fence(NUDGE),
  '',
  'and she must reply with the CALL line only (or, if no tool was wanted, her answer again). Good training data makes this unnecessary: when a listed tool fits, call it.',
  '',
  '### Tools that act as the user (ask first)',
  'For the tools marked **asks first** below, a CALL does not run straight away: the app shows and speaks a question built from the arguments (e.g. "Post this to the Wired? “…”"), and runs the tool only after a yes. She does not ask for confirmation herself; she just calls. After the user answers, she gets either the tool\'s RESULT (yes) or:',
  '',
  fence(`RESULT post: {"done":false,"reason":"the user said no; acknowledge in a few words"}\n${ANSWER_FROM_IT}`),
  '',
  'If an argument is missing (what text? to whom? what time?), she asks the user instead of calling with a guess.',
  '',
  '### Lock screen',
  'From the assistant panel over the lock screen, tools that read private data or act as the user return `{"error": "the phone is locked; ask the user to unlock it first"}`, and she asks the user to unlock it.',
  '',
  '## 2. The tools',
  '',
  'Format per tool: name, arguments and what it does (the exact line the model sees in [Context …]), whether it asks first, and the test requests the app uses for it.',
  '',
);

for (const [title, names] of GROUPS) {
  const list = names.map((n) => TOOLS.get(n) as Tool | undefined).filter((t): t is Tool => Boolean(t));
  if (!list.length) continue;
  out(`### ${title}`, '');
  for (const t of list) {
    out(`- **\`${t.name}\`** ${t.usage}${t.confirm ? '  \n  **Asks first.**' : ''}`);
    const ex = examplesFor(t.name);
    if (ex.length) out(`  Examples: ${ex.map((e: string) => `“${e}”`).join(' · ')}`);
  }
  out('');
}

out(
  '## 3. Which tools a message offers (the router)',
  '',
  `router.ts picks tools by keywords, with no model call; at most ${MAX_TOOLS} per message, in this order. A message that matches nothing gets no tools. Training data should mirror this: each example's [Context …] block lists the tools this router would pick for that message (run \`pickTools(text)\`), and sometimes the right tool is listed next to wrong ones, so she must choose.`,
  '',
  '| Tool | Offered when the message (lowercased) matches |',
  '|---|---|',
  ...Object.entries(TRIGGERS as Record<string, RegExp>).map(([name, re]) => `| \`${name}\` | \`${re.source.replace(/\|/g, '\\|')}\` |`),
  '',
  'Also: `wikipedia` is offered for "what about <Capitalized Name>" follow-ups.',
  '',
  '## 4. Test requests with no tool',
  '',
  'She should just talk to these, even if a tool is listed:',
  '',
  ...EVAL_CASES.filter((c: { tool: string | null }) => c.tool === null).map((c: { say: string }) => `- “${c.say}”`),
  '',
  '## 5. Rules for the data',
  '',
  '- One CALL line and nothing else when a listed tool fits; plain talk otherwise.',
  '- Arguments: use the names in each tool\'s line; times as "HH:MM" (24 h) or minutes; dates as "YYYY-MM-DD"; places and topics as the user said them.',
  '- After a RESULT: one to three short spoken sentences in Lain\'s voice; digits for numbers and years; no markdown, lists, emoji or links; never mention the tool or the result.',
  '- `found: false` or an `error`: say so plainly and briefly (offer another way if the RESULT note suggests one).',
  '- Never claim an action that has no RESULT saying it was done.',
  '- Persona and safety rules (no stated age, no romance, crisis handling) are unchanged; tools don\'t override them.',
  '',
);

const file = path.join(__dirname, '..', 'docs', 'TOOLS-for-training.md');
fs.writeFileSync(file, lines.join('\n'));
console.log(`wrote ${path.relative(process.cwd(), file)} (${tools.length} tools, ${lines.length} lines)`);
