// Which tools Lain sees for a message (docs/PLAN-assistant.md, "what's left" step 2). A 2B model
// picks reliably from a handful of tools, not twenty, so each message carries only the tools its
// words point to (at most MAX), chosen here by keyword, with no extra model call. A message that
// matches nothing gets no tools and she just talks. Pure: tested in Node.

/** At most this many tools per message. */
export const MAX_TOOLS = 6;

/** Words that point to each tool. Several tools can match ("cancel my timer": set_timer and clock). */
export const TRIGGERS: Record<string, RegExp> = {
  set_timer: /\btimers?\b|\bcount ?down\b/,
  set_alarm: /\balarm\b|\bwake me\b|\bwake up at\b|\bget me up\b/,
  remind_me: /\bremind me\b|\bset (a |an )?reminder\b|\bdon'?t let me forget\b|\bevery (day|morning|evening|night|week|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/,
  my_reminders: /\b(my|what|which|any|upcoming) reminders?\b|\breminders? (do|have) i\b|\bwhat am i (being )?reminded\b/,
  cancel_reminder: /\b(cancel|delete|remove|stop|clear|turn off) (the |my |that |all )?.{0,30}reminders?\b/,
  add_event: /\b(add|put|schedule|create|book|plan)\b.{0,40}\b(calendar|event|meeting|appointment|lunch|dinner)\b|\b(calendar|appointment|meeting)\b/,
  my_day: /\bmy day\b|\bwhat'?s on\b|\bmy (schedule|agenda|calendar|plans?)\b|\bam i (free|busy)\b|\bwhat do i have\b|\b(today|tomorrow)'?s? (plan|schedule|agenda)\b|\banything (on|planned)\b/,
  catch_up: /\bwhat did i miss\b|\bcatch me up\b|\bnew posts?\b|\b(what'?s|anything) new\b.{0,20}\b(wired|feed)\b/,
  post: /\bpost\b|\bpublish\b|\btransmit\b|\bshare .{0,30}\b(wired|feed)\b/,
  message: /\bmessage\b|\bdm\b|@\w+|\bsend .{0,30}\bto @?\w+/,
  remember: /\bremember\b|\bdon'?t forget that\b|\bnote that\b|\bkeep in mind\b/,
  forget: /\bforget\b|\bdelete (that|the) memory\b|\bstop remembering\b/,
  call: /\bcall\b|\bphone (him|her|them|my|mum|mom|dad)\b|\bring (him|her|them|my|mum|mom|dad)\b|\bdial\b/,
  text: /\btext\b|\bsms\b|\bsend (a |an )?(text|sms|message)\b/,
  flashlight: /\bflash ?light\b|\btorch\b|\blight (on|off)\b|\b(turn|switch) (on|off) the light\b/,
  volume: /\bvolume\b|\blouder\b|\bquieter\b|\bsofter\b|\b(turn|crank) (it|the sound|the music) (up|down)\b|\bmute\b|\bunmute\b|\bringer\b|\bsilent mode\b/,
  do_not_disturb: /\bdo not disturb\b|\bdon'?t disturb\b|\bdnd\b|\bfocus mode\b|\bquiet mode\b|\bsilence (my|the) (phone|notifications)\b/,
  open_app: /\bopen\b|\blaunch\b|\bstart (the )?\w+ app\b|\bgo to (the )?\w+ app\b/,
  navigate: /\bnavigate\b|\bdirections?\b|\btake me (to|home)\b|\bhow do i get (to|home)\b|\broute to\b|\b(drive|walk|cycle|bike) (to|home)\b|\bway (to|home)\b/,
  music: /\bplay\b|\bpause\b|\bresume\b|\bskip\b|\b(next|previous|last) (song|track)\b|\bmusic\b|\bsong\b|\bspotify\b/,
  clock: /\b(cancel|stop|dismiss|delete|turn off) (the |my |that )?(timer|alarm)s?\b|\bsnooze\b|\b(show|list|what are|see) (me )?(my )?(alarms|timers)\b/,
  weather: /\bweather\b|\bforecast\b|\brain(s|ing|y)?\b|\bumbrella\b|\bsnow(s|ing)?\b|\bsunny\b|\bwindy\b|\btemperature (outside|today|tomorrow)\b|\bhow (hot|cold|warm) is it\b|\bwhat should i wear\b/,
  wikipedia: /\bwho (is|was|were)\b|\bwhat (is|was|were|are) (a |an |the )?(?!\d|on\b|my\b|the time\b|your\b|it\b|that\b|this\b|\d)\w|\btell me about (?!(you|yourself|the wired|me)\b)|\bwikipedia\b|\bwhen (was|did)\b|\bwhere is\b|\bhistory of\b|\bmeaning of\b|\blook up\b|\bexplain\b|\btell me (who|what) \w|\blook (him|her|it|them) up\b|\bsearch (for )?\w.{0,40}\bon wikipedia\b/,
  notifications: /\bnotifications?\b|\bany (new )?messages\b|\bwho (texted|messaged|wrote|called)\b|\bread (me )?my messages\b|\bunread\b|\bwhat did i get\b/,
  reply: /\breply\b|\brespond\b|\bwrite back\b|\banswer (him|her|them|sam|\w+'s)\b/,
  list_add: /\badd .{1,60}\bto (my |the )?[\w-]+ list\b|\bput .{1,60}\bon (my |the )?[\w-]+ list\b|\b(need|out of) (some )?.{1,30}\b(from the shop|from the store)\b/,
  list_show: /\bwhat'?s on (my |the )?[\w-]+ list\b|\b(read|show|check) (me )?(my |the )?[\w-]+ list\b|\bmy (shopping|grocery|to-?do|todo|packing) list\b|\bmy lists\b/,
  list_remove: /\b(remove|take|cross|delete|tick) .{1,60}\b(off|from) (my |the )?[\w-]+ list\b|\b(clear|empty) (my |the )?[\w-]+ list\b|\bi (bought|got) .{1,40}\b(off the list|from the list)\b/,
  battery: /\bbattery\b|\bhow much charge\b|\bcharge (left|level)\b/,
  now_playing: /\bwhat('?s| is) (this )?(song|track|playing)\b|\bwhat song\b|\bwho (sings|is singing) (this|that)\b|\bnow playing\b|\bname of this song\b/,
  contact_info: /\b(phone )?number\b|\bcontact (info|details)\b/,
  send_via: /\b(on|via|with|through|in|using) (whatsapp|signal|telegram|messenger|instagram|discord|element)\b|\bwhatsapp\b/,
  settings_panel: /\bwi-?fi\b|\bbluetooth\b|\b(airplane|flight) mode\b|\bhotspot\b|\bmobile data\b|\bnfc\b|\blocation (settings|services|on|off)\b|\bgps\b|\bbattery saver\b|\bbrightness\b|\bdark mode\b/,
  routine: /\bgood ?night\b|\bgoing to (bed|sleep)\b|\bbed ?time\b|\btime for bed\b|\bgood morning\b|\bi'?m (up|awake)\b/,
  web_search: /\bsearch (the web|online|the internet|duck ?duck ?go|google)\b|\bsearch for\b|\bgoogle\b|\bweb search\b|\b(on|from) the (web|internet)\b|\bduck ?duck ?go\b|\b(find|look .{0,20}up) .{1,40} online\b|\bonline\b.{0,12}\b(find|search)\b|\b(what|which)('?s| is| are) the (capital|currency|population|official languages?|languages?|president|prime minister|area|height|founder|ceo|anthem|leader|motto) of\b/,
  news: /\bnews\b|\bheadlines?\b|\bcurrent events\b|\bbreaking\b|\bwhat'?s (happening|going on) (in|around) the world\b|\bwhat'?s happening (today|now)\b/,
  world_time: /\btime (is it )?in [a-z]|\bwhat time is it (in|at) [a-z]|\btime zone\b|\btime difference\b|\bwhat time is it there\b/,
  sun: /\bsun ?(rise|set)\b|\bwhen does the sun\b|\bdawn\b|\bdusk\b|\bgolden hour\b|\bwhen does it get (dark|light)\b/,
  define: /\bdefine\b|\bdefinition\b|\bwhat does [\w'-]+ mean\b|\bmeaning of the word\b|\bsynonyms? (for|of)\b|\bwhat'?s the word for\b/,
  calculate: /\d\s*[-+*/x×÷^%]\s*\d|^(?=.*\d).*\b(plus|minus|times|divided by|multiplied|percent|squared|cubed)\b|\b(square root|calculate|compute)\b|\bhow much is \d|\bwhat'?s \d|\bwhat is \d/,
  convert: /\bconvert\b|\bhow many \w+ (are )?in\b|\b(in|to|into) (km|kilometers?|kilometres?|miles?|kg|kilos?|pounds?|lbs?|celsius|fahrenheit|kelvin|feet|foot|meters?|metres?|cm|inches|liters?|litres?|gallons?|cups?|ounces?|oz|grams?|mph|km\/h|minutes|hours|seconds|gb|mb)\b/,
};

/** Plugin tools (desktop): picked when the message shares words with their name and description. */
const pluginWords = new Map<string, Set<string>>();
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'your', 'tool', 'tools', 'use', 'get', 'set', 'list', 'given', 'entity', 'value', 'plugin']);
const wordsOf = (s: string) => new Set(s.toLowerCase().replace(/[_-]/g, ' ').split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)).map((w) => w.replace(/s$/, '')));

export function setPluginTools(tools: Array<{ name: string; tool: string; plugin: string; description: string }>) {
  pluginWords.clear();
  for (const t of tools) pluginWords.set(t.name, wordsOf(`${t.tool} ${t.plugin} ${t.description}`));
}

/**
 * The tools for `message`, best first: the ones whose trigger matches, in the order of TRIGGERS,
 * then plugin tools by shared words. `available` drops tools this build can't run (on desktop,
 * the phone's timers and calls).
 */
export function pickTools(message: string, max = MAX_TOOLS, available: (name: string) => boolean = () => true): string[] {
  const text = message.toLowerCase();
  const picked: string[] = [];
  // "what about Alan Turing?": a follow-up naming someone (capitalized) is a lookup.
  const followUp = /\b[Ww]hat about [A-Z][\w'.-]+/.test(message);
  for (const [tool, trigger] of Object.entries(TRIGGERS)) {
    if (picked.length >= max) break;
    if ((trigger.test(text) || (tool === 'wikipedia' && followUp)) && available(tool)) picked.push(tool);
  }
  if (pluginWords.size && picked.length < max) {
    const said = wordsOf(message);
    const scored = [...pluginWords].map(([name, w]) => ({ name, score: [...said].filter((x) => w.has(x)).length })).filter((x) => x.score >= 1).sort((a, b) => b.score - a.score);
    for (const x of scored) { if (picked.length >= max) break; if (available(x.name)) picked.push(x.name); }
  }
  return picked;
}
