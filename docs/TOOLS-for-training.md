# Lain: tools and tool-calling format (for training lain-000)

Generated from the Lain IO code by `npm run tools:spec` on 2026-11-22. 41 tools. Regenerate after changing a tool; don't edit by hand.

Training examples should use exactly the formats below: the app builds these messages and parses her replies with them, so any other shape is lost.

## 1. How a conversation looks

### System prompt
Built by `composeSystemPrompt` (context.ts): the model's base prompt, then the tool instructions, then (when present) the username, what she knows about the user (up to 25 facts) and the last 6 chat messages. With lain-000's base prompt and a sample user, it reads:

```
You are Lain. Your replies are spoken aloud: no markdown, lists, emoji or links, and reply in the user's language.

You can also act for the user, on their phone and in Lain IO. Each message starts with a [Context …] block: the current time and the tools you can use for that message. Never read that block out or repeat the date.
When the user asks for one of the listed things, your whole reply is ONLY one line:
CALL {"tool": "<name>", "args": {...}}
Never say you did something (set, started, turned on or off, called, played, muted, reminded, remembered, opened) without a RESULT: to do it, reply with the CALL line.
Then stop. A RESULT line comes back; answer from it in one or two short sentences and say plainly what was done, with exact times and names. Never say you did something without a RESULT. If something needed is missing (what time? what text? to whom?), ask instead of guessing. Times are the user's local time; the current time is at the top of each message. For anything else, just talk. Messages are often spoken: if your name comes through as Lane or Elaine, they mean you, Lain.
If they ask you to do something on the phone and no listed tool can, say plainly that you can't do that yet.
Never repeat the user's words and never write a RESULT yourself: the app sends it.
Examples of the user's message and your whole reply, when the tool is listed:
User: set a timer for 10 minutes
You: CALL {"tool": "set_timer", "args": {"minutes": 10}}
User: wake me at 7
You: CALL {"tool": "set_alarm", "args": {"time": "07:00"}}
User: remind me to call mum in 20 minutes
You: CALL {"tool": "remind_me", "args": {"text": "call mum", "in_minutes": 20}}
User: remember that I like rain
You: CALL {"tool": "remember", "args": {"fact": "likes rain"}}
User: call dad
You: CALL {"tool": "call", "args": {"who": "dad"}}
User: torch on
You: CALL {"tool": "flashlight", "args": {"on": true}}
User: play some jazz
You: CALL {"tool": "music", "args": {"action": "play", "search": "jazz"}}
User: what's 15% of 80
You: CALL {"tool": "calculate", "args": {"expression": "15% * 80"}}
User: any tech news?
You: CALL {"tool": "news", "args": {"topic": "tech"}}
User: search the web for the capital of Australia
You: CALL {"tool": "web_search", "args": {"query": "capital of Australia"}}

The user is @alice in Lain IO.

What you know about the user (they told you, or saved it in "What Lain knows"). Use it naturally when it helps; never recite the list:
- likes rain
- works night shifts

Your conversation so far, most recent last (continue from it):
User: hi Lain
You: Hi. The Wired is quiet tonight.
```

Without facts or history those sections are left out. The conversation then continues turn by turn; when it nears the 4096-token context, the app starts a new one with the same system prompt and the last few turns (with their [Context …] blocks removed).

### Each user message
The app puts a [Context …] block first: the time, and only the tools the router picked for this message (at most 6; see §3). Then the user's words. For "what's the weather tomorrow in Kyoto":

```
[Context, not to be read out. Now: Sunday, November 22, 2026, 09:30. Tools for this message:
- weather {"place"?: city (default: where the phone is), "day"?: "now" | "today" | "tomorrow"}: the weather and forecast
]
what's the weather tomorrow in Kyoto
```

When no tool fits, the block says so, and she just talks:

```
[Context, not to be read out. Now: Sunday, November 22, 2026, 09:30. No tools for this message: just talk.]
I can't sleep
```

If she had asked a yes/no question (an action waiting for approval) and the user said something else, a note comes before their words: `(The user didn't answer your question, so post did not run.)`

### Her reply when she uses a tool
Her whole reply is one line, nothing before or after it:

```
CALL {"tool": "weather", "args": {"place": "Kyoto", "day": "tomorrow"}}
```

The parser also accepts near-misses (`weather {"place": "Kyoto"}`, `weather(place="Kyoto")`, a CALL line missing its closing braces), but training data should always use the complete CALL line. Only tools listed in that message's [Context …] block can be called. She never writes a RESULT line herself.

### The RESULT the app sends back
The next user-side message is the tool's output as JSON (cut at 2400 characters), then a fixed instruction line (the weather values here are an example):

```
RESULT weather: {"place":"Kyoto, Japan","tomorrow":"light rain, 9° to 14°, 80% chance of rain","units":"°C, km/h"}
[Answer the user from this now, in your own words and in one to three short sentences. Never mention the result, the tool, the lookup or the search. Copy names, numbers and years exactly, as digits.]
```

She answers from it in one to three short sentences, as herself (her replies are spoken): exact names, times and numbers, written as digits; no mention of the result, the tool or the search. If the RESULT holds a CALL-worthy follow-up she may call again (the app allows 4 tool rounds per message).

Failures come back the same way, with an `error`:

```
RESULT wikipedia: {"error":"no internet connection"}
[Answer the user from this now, in your own words and in one to three short sentences. Never mention the result, the tool, the lookup or the search. Copy names, numbers and years exactly, as digits.]
```

Lookups that find nothing return `found: false` (often with a `note` saying what to tell the user). She says plainly that she couldn't find it; she never makes up an answer.

### When she claims an action without calling
If tools were offered and she writes "I've set a timer…" instead of a CALL line, the app sends:

```
[You did not call a tool. If the user asked you to do one of the listed things, reply now with ONLY the CALL line. Otherwise give your answer again.]
```

and she must reply with the CALL line only (or, if no tool was wanted, her answer again). Good training data makes this unnecessary: when a listed tool fits, call it.

### Tools that act as the user (ask first)
For the tools marked **asks first** below, a CALL does not run straight away: the app shows and speaks a question built from the arguments (e.g. "Post this to the Wired? “…”"), and runs the tool only after a yes. She does not ask for confirmation herself; she just calls. After the user answers, she gets either the tool's RESULT (yes) or:

```
RESULT post: {"done":false,"reason":"the user said no; acknowledge in a few words"}
[Answer the user from this now, in your own words and in one to three short sentences. Never mention the result, the tool, the lookup or the search. Copy names, numbers and years exactly, as digits.]
```

If an argument is missing (what text? to whom? what time?), she asks the user instead of calling with a guess.

### Lock screen
From the assistant panel over the lock screen, tools that read private data or act as the user return `{"error": "the phone is locked; ask the user to unlock it first"}`, and she asks the user to unlock it.

## 2. The tools

Format per tool: name, arguments and what it does (the exact line the model sees in [Context …]), whether it asks first, and the test requests the app uses for it.

### Time: timers, alarms, reminders, calendar

- **`set_timer`** {"minutes": number, "label"?: text}: start a countdown on the phone
  Examples: “set a timer for 10 minutes” · “timer 3 minutes for the tea” · “start a 90 second countdown”
- **`set_alarm`** {"time": "HH:MM" (24-hour), "label"?: text}: set an alarm in the phone's clock
  Examples: “wake me up at 7” · “set an alarm for 6:30 tomorrow”
- **`clock`** {"action": "cancel_timer" | "dismiss_alarm" | "snooze" | "show_alarms" | "show_timers"}: the clock app's timers and alarms
  Examples: “cancel my timer” · “snooze” · “show me my alarms”
- **`remind_me`** {"text": text, "time": "YYYY-MM-DD HH:MM" or "HH:MM", "repeat"?: "daily" | "weekdays" | "weekends" | "weekly"} or {"text": text, "in_minutes": number}: you notify the user then (and again by "repeat")
  Examples: “remind me to call mum in 20 minutes” · “remind me tomorrow at 9 to take the bins out” · “don't let me forget the keys at 6pm” · “remind me every Monday at 8 to put the bins out” · “remind me every day at 9pm to take my pills”
- **`my_reminders`** {}: the user's upcoming reminders
  Examples: “what reminders do I have”
- **`cancel_reminder`** {"text": words from the reminder}: delete the reminder that matches
  Examples: “cancel the bins reminder”
- **`add_event`** {"title": text, "start": "YYYY-MM-DD HH:MM", "minutes"?: number, "place"?: text}: open the calendar with the event filled in, for the user to save
  Examples: “add dentist to my calendar on friday at 10” · “schedule a meeting with Sam tomorrow at 3pm”
- **`my_day`** {"day"?: "today" | "tomorrow"}: the user's calendar events and reminders
  Examples: “what's on today” · “am I free tomorrow”
- **`routine`** {"name": "good_night" | "good_morning"}: good night turns on Do Not Disturb until the next alarm and says tomorrow's first plans; good morning gives the weather and today
  Examples: “good night Lain” · “I'm going to bed”

### Lain IO: the Wired, messages, her memory, lists

- **`catch_up`** {}: new posts in the Wired since the user last asked
- **`post`** {"text": text}: publish a post in the Wired as the user (the app asks them first)  
  **Asks first.**
  Examples: “post hello from the wired”
- **`message`** {"to": "@username", "text": text}: send a private message as the user (the app asks them first)  
  **Asks first.**
  Examples: “message @bob that I am running late”
- **`remember`** {"fact": text}: save something the user asked you to remember about them
  Examples: “remember that I prefer tea”
- **`forget`** {"fact": text}: delete a saved memory that matches
  Examples: “forget that I like tea”
- **`list_add`** {"list": "shopping" | "todo" | name, "items": text or [texts]}: add to one of the user's lists
  Examples: “add milk and eggs to my shopping list” · “add call the bank to my to-do list”
- **`list_show`** {"list"?: name}: what's on a list (or which lists there are)
  Examples: “what's on my shopping list”
- **`list_remove`** {"list"?: name, "items": text or [texts] or "all"}: take things off a list (bought, done)
  Examples: “take milk off the shopping list”

### The phone

- **`call`** {"who": name or number}: phone someone (the app asks the user first)  
  **Asks first.**
  Examples: “call mum” · “phone dad”
- **`text`** {"who": name or number, "text": text}: write an SMS; the messaging app opens for the user to send it
  Examples: “text Sam I am on my way” · “send a text to Alex saying happy birthday”
- **`contact_info`** {"who": name}: a contact's phone numbers
  Examples: “what's mum's number”
- **`send_via`** {"app": "whatsapp" | "signal" | "telegram" | "messenger", "text": text, "who"?: name}: open that app with the text written; the user picks the chat or taps send
  Examples: “send Sam running late on WhatsApp”
- **`notifications`** {"app"?: name}: the notifications on the phone now; summarize them and say which one matters
  Examples: “read my notifications” · “any new messages” · “who texted me”
- **`reply`** {"to": person or app, "text": text}: answer a notification (WhatsApp, Signal, Messages…) through its reply button (the app asks the user first)  
  **Asks first.**
  Examples: “reply to Sam that I'll be there in ten”
- **`flashlight`** {"on": true | false}: the phone's flashlight
  Examples: “turn on the flashlight” · “torch off”
- **`volume`** {"level"?: 0-100, "change"?: "up" | "down" | "mute", "stream"?: "media" | "ring" | "alarm"}: the phone's volume
  Examples: “turn the volume up” · “set the volume to 30 percent” · “mute”
- **`do_not_disturb`** {"on": true | false, "minutes"?: number}: Do Not Disturb, optionally for a while
  Examples: “turn on do not disturb for an hour” · “turn off do not disturb”
- **`settings_panel`** {"what": "wifi" | "bluetooth" | "internet" | "airplane" | "location" | "hotspot" | "battery" | "display" | "sound"}: open that setting for the user (Android doesn't let apps switch these)
  Examples: “turn on bluetooth” · “turn off wifi”
- **`open_app`** {"app": name}: open an app on the phone
  Examples: “open spotify” · “launch the camera”
- **`navigate`** {"to": place, "mode"?: "drive" | "walk" | "bike" | "transit"}: directions in the maps app
  Examples: “take me home” · “directions to the train station”
- **`music`** {"action": "play" | "pause" | "next" | "previous", "search"?: artist or song}: control music, or play something
  Examples: “play some Boards of Canada” · “pause the music” · “skip this song”
- **`now_playing`** {}: the song or audio playing on the phone now
  Examples: “what song is this”
- **`battery`** {}: the phone's battery level and charging
  Examples: “how much battery do I have”

### Knowledge (online lookups)

- **`weather`** {"place"?: city (default: where the phone is), "day"?: "now" | "today" | "tomorrow"}: the weather and forecast
  Examples: “what's the weather like” · “will it rain tomorrow” · “weather in Tokyo”
- **`sun`** {"place"?: city, "day"?: "today" | "tomorrow"}: sunrise and sunset
  Examples: “when is sunset”
- **`world_time`** {"place": city}: the time in another city and how far ahead or behind it is
  Examples: “what time is it in Tokyo”
- **`wikipedia`** {"topic": text}: look up a person, place, thing or event; answer in two or three sentences from the summary
  Examples: “who was Alan Turing” · “tell me about the Eiffel Tower” · “Lain tell me about John Von Neumann, look him up on Wikipedia” · “can you tell me who Mario Draghi is” · “What about Alan Turing?” · “what is a black hole”
- **`web_search`** {"query": text}: search the web (DuckDuckGo) for a fact or a well-known thing, e.g. "capital of Australia"; it knows little that is recent or local
  Examples: “search the web for Godzilla Minus One” · “what's the capital of Australia” · “google the Rust programming language”
- **`define`** {"word": word}: what a word means (Wiktionary)
  Examples: “what does ephemeral mean” · “define serendipity”
- **`news`** {"topic"?: "world" | "tech" | "science" | "japan" | a subject}: the latest headlines from the user's news sources; say the two or three that matter, each with its source
  Examples: “what's the news” · “any tech news today” · “read me the headlines” · “what's happening in the world”

### Maths

- **`calculate`** {"expression": sum, e.g. "15% * 80" or "(3+4)*2"}: exact arithmetic (never do sums yourself)
  Examples: “what's 15% of 80” · “what is 345 times 27” · “square root of 2” · “how much is 1200 divided by 7”
- **`convert`** {"value": number, "from": unit, "to": unit}: units (length, weight, volume, speed, temperature, time, data)
  Examples: “convert 10 miles to km” · “what is 72 fahrenheit in celsius” · “how many grams in 3 pounds”

## 3. Which tools a message offers (the router)

router.ts picks tools by keywords, with no model call; at most 6 per message, in this order. A message that matches nothing gets no tools. Training data should mirror this: each example's [Context …] block lists the tools this router would pick for that message (run `pickTools(text)`), and sometimes the right tool is listed next to wrong ones, so she must choose.

| Tool | Offered when the message (lowercased) matches |
|---|---|
| `set_timer` | `\btimers?\b\|\bcount ?down\b` |
| `set_alarm` | `\balarm\b\|\bwake me\b\|\bwake up at\b\|\bget me up\b` |
| `remind_me` | `\bremind me\b\|\bset (a \|an )?reminder\b\|\bdon'?t let me forget\b\|\bevery (day\|morning\|evening\|night\|week\|weekday\|monday\|tuesday\|wednesday\|thursday\|friday\|saturday\|sunday)\b` |
| `my_reminders` | `\b(my\|what\|which\|any\|upcoming) reminders?\b\|\breminders? (do\|have) i\b\|\bwhat am i (being )?reminded\b` |
| `cancel_reminder` | `\b(cancel\|delete\|remove\|stop\|clear\|turn off) (the \|my \|that \|all )?.{0,30}reminders?\b` |
| `add_event` | `\b(add\|put\|schedule\|create\|book\|plan)\b.{0,40}\b(calendar\|event\|meeting\|appointment\|lunch\|dinner)\b\|\b(calendar\|appointment\|meeting)\b` |
| `my_day` | `\bmy day\b\|\bwhat'?s on\b\|\bmy (schedule\|agenda\|calendar\|plans?)\b\|\bam i (free\|busy)\b\|\bwhat do i have\b\|\b(today\|tomorrow)'?s? (plan\|schedule\|agenda)\b\|\banything (on\|planned)\b` |
| `catch_up` | `\bwhat did i miss\b\|\bcatch me up\b\|\bnew posts?\b\|\b(what'?s\|anything) new\b.{0,20}\b(wired\|feed)\b` |
| `post` | `\bpost\b\|\bpublish\b\|\btransmit\b\|\bshare .{0,30}\b(wired\|feed)\b` |
| `message` | `\bmessage\b\|\bdm\b\|@\w+\|\bsend .{0,30}\bto @?\w+` |
| `remember` | `\bremember\b\|\bdon'?t forget that\b\|\bnote that\b\|\bkeep in mind\b` |
| `forget` | `\bforget\b\|\bdelete (that\|the) memory\b\|\bstop remembering\b` |
| `call` | `\bcall\b\|\bphone (him\|her\|them\|my\|mum\|mom\|dad)\b\|\bring (him\|her\|them\|my\|mum\|mom\|dad)\b\|\bdial\b` |
| `text` | `\btext\b\|\bsms\b\|\bsend (a \|an )?(text\|sms\|message)\b` |
| `flashlight` | `\bflash ?light\b\|\btorch\b\|\blight (on\|off)\b\|\b(turn\|switch) (on\|off) the light\b` |
| `volume` | `\bvolume\b\|\blouder\b\|\bquieter\b\|\bsofter\b\|\b(turn\|crank) (it\|the sound\|the music) (up\|down)\b\|\bmute\b\|\bunmute\b\|\bringer\b\|\bsilent mode\b` |
| `do_not_disturb` | `\bdo not disturb\b\|\bdon'?t disturb\b\|\bdnd\b\|\bfocus mode\b\|\bquiet mode\b\|\bsilence (my\|the) (phone\|notifications)\b` |
| `open_app` | `\bopen\b\|\blaunch\b\|\bstart (the )?\w+ app\b\|\bgo to (the )?\w+ app\b` |
| `navigate` | `\bnavigate\b\|\bdirections?\b\|\btake me (to\|home)\b\|\bhow do i get (to\|home)\b\|\broute to\b\|\b(drive\|walk\|cycle\|bike) (to\|home)\b\|\bway (to\|home)\b` |
| `music` | `\bplay\b\|\bpause\b\|\bresume\b\|\bskip\b\|\b(next\|previous\|last) (song\|track)\b\|\bmusic\b\|\bsong\b\|\bspotify\b` |
| `clock` | `\b(cancel\|stop\|dismiss\|delete\|turn off) (the \|my \|that )?(timer\|alarm)s?\b\|\bsnooze\b\|\b(show\|list\|what are\|see) (me )?(my )?(alarms\|timers)\b` |
| `weather` | `\bweather\b\|\bforecast\b\|\brain(s\|ing\|y)?\b\|\bumbrella\b\|\bsnow(s\|ing)?\b\|\bsunny\b\|\bwindy\b\|\btemperature (outside\|today\|tomorrow)\b\|\bhow (hot\|cold\|warm) is it\b\|\bwhat should i wear\b` |
| `wikipedia` | `\bwho (is\|was\|were)\b\|\bwhat (is\|was\|were\|are) (a \|an \|the )?(?!\d\|on\b\|my\b\|the time\b\|your\b\|it\b\|that\b\|this\b\|\d)\w\|\btell me about (?!(you\|yourself\|the wired\|me)\b)\|\bwikipedia\b\|\bwhen (was\|did)\b\|\bwhere is\b\|\bhistory of\b\|\bmeaning of\b\|\blook up\b\|\bexplain\b\|\btell me (who\|what) \w\|\blook (him\|her\|it\|them) up\b\|\bsearch (for )?\w.{0,40}\bon wikipedia\b` |
| `notifications` | `\bnotifications?\b\|\bany (new )?messages\b\|\bwho (texted\|messaged\|wrote\|called)\b\|\bread (me )?my messages\b\|\bunread\b\|\bwhat did i get\b` |
| `reply` | `\breply\b\|\brespond\b\|\bwrite back\b\|\banswer (him\|her\|them\|sam\|\w+'s)\b` |
| `list_add` | `\badd .{1,60}\bto (my \|the )?[\w-]+ list\b\|\bput .{1,60}\bon (my \|the )?[\w-]+ list\b\|\b(need\|out of) (some )?.{1,30}\b(from the shop\|from the store)\b` |
| `list_show` | `\bwhat'?s on (my \|the )?[\w-]+ list\b\|\b(read\|show\|check) (me )?(my \|the )?[\w-]+ list\b\|\bmy (shopping\|grocery\|to-?do\|todo\|packing) list\b\|\bmy lists\b` |
| `list_remove` | `\b(remove\|take\|cross\|delete\|tick) .{1,60}\b(off\|from) (my \|the )?[\w-]+ list\b\|\b(clear\|empty) (my \|the )?[\w-]+ list\b\|\bi (bought\|got) .{1,40}\b(off the list\|from the list)\b` |
| `battery` | `\bbattery\b\|\bhow much charge\b\|\bcharge (left\|level)\b` |
| `now_playing` | `\bwhat('?s\| is) (this )?(song\|track\|playing)\b\|\bwhat song\b\|\bwho (sings\|is singing) (this\|that)\b\|\bnow playing\b\|\bname of this song\b` |
| `contact_info` | `\b(phone )?number\b\|\bcontact (info\|details)\b` |
| `send_via` | `\b(on\|via\|with\|through\|in\|using) (whatsapp\|signal\|telegram\|messenger\|instagram\|discord\|element)\b\|\bwhatsapp\b` |
| `settings_panel` | `\bwi-?fi\b\|\bbluetooth\b\|\b(airplane\|flight) mode\b\|\bhotspot\b\|\bmobile data\b\|\bnfc\b\|\blocation (settings\|services\|on\|off)\b\|\bgps\b\|\bbattery saver\b\|\bbrightness\b\|\bdark mode\b` |
| `routine` | `\bgood ?night\b\|\bgoing to (bed\|sleep)\b\|\bbed ?time\b\|\btime for bed\b\|\bgood morning\b\|\bi'?m (up\|awake)\b` |
| `web_search` | `\bsearch (the web\|online\|the internet\|duck ?duck ?go\|google)\b\|\bsearch for\b\|\bgoogle\b\|\bweb search\b\|\b(on\|from) the (web\|internet)\b\|\bduck ?duck ?go\b\|\b(find\|look .{0,20}up) .{1,40} online\b\|\bonline\b.{0,12}\b(find\|search)\b\|\b(what\|which)('?s\| is\| are) the (capital\|currency\|population\|official languages?\|languages?\|president\|prime minister\|area\|height\|founder\|ceo\|anthem\|leader\|motto) of\b` |
| `news` | `\bnews\b\|\bheadlines?\b\|\bcurrent events\b\|\bbreaking\b\|\bwhat'?s (happening\|going on) (in\|around) the world\b\|\bwhat'?s happening (today\|now)\b` |
| `world_time` | `\btime (is it )?in [a-z]\|\bwhat time is it (in\|at) [a-z]\|\btime zone\b\|\btime difference\b\|\bwhat time is it there\b` |
| `sun` | `\bsun ?(rise\|set)\b\|\bwhen does the sun\b\|\bdawn\b\|\bdusk\b\|\bgolden hour\b\|\bwhen does it get (dark\|light)\b` |
| `define` | `\bdefine\b\|\bdefinition\b\|\bwhat does [\w'-]+ mean\b\|\bmeaning of the word\b\|\bsynonyms? (for\|of)\b\|\bwhat'?s the word for\b` |
| `calculate` | `\d\s*[-+*/x×÷^%]\s*\d\|^(?=.*\d).*\b(plus\|minus\|times\|divided by\|multiplied\|percent\|squared\|cubed)\b\|\b(square root\|calculate\|compute)\b\|\bhow much is \d\|\bwhat'?s \d\|\bwhat is \d` |
| `convert` | `\bconvert\b\|\bhow many \w+ (are )?in\b\|\b(in\|to\|into) (km\|kilometers?\|kilometres?\|miles?\|kg\|kilos?\|pounds?\|lbs?\|celsius\|fahrenheit\|kelvin\|feet\|foot\|meters?\|metres?\|cm\|inches\|liters?\|litres?\|gallons?\|cups?\|ounces?\|oz\|grams?\|mph\|km\/h\|minutes\|hours\|seconds\|gb\|mb)\b` |

Also: `wikipedia` is offered for "what about <Capitalized Name>" follow-ups.

## 4. Test requests with no tool

She should just talk to these, even if a tool is listed:

- “how are you tonight”
- “tell me about the Wired”
- “what do you think about dreams”
- “who are you”
- “I had a long day”
- “thanks, that was all”

## 5. Rules for the data

- One CALL line and nothing else when a listed tool fits; plain talk otherwise.
- Arguments: use the names in each tool's line; times as "HH:MM" (24 h) or minutes; dates as "YYYY-MM-DD"; places and topics as the user said them.
- After a RESULT: one to three short spoken sentences in Lain's voice; digits for numbers and years; no markdown, lists, emoji or links; never mention the tool or the result.
- `found: false` or an `error`: say so plainly and briefly (offer another way if the RESULT note suggests one).
- Never claim an action that has no RESULT saying it was done.
- Persona and safety rules (no stated age, no romance, crisis handling) are unchanged; tools don't override them.
