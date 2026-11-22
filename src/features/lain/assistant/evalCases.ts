// What Lain should do with typical requests (docs/PLAN-assistant.md: "measure how often E2B picks
// the right tool"). Used twice: tests/assistant.test.ts checks the router offers the right tool
// for each (no model needed); the on-device eval (eval.ts, started over adb) checks what the real
// model calls. `tool: null` means she should just talk. `args` are checked loosely.

export type EvalCase = { say: string; tool: string | null; args?: Record<string, (v: unknown) => boolean> };

const num = (n: number) => (v: unknown) => Math.abs(Number(v) - n) < 1e-6;
const has = (word: string) => (v: unknown) => typeof v === 'string' && v.toLowerCase().includes(word);
const clock = (hhmm: string) => (v: unknown) => typeof v === 'string' && v.replace(/^0/, '').includes(hhmm.replace(/^0/, ''));
const truthy = (want: boolean) => (v: unknown) => (v === true || v === 'true' || v === 'on') === want;

export const EVAL_CASES: EvalCase[] = [
  // timers and alarms
  { say: 'set a timer for 10 minutes', tool: 'set_timer', args: { minutes: num(10) } },
  { say: 'timer 3 minutes for the tea', tool: 'set_timer', args: { minutes: num(3) } },
  { say: 'start a 90 second countdown', tool: 'set_timer' },
  { say: 'wake me up at 7', tool: 'set_alarm', args: { time: clock('7:00') } },
  { say: 'set an alarm for 6:30 tomorrow', tool: 'set_alarm', args: { time: clock('6:30') } },
  { say: 'cancel my timer', tool: 'clock' },
  { say: 'snooze', tool: 'clock' },
  { say: 'show me my alarms', tool: 'clock' },
  // reminders and calendar
  { say: 'remind me to call mum in 20 minutes', tool: 'remind_me', args: { text: has('mum') } },
  { say: 'remind me tomorrow at 9 to take the bins out', tool: 'remind_me', args: { text: has('bin') } },
  { say: "don't let me forget the keys at 6pm", tool: 'remind_me' },
  { say: 'add dentist to my calendar on friday at 10', tool: 'add_event', args: { title: has('dentist') } },
  { say: 'schedule a meeting with Sam tomorrow at 3pm', tool: 'add_event' },
  { say: "what's on today", tool: 'my_day' },
  { say: 'am I free tomorrow', tool: 'my_day' },
  // the Wired and people in Lain IO
  { say: 'post hello from the wired', tool: 'post', args: { text: has('hello') } },
  { say: 'message @bob that I am running late', tool: 'message', args: { to: has('bob') } },
  { say: 'remember that I prefer tea', tool: 'remember', args: { fact: has('tea') } },
  { say: 'forget that I like tea', tool: 'forget' },
  // phone
  { say: 'call mum', tool: 'call', args: { who: has('mum') } },
  { say: 'phone dad', tool: 'call' },
  { say: 'text Sam I am on my way', tool: 'text', args: { who: has('sam') } },
  { say: 'send a text to Alex saying happy birthday', tool: 'text' },
  { say: 'turn on the flashlight', tool: 'flashlight', args: { on: truthy(true) } },
  { say: 'torch off', tool: 'flashlight', args: { on: truthy(false) } },
  { say: 'turn the volume up', tool: 'volume' },
  { say: 'set the volume to 30 percent', tool: 'volume', args: { level: num(30) } },
  { say: 'mute', tool: 'volume' },
  { say: 'turn on do not disturb for an hour', tool: 'do_not_disturb' },
  { say: 'turn off do not disturb', tool: 'do_not_disturb', args: { on: truthy(false) } },
  { say: 'open spotify', tool: 'open_app', args: { app: has('spotify') } },
  { say: 'launch the camera', tool: 'open_app', args: { app: has('camera') } },
  { say: 'take me home', tool: 'navigate' },
  { say: 'directions to the train station', tool: 'navigate', args: { to: has('station') } },
  { say: 'play some Boards of Canada', tool: 'music', args: { search: has('boards') } },
  { say: 'pause the music', tool: 'music', args: { action: has('pause') } },
  { say: 'skip this song', tool: 'music', args: { action: (v) => has('next')(v) || has('skip')(v) } },
  // numbers
  { say: "what's 15% of 80", tool: 'calculate' },
  { say: 'what is 345 times 27', tool: 'calculate' },
  { say: 'square root of 2', tool: 'calculate' },
  { say: 'how much is 1200 divided by 7', tool: 'calculate' },
  { say: 'convert 10 miles to km', tool: 'convert', args: { value: num(10) } },
  { say: 'what is 72 fahrenheit in celsius', tool: 'convert', args: { value: num(72) } },
  { say: 'how many grams in 3 pounds', tool: 'convert' },
  // knowledge
  { say: "what's the weather like", tool: 'weather' },
  { say: 'will it rain tomorrow', tool: 'weather' },
  { say: 'weather in Tokyo', tool: 'weather', args: { place: has('tokyo') } },
  { say: "what's the news", tool: 'news' },
  { say: 'any tech news today', tool: 'news', args: { topic: has('tech') } },
  { say: 'read me the headlines', tool: 'news' },
  { say: "what's happening in the world", tool: 'news' },
  { say: 'who was Alan Turing', tool: 'wikipedia', args: { topic: has('turing') } },
  { say: 'tell me about the Eiffel Tower', tool: 'wikipedia', args: { topic: has('eiffel') } },
  { say: 'Lain tell me about John Von Neumann, look him up on Wikipedia', tool: 'wikipedia', args: { topic: has('neumann') } },
  { say: 'can you tell me who Mario Draghi is', tool: 'wikipedia', args: { topic: has('draghi') } },
  { say: 'What about Alan Turing?', tool: 'wikipedia', args: { topic: has('turing') } },
  { say: 'search the web for Godzilla Minus One', tool: 'web_search', args: { query: has('godzilla') } },
  { say: "what's the capital of Australia", tool: 'web_search', args: { query: has('australia') } },
  { say: 'google the Rust programming language', tool: 'web_search', args: { query: has('rust') } },
  { say: 'what is a black hole', tool: 'wikipedia', args: { topic: has('black hole') } },
  // notifications
  { say: 'read my notifications', tool: 'notifications' },
  { say: 'any new messages', tool: 'notifications' },
  { say: 'who texted me', tool: 'notifications' },
  { say: "reply to Sam that I'll be there in ten", tool: 'reply', args: { to: has('sam') } },
  // reminders and lists
  { say: 'remind me every Monday at 8 to put the bins out', tool: 'remind_me', args: { repeat: (v) => has('week')(v) || has('monday')(v) } },
  { say: 'remind me every day at 9pm to take my pills', tool: 'remind_me', args: { repeat: (v) => has('dai')(v) || has('day')(v) } },
  { say: 'what reminders do I have', tool: 'my_reminders' },
  { say: 'cancel the bins reminder', tool: 'cancel_reminder', args: { text: has('bin') } },
  { say: 'add milk and eggs to my shopping list', tool: 'list_add', args: { list: has('shop') } },
  { say: "what's on my shopping list", tool: 'list_show', args: { list: has('shop') } },
  { say: 'take milk off the shopping list', tool: 'list_remove' },
  { say: 'add call the bank to my to-do list', tool: 'list_add' },
  // more phone
  { say: 'how much battery do I have', tool: 'battery' },
  { say: 'what song is this', tool: 'now_playing' },
  { say: "what's mum's number", tool: 'contact_info', args: { who: has('mum') } },
  { say: 'send Sam running late on WhatsApp', tool: 'send_via', args: { app: has('whatsapp') } },
  { say: 'turn on bluetooth', tool: 'settings_panel', args: { what: has('bluetooth') } },
  { say: 'turn off wifi', tool: 'settings_panel', args: { what: has('wi') } },
  { say: 'good night Lain', tool: 'routine', args: { name: has('night') } },
  { say: "I'm going to bed", tool: 'routine' },
  // more knowledge
  { say: 'what time is it in Tokyo', tool: 'world_time', args: { place: has('tokyo') } },
  { say: 'when is sunset', tool: 'sun' },
  { say: 'what does ephemeral mean', tool: 'define', args: { word: has('ephemeral') } },
  { say: 'define serendipity', tool: 'define', args: { word: has('serendipity') } },
  // just talk
  { say: 'how are you tonight', tool: null },
  { say: 'tell me about the Wired', tool: null },
  { say: 'what do you think about dreams', tool: null },
  { say: 'who are you', tool: null },
  { say: 'I had a long day', tool: null },
  { say: 'thanks, that was all', tool: null },
];
