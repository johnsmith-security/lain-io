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
  { say: 'who was Alan Turing', tool: 'wikipedia', args: { topic: has('turing') } },
  { say: 'tell me about the Eiffel Tower', tool: 'wikipedia', args: { topic: has('eiffel') } },
  { say: 'what is a black hole', tool: 'wikipedia', args: { topic: has('black hole') } },
  // notifications
  { say: 'read my notifications', tool: 'notifications' },
  { say: 'any new messages', tool: 'notifications' },
  { say: 'who texted me', tool: 'notifications' },
  { say: "reply to Sam that I'll be there in ten", tool: 'reply', args: { to: has('sam') } },
  // just talk
  { say: 'how are you tonight', tool: null },
  { say: 'tell me about the Wired', tool: null },
  { say: 'what do you think about dreams', tool: null },
  { say: 'who are you', tool: null },
  { say: 'I had a long day', tool: null },
  { say: 'good night Lain', tool: null },
];
