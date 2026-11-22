// When the model won't call a tool for a plain question, the app does (docs/PLAN-assistant.md).
// Only read-only tools whose arguments can be read straight off the words: asking for your agenda,
// the weather, your notifications, a Wikipedia topic or a sum. Nothing that acts (timers, posts,
// calls) is ever started this way: those still need the model to call them. Pure: tested in Node.
import type { ToolCall } from './protocol';

const has = (re: RegExp, s: string) => re.test(s);

/** The tool call a question plainly asks for, if it's one of the read-only ones on offer. */
export function directCall(said: string, offered: string[]): ToolCall | null {
  const s = said.trim().replace(/[?.!]+$/, '');
  const lower = s.toLowerCase();
  const on = (tool: string) => offered.includes(tool);

  if (on('my_reminders') && has(/\b(my|what|which|any|upcoming) reminders?\b|\breminders? (do|have) i\b/, lower) && !has(/\b(cancel|delete|remove)\b/, lower)) {
    return { tool: 'my_reminders', args: {} };
  }
  if (on('list_show') && !on('list_add') && !on('list_remove')) {
    const list = /\b(?:my|the) ([\w-]+) list\b/.exec(lower)?.[1];
    return { tool: 'list_show', args: list ? { list } : {} };
  }
  if (on('battery')) return { tool: 'battery', args: {} };
  if (on('now_playing')) return { tool: 'now_playing', args: {} };
  if (on('world_time')) {
    const place = /\b(?:in|at)\s+([a-z][\w .'-]*?)(?:\s+(?:now|right now|today))?$/i.exec(s)?.[1];
    if (place) return { tool: 'world_time', args: { place } };
  }
  if (on('sun')) {
    const place = /\b(?:in|at)\s+([a-z][\w .'-]*?)(?:\s+(?:today|tomorrow))?$/i.exec(s)?.[1];
    return { tool: 'sun', args: { day: /\btomorrow\b/.test(lower) ? 'tomorrow' : 'today', ...(place ? { place } : {}) } };
  }
  if (on('define')) {
    const word = /\bdefine (?:the word )?["“]?([\w'-]+)|\bwhat does ["“]?([\w'-]+)["”]? mean\b|\bdefinition of (?:the word )?["“]?([\w'-]+)|\bmeaning of the word ["“]?([\w'-]+)/i.exec(s);
    const found = word?.slice(1).find(Boolean);
    if (found) return { tool: 'define', args: { word: found } };
  }
  if (on('my_day') && has(/\b(agenda|schedule|calendar|plans?|my day|what'?s on|what do i have|am i (free|busy)|anything (on|planned))\b/, lower)) {
    return { tool: 'my_day', args: { day: /\btomorrow\b/.test(lower) ? 'tomorrow' : 'today' } };
  }
  if (on('weather') && has(/\b(weather|forecast|rain|snow|umbrella|sunny|windy|how (hot|cold|warm))\b/, lower)) {
    const place = /\b(?:in|at|for)\s+([a-z][\w .'-]*?)(?:\s+(?:today|tomorrow|tonight|now|this \w+))?$/i.exec(s)?.[1];
    const args: Record<string, unknown> = { day: /\btomorrow\b/.test(lower) ? 'tomorrow' : 'now' };
    if (place && !/^(the|my|here|this)\b/i.test(place)) args.place = place;
    return { tool: 'weather', args };
  }
  if (on('notifications') && has(/\b(notifications?|any (new )?messages|who (texted|messaged|wrote|called)|unread|read (me )?my messages)\b/, lower)) {
    return { tool: 'notifications', args: {} };
  }
  if (on('calculate') && /\d/.test(s) && has(/\d\s*[-+*/x×÷^%]\s*\d|\d\s*%|\b(plus|minus|times|divided by|percent|squared|square root)\b/, lower)) {
    return { tool: 'calculate', args: { expression: s.replace(/^(what'?s|what is|how much is|calculate)\s+/i, '') } };
  }
  if (on('wikipedia')) {
    const topic = /^(?:who|what) (?:is|was|were|are) (?:a |an |the )?(.+)$|^tell me about (?:the )?(.+)$|^(?:look up|explain) (?:the )?(.+)$|^(?:what'?s the )?(?:history|meaning) of (?:the )?(.+)$/i.exec(s);
    const found = topic?.slice(1).find(Boolean);
    if (found && !/^(you|yourself|me|the wired|that|this|it)$/i.test(found)) return { tool: 'wikipedia', args: { topic: found } };
  }
  return null;
}
