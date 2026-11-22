// When the model won't call a tool for a plain question, the app does (docs/PLAN-assistant.md).
// Only read-only tools whose arguments can be read straight off the words: asking for your agenda,
// the weather, the news, your notifications, a Wikipedia topic or a sum. Nothing that acts (timers, posts,
// calls) is ever started this way: those still need the model to call them. Pure: tested in Node.
import { searchWords } from './knowledge';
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
  if (on('news') && !on('post') && has(/\b(news|headlines?|current events|what'?s (happening|going on))\b/, lower)) {
    // "tech news", "news about the election": the words around "news" are the topic.
    const filler = /^(the|a|any|some|latest|today'?s?|me|my|read|tell|give|what'?s|whats|s|is|are|there|breaking|top|big|news|headlines?)$/;
    const after = /\b(?:news|headlines) (?:about|on|from|in) (.+)$/.exec(lower)?.[1];
    const before = /((?:[\w'-]+ ){0,2})(?:news|headlines)\b/.exec(lower)?.[1].split(/\s+/).filter((w) => w && !filler.test(w)).join(' ');
    const topic = (after?.replace(/^(the|a) /, '') ?? before ?? '').trim();
    return { tool: 'news', args: topic ? { topic } : {} };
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
  if (on('web_search') && !/\bwikipedia\b/i.test(lower)) {
    // Asked of the web, or one fact about something ("the capital of Australia").
    const { words, field } = searchWords(s);
    const asked = /\b(search|google|web|online|internet|duck ?duck ?go)\b/.test(lower);
    if (words && !VAGUE.test(words) && (asked || field)) return { tool: 'web_search', args: { query: words } };
  }
  if (on('wikipedia')) {
    const topic = wikipediaTopic(s);
    if (topic) return { tool: 'wikipedia', args: { topic } };
  }
  return null;
}

const VAGUE = /^(something|anything|stuff|things?|someone|somebody|anyone|you|yourself|me|the wired|that|this|it|him|her|them|there)$/i;

/**
 * The topic of a plain "look it up" request, however it's said: "Lain, tell me about John von
 * Neumann, look him up on Wikipedia", "find X on Wikipedia", "can you tell me who X is",
 * "what about Alan Turing" (a name: capitalized), "search Wikipedia for X".
 */
export function wikipediaTopic(said: string): string | null {
  const q = said.trim().replace(/[?.!]+$/, '')
    .replace(/^(?:(?:hey|hi|ok|okay)\s+)?(?:lain|lane|elaine)\b[,!:]?\s*/i, '')
    .replace(/^(?:(?:can|could|would|will) you\s+|please\s+)+/i, '')
    .replace(/[,.;]?\s*(?:and\s+)?(?:look|search|check) (?:him|her|it|them|that|this) up\b.*$/i, '')
    .replace(/\s+(?:on|in|from|using|via) (?:the )?wikipedia\b.*$/i, '')
    .replace(/[,\s]+please$/i, '')
    .trim();
  const proper = /^[Ww]hat about ((?:[A-Z][\w'.-]*(?:\s+(?:von|van|de|da|del|di|der|la|le|of|the)\b)?\s*)+)$/.exec(q)?.[1];
  const m = proper ? [q, proper] : /^(?:who|what) (?:is|was|were|are) (?:a |an |the )?(.+)$|^tell me (?:about|who|what) (?:the )?(.+?)(?: (?:is|was|were|are))?$|^(?:search )?wikipedia (?:for |about )?(?:the )?(.+)$|^(?:look up|find|search for|search|explain) (?:the )?(.+)$|^(?:what'?s the )?(?:history|meaning) of (?:the )?(.+)$/i.exec(q);
  const found = m?.slice(1).find(Boolean)?.trim();
  return found && !VAGUE.test(found) ? found : null;
}
