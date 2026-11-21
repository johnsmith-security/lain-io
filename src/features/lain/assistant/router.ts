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
  remind_me: /\bremind|\breminder|\bdon'?t let me forget\b/,
  add_event: /\b(add|put|schedule|create|book|plan)\b.{0,40}\b(calendar|event|meeting|appointment|lunch|dinner)\b|\b(calendar|appointment|meeting)\b/,
  my_day: /\bmy day\b|\bwhat'?s on\b|\bmy (schedule|agenda|calendar|plans?)\b|\bam i (free|busy)\b|\bwhat do i have\b|\b(today|tomorrow)'?s? (plan|schedule|agenda)\b|\banything (on|planned)\b/,
  catch_up: /\bwhat did i miss\b|\bcatch me up\b|\bnew posts?\b|\b(what'?s|anything) new\b.{0,20}\b(wired|feed)\b/,
  post: /\bpost\b|\bpublish\b|\btransmit\b|\bshare .{0,30}\b(wired|feed)\b/,
  message: /\bmessage\b|\bdm\b|@\w+|\bsend .{0,30}\bto @?\w+/,
  remember: /\bremember\b|\bdon'?t forget that\b|\bnote that\b|\bkeep in mind\b/,
  forget: /\bforget\b|\bdelete (that|the) memory\b|\bstop remembering\b/,
  call: /\bcall\b|\bphone (him|her|them|my|mum|mom|dad)\b|\bring (him|her|them|my|mum|mom|dad)\b|\bdial\b/,
  text: /\btext\b|\bsms\b|\bwhatsapp\b|\bsend (a |an )?(text|sms|message)\b/,
  flashlight: /\bflash ?light\b|\btorch\b|\blight (on|off)\b|\b(turn|switch) (on|off) the light\b/,
  volume: /\bvolume\b|\blouder\b|\bquieter\b|\bsofter\b|\b(turn|crank) (it|the sound|the music) (up|down)\b|\bmute\b|\bunmute\b|\bringer\b|\bsilent mode\b/,
  do_not_disturb: /\bdo not disturb\b|\bdon'?t disturb\b|\bdnd\b|\bfocus mode\b|\bquiet mode\b|\bsilence (my|the) (phone|notifications)\b/,
  open_app: /\bopen\b|\blaunch\b|\bstart (the )?\w+ app\b|\bgo to (the )?\w+ app\b/,
  navigate: /\bnavigate\b|\bdirections?\b|\btake me (to|home)\b|\bhow do i get (to|home)\b|\broute to\b|\b(drive|walk|cycle|bike) (to|home)\b|\bway (to|home)\b/,
  music: /\bplay\b|\bpause\b|\bresume\b|\bskip\b|\b(next|previous|last) (song|track)\b|\bmusic\b|\bsong\b|\bspotify\b/,
  clock: /\b(cancel|stop|dismiss|delete|turn off) (the |my |that )?(timer|alarm)s?\b|\bsnooze\b|\b(show|list|what are|see) (me )?(my )?(alarms|timers)\b/,
  weather: /\bweather\b|\bforecast\b|\brain(s|ing|y)?\b|\bumbrella\b|\bsnow(s|ing)?\b|\bsunny\b|\bwindy\b|\btemperature (outside|today|tomorrow)\b|\bhow (hot|cold|warm) is it\b|\bwhat should i wear\b/,
  wikipedia: /\bwho (is|was|were)\b|\bwhat (is|was|were|are) (a |an |the )?(?!\d|on\b|my\b|the time\b|your\b|it\b|that\b|this\b|\d)\w|\btell me about (?!(you|yourself|the wired|me)\b)|\bwikipedia\b|\bwhen (was|did)\b|\bwhere is\b|\bhistory of\b|\bmeaning of\b|\blook up\b|\bexplain\b/,
  notifications: /\bnotifications?\b|\bany (new )?messages\b|\bwho (texted|messaged|wrote|called)\b|\bread (me )?my messages\b|\bunread\b|\bwhat did i get\b/,
  reply: /\breply\b|\brespond\b|\bwrite back\b|\banswer (him|her|them|sam|\w+'s)\b/,
  calculate: /\d\s*[-+*/x×÷^%]\s*\d|\b(plus|minus|times|divided by|multiplied|percent|squared|cubed|square root|calculate|compute)\b|\bhow much is \d|\bwhat'?s \d|\bwhat is \d/,
  convert: /\bconvert\b|\bhow many \w+ (are )?in\b|\b(in|to|into) (km|kilometers?|kilometres?|miles?|kg|kilos?|pounds?|lbs?|celsius|fahrenheit|kelvin|feet|foot|meters?|metres?|cm|inches|liters?|litres?|gallons?|cups?|ounces?|oz|grams?|mph|km\/h|minutes|hours|seconds|gb|mb)\b/,
};

/** The tools for `message`, best first: the ones whose trigger matches, in the order of TRIGGERS. */
export function pickTools(message: string, max = MAX_TOOLS): string[] {
  const text = message.toLowerCase();
  const picked: string[] = [];
  for (const [tool, trigger] of Object.entries(TRIGGERS)) {
    if (trigger.test(text)) picked.push(tool);
    if (picked.length >= max) break;
  }
  return picked;
}
