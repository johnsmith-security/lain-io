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

// ---- Wikipedia: the ways people actually ask (from the phone, 2026-11-22) ----
const wt = (said: string) => dc(said)?.tool === 'wikipedia' ? String(dc(said)!.args.topic) : null;
check('addressed by name', wt('Lain tell me about John Von Neumann') === 'John Von Neumann', String(wt('Lain tell me about John Von Neumann')));
check('misheard name + on Wikipedia', wt('Lane find John Von Neumann on Wikipedia') === 'John Von Neumann');
check('look him up', wt('Lain tell me about John Von Neumann look him up on Wikipedia') === 'John Von Neumann');
check('tell me who', wt('Lain can you tell me who Mario Draghi?') === 'Mario Draghi');
check('what about a name', wt('What about Alan Turing?') === 'Alan Turing');
check('what about a day is not a lookup', dc('what about tomorrow?') === null);
check('search wikipedia for', wt('search wikipedia for the Eiffel Tower') === 'Eiffel Tower');
check('vague topic asks instead', dc('Look up something on Wikipedia') === null);

// ---- web search ----
import { searchWords } from '../src/features/lain/assistant/knowledge';
check('search words: fact of', JSON.stringify(searchWords("what's the capital of Australia?")) === JSON.stringify({ words: 'capital of Australia', field: 'capital', subject: 'Australia' }), JSON.stringify(searchWords("what's the capital of Australia?")));
check('search words: asked of the web', searchWords('Lain search the web for Godzilla Minus One').words === 'Godzilla Minus One');
check('direct web search', dc('google the Rust programming language')?.args.query === 'Rust programming language' && dc("what's the capital of Australia")?.tool === 'web_search');
check('wikipedia asked by name wins', dc('search for Alan Kay on wikipedia')?.tool === 'wikipedia');
check('a film title is not a sum', !pickTools('search the web for Godzilla Minus One').includes('calculate') && pickTools('7 minus 2').includes('calculate'));
check('vague search asks instead', dc('search for something') === null);

// ---- her reply, cleaned for the chat and the voice ----
const cleanCases: Array<[string, string]> = [
  ['**Alan Turing** was an English mathematician [1].', 'Alan Turing was an English mathematician.'],
  ['RESULT wikipedia: {"title":"Alan Turing","summary":"x"} He was a mathematician.', 'He was a mathematician.'],
  ['wikipedia(topic="Alan Turing") He formalised algorithms.', 'He formalised algorithms.'],
  ['{"title": "Alan Turing", "summary": "..."}\nHe broke Enigma.<end_of_turn>', 'He broke Enigma.'],
  ['* He was born in 1912.\n* He died in 1954.', 'He was born in 1912.\nHe died in 1954.'],
  ['CALL {"tool": "wikipedia", "args": {"topic": "x"}}', ''],
  ['Plain words stay, even 3 * 4 = 12.', 'Plain words stay, even 3 * 4 = 12.'],
  ['[Answer the user from this now, in your own words.] It was built from 1887 to 1889.', 'It was built from 1887 to 1889.'],
];
for (const [raw, want] of cleanCases) check(`clean ${JSON.stringify(raw).slice(0, 40)}`, stripToolSyntax(raw) === want, JSON.stringify(stripToolSyntax(raw)));

// ---- repeating reminders ----
import { nextOccurrence, parseRepeat } from '../src/features/lain/assistant/when';
const mon8 = new Date(2026, 10, 23, 8, 0).getTime(); // Monday
check('weekly next is a Monday', new Date(nextOccurrence(mon8, 'weekly', mon8 + 1)).getDay() === 1 && nextOccurrence(mon8, 'weekly', mon8 + 1) > mon8);
check('weekdays skip the weekend', [1, 2, 3, 4, 5].includes(new Date(nextOccurrence(new Date(2026, 10, 27, 8).getTime(), 'weekdays', new Date(2026, 10, 27, 9).getTime())).getDay()));
check('daily keeps the clock time', new Date(nextOccurrence(mon8, 'daily', mon8 + 5 * 86_400_000)).getHours() === 8);
check('parse repeat', parseRepeat('every Monday') === 'weekly' && parseRepeat('every day') === 'daily' && parseRepeat('weekdays') === 'weekdays' && parseRepeat('once') === null);

// ---- news (RSS 2.0, Atom, RDF; no network) ----
import { decodeEntities, headlines, parseFeed, plainText, topicOf, type NewsFeed } from '../src/lib/news';
const rss = `<rss><channel><title>X</title><item>
  <title><![CDATA[Minister resigns over exam scandal]]></title>
  <description><![CDATA[<p>Measures caused chaos &amp; anger.</p>]]></description>
  <link>https://www.bbc.co.uk/news/a1?at_medium=RSS&amp;at_campaign=rss</link>
  <guid isPermaLink="false">a1#0</guid><pubDate>Sun, 22 Nov 2026 09:20:45 GMT</pubDate>
  <media:thumbnail width="240" height="135" url="https://ichef.example/1.jpg"/></item>
  <item><title>Older story</title><link>https://www.bbc.co.uk/news/a0</link><pubDate>Sat, 21 Nov 2026 09:00:00 GMT</pubDate>
  <description>&lt;p&gt;Escaped &lt;b&gt;HTML&lt;/b&gt; body&lt;/p&gt;</description></item></channel></rss>`;
const atom = `<feed><entry><author><name>T</name></author><title type="html"><![CDATA[Amazon vs NYC Council]]></title>
  <link rel="alternate" type="text/html" href="https://www.theverge.com/tech/1"/><id>https://www.theverge.com/?p=1</id>
  <published>2026-11-21T16:59:31-05:00</published><summary type="html"><![CDATA[<img src="https://cdn.example/p.png"> Amazon is fighting.]]></summary></entry></feed>`;
const rdf = `<rdf:RDF><item rdf:about="https://www.dw.com/en/x/a-1"><title>South China Sea talks stall</title>
  <link>https://www.dw.com/en/x/a-1</link><description>Disagreements slow a deal.</description><dc:date>2026-11-22T08:45:00Z</dc:date></item></rdf:RDF>`;
const hn = `<rss><item><title>Show HN: a thing</title><link>https://example.org/t</link><description><![CDATA[<p>Article URL: <a href="https://example.org/t">x</a></p>]]></description><pubDate>Sun, 22 Nov 2026 08:57:00 +0000</pubDate></item></rss>`;
const bbcFeed = { id: 'bbc-world', name: 'BBC News', topic: 'world' } as const;
const r1 = parseFeed(rss, bbcFeed);
check('rss: two items, newest first', r1.length === 2 && r1[0].title === 'Minister resigns over exam scandal', JSON.stringify(r1.map((h) => h.title)));
check('rss: link entities decoded', r1[0].url === 'https://www.bbc.co.uk/news/a1?at_medium=RSS&at_campaign=rss', r1[0].url);
check('rss: summary is plain text', r1[0].summary === 'Measures caused chaos & anger.', r1[0].summary);
check('rss: escaped html stripped', r1[1].summary === 'Escaped HTML body', r1[1].summary);
check('rss: thumbnail and date', r1[0].image === 'https://ichef.example/1.jpg' && r1[0].at === Date.UTC(2026, 10, 22, 9, 20, 45));
check('rss: guid is the id', r1[0].id === 'a1#0');
const a1 = parseFeed(atom, { id: 'verge', name: 'The Verge', topic: 'tech' })[0];
check('atom: link href, date, image from summary', a1?.url === 'https://www.theverge.com/tech/1' && a1.at === Date.parse('2026-11-21T16:59:31-05:00') && a1.image === 'https://cdn.example/p.png' && a1.summary === 'Amazon is fighting.', JSON.stringify(a1));
const d1 = parseFeed(rdf, { id: 'dw', name: 'DW', topic: 'world' })[0];
check('rdf: dc:date and link', d1?.url === 'https://www.dw.com/en/x/a-1' && d1.at === Date.UTC(2026, 10, 22, 8, 45));
check('hn: link-only summary dropped', parseFeed(hn, { id: 'hn', name: 'Hacker News', topic: 'tech' })[0]?.summary === '');
check('entities', decodeEntities('&#8217;&#x2014;&hellip;&bogus;') === '’—…&bogus;' && plainText('<![CDATA[a <b>b</b>]]>') === 'a b');
check('topics', topicOf('any tech news') === 'tech' && topicOf('space') === 'science' && topicOf('the election') === null);
const newsChecks = (async () => {
  const feeds: NewsFeed[] = [
    { id: 'bbc-world', name: 'BBC News', url: 'https://f/bbc', topic: 'world' },
    { id: 'verge', name: 'The Verge', url: 'https://f/verge', topic: 'tech' },
    { id: 'down', name: 'Down', url: 'https://f/down', topic: 'world' },
  ];
  const body: Record<string, string> = { 'https://f/bbc': rss, 'https://f/verge': atom };
  const fake = async (url: string) => (body[url] ? { ok: true, status: 200, text: async () => body[url] } : { ok: false, status: 503, text: async () => '' });
  const now = Date.UTC(2026, 10, 22, 12);
  const all = await headlines(feeds, { fetch: fake, now });
  check('headlines: round-robin across feeds', all.items.map((h) => h.source).join(',') === 'BBC News,The Verge,BBC News', all.items.map((h) => h.source).join(','));
  check('headlines: failed feed named', all.failed.join() === 'Down');
  const many: NewsFeed[] = (['world', 'world', 'world', 'world', 'world', 'world', 'world', 'tech', 'science', 'japan'] as const)
    .map((topic, i) => ({ id: `m${i}`, name: `M${i}`, url: `https://m/${i}`, topic }));
  const manyFake = async (url: string) => {
    const i = Number(url.split('/').pop());
    return { ok: true, status: 200, text: async () => `<rss><channel><item><title>Story ${i}</title><link>https://m/a${i}</link><pubDate>${new Date(now - (10 - i) * 60_000).toUTCString()}</pubDate></item></channel></rss>` };
  };
  const mixed = await headlines(many, { fetch: manyFake, now, limit: 6 });
  check('headlines: every topic reached in a short list', new Set(mixed.items.map((h) => h.topic)).size === 4, mixed.items.map((h) => h.source).join(','));
  check('headlines: freshest feed of a topic first', mixed.items[0]?.source === 'M6', mixed.items.map((h) => h.source).join(','));
  const tech = await headlines(feeds, { topic: 'tech', fetch: fake, now });
  check('headlines: topic narrows to its feeds', tech.items.length === 1 && tech.items[0].source === 'The Verge');
  const word = await headlines(feeds, { topic: 'exam', fetch: fake, now });
  check('headlines: a word filters', word.items.length === 1 && word.items[0].title.includes('exam'));
  const late = await headlines(feeds, { fetch: fake, now: now + 5 * 86_400_000 });
  check('headlines: old news dropped', late.items.length === 0);
})();
check('direct news', dc("what's the news")?.tool === 'news' && dc('any tech news today?')?.args.topic === 'tech' && dc('news about the climate summit')?.args.topic === 'climate summit');
check('direct news: no topic from filler', Object.keys(dc('read me the headlines')?.args ?? { x: 1 }).length === 0);
check('posting news is never automatic', dc('post the news that I got a job') === null);

// ---- the fast path (assistant/quick.ts) ----
import { bare, quickAnswer, quickCall } from '../src/features/lain/assistant/quick';
const qc = (said: string) => quickCall(said);
check('fast: timer', qc('set a timer for 10 minutes')?.args.minutes === 10 && qc('Lain, 5 minute timer please')?.args.minutes === 5 && qc('start a 90 second countdown')?.args.minutes === 1.5);
check('fast: alarm', qc('wake me up at 7')?.args.time === '07:00' && qc('set an alarm for 6:30 pm')?.args.time === '18:30' && qc('alarm at 19:00')?.args.time === '19:00' && qc('alarm at 25:00') === null);
check('fast: torch and volume', qc('torch on')?.args.on === true && qc('turn off the flashlight')?.args.on === false && qc('louder')?.args.change === 'up' && qc('set volume to 40%')?.args.level === 40);
check('fast: music, battery, clock', qc('pause')?.args.action === 'pause' && qc('next song')?.args.action === 'next' && qc('how much battery do i have')?.tool === 'battery' && qc('cancel my timer')?.args.action === 'cancel_timer');
check('fast: sums and units', qc("what's 15% of 80")?.tool === 'calculate' && qc('convert 10 miles to km')?.args.to === 'km' && qc('what is 72 fahrenheit in celsius')?.tool === 'convert');
check('fast: anything unclear goes to the model', ['set a timer for when the pasta is done', 'play some jazz', 'what time is it', 'turn the light on in the kitchen', 'what is love', 'post hello', 'message @bob hi'].every((s) => qc(s) === null));
check('fast: respects what this build can do', quickCall('torch on', () => false) === null);
check('fast: bare', bare('Hey Lain, torch on please!') === 'torch on');
check('fast answer: timer', quickAnswer({ tool: 'set_timer', args: { minutes: 5 } }, { started: true, length: '5 min', label: null }, 0) === "5 min. I'll tell you when it's over.");
check('fast answer: error goes to the model', quickAnswer({ tool: 'set_timer', args: {} }, { error: 'no clock app' }) === null);
check('fast answer: convert', quickAnswer({ tool: 'convert', args: {} }, { '10 miles': '16.09 km' }) === '10 miles is 16.09 km.');

// ---- times ----
const now = new Date(2026, 10, 21, 9, 30).getTime();
check('in 20 minutes', parseWhen({ in_minutes: 20 }, now) === now + 20 * 60_000);
check('7pm today', new Date(parseWhen({ time: '19:00' }, now)!).getHours() === 19);

void newsChecks.catch((e) => check('news checks ran', false, String(e))).then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
