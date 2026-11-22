# Lain as a digital assistant

Status: **steps 1–3 are built** (2026-11-21) and installed on the test Pixel. They haven't been tested on the device yet. Steps 4–6 are still to do. This builds on the on-device model ([PLAN-gundb-and-lain-000.md](PLAN-gundb-and-lain-000.md)). The tool loop is the one the Yasuo Discord bot uses, made small enough for a 2B model.

## Why

Lain already talks: an on-device model, voice in and out, an avatar, and encrypted memory that syncs across your devices. She couldn't *do* anything. An assistant is that plus three things:

1. **Tools**, so she can act: timers, reminders, calendar, posting, messaging.
2. **Memory in every request**, so she knows who she is talking to.
3. **A way in from anywhere**: the phone's assistant button, and a reason to open the app every morning.

The rules from the rest of the app still hold:

- **No central backend.** The model, the tool loop and the scheduling all run on the phone. Reminders sync through Gun, encrypted to the account key, like the rest of Lain's data.
- **No new screens.** Approvals appear in the Lain tab. Assistant settings, memory and reminders are a section in Settings.

## What's possible, and where

| | Android | iOS |
|---|---|---|
| Tools inside the app | ✓ | ✓ (the native module is Android-only today) |
| Timers, alarms, calendar | ✓ intents to the clock and calendar apps | Shortcuts / App Intents only |
| Default assistant (long-press power) | ✓ `ACTION_ASSIST` | ✗ Siri can't be replaced; "Hey Siri, ask Lain…" through App Intents |
| Reminders and morning brief notifications | ✓ AlarmManager | ✓ local notifications (not built) |
| Screen context ("what's this?") | ✓ needs a VoiceInteractionService (step 4) | ✗ |

## 1. The tool loop ✓

`src/features/lain/assistant/`

- **Protocol** (`protocol.ts`).
  - The system prompt teaches one form: a reply that is only `CALL {"tool": name, "args": {...}}`.
  - Small models drift, so the parser also accepts a fenced JSON block, `{"name", "arguments"}`, a Python-style `set_timer(minutes=10)` (Gemma's `tool_code` habit), curly quotes and trailing commas.
  - Prose is never mistaken for a call: a Python-style call is only read when it names a known tool.
- **Loop** (`agent.ts`).
  - The app runs the tool and sends back `RESULT name: {json}`. The model either answers from it or calls again, up to 4 rounds per message.
  - Errors go back as `{"error": "..."}`, so she can say what went wrong or ask for the missing detail.
- **Approvals.**
  - Tools that act *as the user* (`post`, `message`) have a `confirm` step. The loop stops and Lain asks the question ("Send @bob this? “…”").
  - The Lain tab shows a card with **Cancel / Do it**. Saying "yes" or "no" also works.
  - Anything else the user says drops the pending action, and the model is told that it didn't run.
- **Time.**
  - Every message starts with `[Now: Saturday, November 21, 2026, 09:30]`.
  - Times are accepted as `HH:MM`, `YYYY-MM-DD HH:MM`, "tomorrow 9:00", "7pm" or `in_minutes`, always in the phone's local time zone (`when.ts`). Small models handle relative times better than absolute ones, so both are offered.

**The tools.** There are 10; a 2B model picks reliably only from a short list.

| Tool | Does | Asks first |
|---|---|---|
| `set_timer` | Countdown in the clock app (`ACTION_SET_TIMER`, no UI) | |
| `set_alarm` | Alarm in the clock app (`ACTION_SET_ALARM`, no UI) | |
| `remind_me` | Lain's own reminder: synced in Gun, shown as a notification on each device | |
| `add_event` | Opens the calendar app with the event filled in. The user saves it there, so no calendar write permission is needed. | (the calendar app does) |
| `my_day` | Today's or tomorrow's calendar events (`READ_CALENDAR`, asked for on first use) and reminders | |
| `catch_up` | New posts in the Wired since the last catch-up | |
| `post` | Posts in the Wired as the user | ✓ |
| `message` | Sends a DM to a @username | ✓ |
| `remember` | Saves a fact to "What Lain knows" (only if Memory is on) | |
| `forget` | Deletes the saved fact that best matches | |

"What did I miss?" and "brief me" still skip the tool loop: the app collects the posts itself and hands them to the model. That is faster and more reliable than waiting for her to call `catch_up`.

**Tests.**
- `tests/db.e2e.ts` covers reminders and memory: encrypted, synced across devices, deletion, settings sync (141 checks in total).
- The parser, the time parsing and the loop were checked in Node against scripted model replies: 38 cases, including approvals, refusals, tool errors, unknown tools, and the 4-round limit.
- **Still to do: a run with the real model.** Build a set of about 50 requests ("wake me at 7", "remind me to call mum in 20 minutes", "tell @bob I'm late") and measure how often E2B picks the right tool with the right arguments. Below about 85%, steps 1b and 1c come first.

**Next for this step:**
- **1b · Constrained decoding.** Check whether LiteRT-LM 0.19 can force JSON output, or use its native tool-calling API, on the turn after a likely request. That would remove most format errors.
- **1c · Fine-tune.** Add tool-call examples to lain-000's training set (`Lain AI/lain-e2b/PLAN.md`) so the persona and the tool format are learned together.

## 2. The phone's assistant button ✓ (first version)

- **`LainAssistActivity`** is in the native module's manifest, so `npx expo prebuild` doesn't lose it.
  - It handles `android.intent.action.ASSIST`, which makes Lain IO eligible as Android's *Digital assistant app*, and `VOICE_COMMAND` (a headset's voice button).
  - It opens `lainio://assist` and closes itself.
- **In the app** (`LainProvider`):
  - `lainio://assist` → the Lain tab, listening.
  - `lainio://brief` → the Lain tab, then the morning brief.
  - `lainio://reminder/<id>` → the Lain tab.
  - On a cold start the action waits until the model has loaded. A model that is downloaded but not loaded is loaded quietly.
- **Settings → Lain as assistant → Phone assistant** opens Android's assistant picker. An app can't request the assistant role itself; the user picks it. The row shows "LAIN · ON" once it holds the role (`RoleManager`).

**Limits of this version:**
- It opens the full app, not an overlay.
- If the 2.6 GB model was evicted from memory, there is a "waking up" delay (the status line shows "Loading…").
- There is no screen context. Both of these need step 4.

## 3. Memory in every request, and the morning brief ✓

**Memory** (`context.ts`). The system prompt is now built on the phone from:
- The model's persona (stock Gemma or the lain-000 prompt).
- The tool instructions.
- The user's @name.
- Up to 25 memory facts, if **Memory** is on, which is the default. The facts are listed and can be deleted in Settings.
- The last 6 messages of the conversation, so a fresh conversation picks up where you were. Before this change, she forgot everything when the app restarted.

When the facts change, from Settings, another device or the `remember` tool, the next message starts a fresh conversation on the loaded engine. The new native `resetConversation(systemPrompt)` does this without reloading the weights. Facts stay encrypted in Gun and are decrypted only on the device.

**Reminders.**
- They are stored at `~pub/lain/reminders/<id>`, encrypted to the account key.
- Each device schedules its own notification from the synced list (`notices.ts`). Every device therefore rings, like any synced reminder app.
- Native code keeps a copy in SharedPreferences, so a reboot or an app update re-arms them (`LainBootReceiver`). A reminder missed while the phone was off is shown at boot.
- Exact timing needs the user to allow "Alarms & reminders". Otherwise Android may deliver the notification a few minutes late while the phone is idle.
- Reminders more than a day old are removed from the synced list.

**Morning brief.**
- **Settings → Morning brief** cycles Off / 07:00 / 07:30 / 08:00 / 09:00.
- At that time a notification appears. Tapping it opens Lain, who reads:
  1. today's calendar,
  2. today's reminders,
  3. the Wired since the last catch-up.
- It runs on the phone after the tap, because the model can't run in the background.
- From 5:00 to 12:00 the Lain tab also shows a **Morning brief** button. Saying "good morning" or "brief me" works too.

## 3b. Faster, and more she can do ✓ (2026-11-22)

What was missing compared with Google Assistant, first two groups.

**Talking like an assistant.**
- **Streaming** (`LainCore.generateStream`, `LainVoice.Stream`): a plain-talk reply is spoken sentence by sentence as the model writes it. A reply that looks like a tool call stays silent. When tools are offered, the first reply is held back until it is known not to be a claimed action.
- **Talking over her** (`core/BargeIn.kt`): while she speaks in a conversation (the panel, or the Lain tab after a spoken message), the microphone listens through the phone's echo canceller. A voice 14 dB above what leaks of hers, for 240 ms, stops her and she listens.
- **Conversation mode:** after each answer she listens again (panel and Lain tab), until you say nothing.

**The router** (`assistant/router.ts`). A 2B model picks reliably from a few tools, not 21. Each message carries only the tools its words point to (keyword triggers, at most 6, no extra model call), in a `[Context …]` block with the time that she is told not to read out. Small talk gets no tools.

**New tools** (`PhoneControl.kt`, `assistant/calc.ts`):

| Tool | Does | Asks first |
|---|---|---|
| `call` | Finds the contact (`READ_CONTACTS`) and calls (`CALL_PHONE`), or opens the dialer | ✓ |
| `text` | Opens the messaging app with the text written; the user sends it | (the user sends) |
| `flashlight` | On or off | |
| `volume` | Up, down, mute, or a level; media, ring or alarm | |
| `do_not_disturb` | On or off, optionally for a while (a silent notice ends it); needs the user's OK in settings once | |
| `open_app` | Opens the installed app whose name matches | |
| `navigate` | Directions in the maps app | |
| `music` | Play, pause, next, previous (media keys), or play an artist or song in the music app | |
| `clock` | Cancel the timer, dismiss or snooze the alarm, show alarms or timers | |
| `calculate` | Exact arithmetic, spoken forms too ("15 percent of 80") | |
| `convert` | Length, weight, volume, speed, temperature, time, data | |

Over the lock screen, `call`, `text` and `open_app` refuse like the other private tools.

**Accuracy.**
- `assistant/evalCases.ts` lists 50 requests with the expected tool.
- `npm run test:assistant` checks that the router offers the right tool for each (all 50) and runs the parser, calculator and converter tests.
- `assistant/eval.ts` runs the same 50 through the real model on the phone over adb and logs which tool it called.
- Measures taken:
  - The parser accepts the near-misses E2B writes: `name {json}`, CALL with unclosed JSON, invented RESULT lines.
  - When she claims an action or repeats the request instead of calling, she is nudged once.
  - Worked examples are written as a short user/assistant exchange.
- Results on the Pixel (E2B, 2026-11-22), with each request in a fresh conversation:

  | | Right tool | Time per reply |
  |---|---|---|
  | First prompt, router | 68% | 4.5 s |
  | Context block, examples, nudge, lenient parser, router | **94%** | 3.2 s |
  | The same, all 21 tools listed | 88% | 4.9 s |
  | 25 tools, 60 requests (weather, Wikipedia, notifications added), router | 88–90% (two runs) | 3.4 s |
  | The same on **lain-000 v1** (the persona fine-tune) | **48%** | 4.7 s |

  Runs vary by a few points: replies are sampled at temperature 0.8. The persona fine-tune was trained without tool calls and mostly talks about the tools instead of calling them, so **1c (tool examples in lain-000's training set) is needed before lain-000 can be the assistant**; until then stock Gemma is the better assistant model.

  The router is worth 6 points and about a third of the time. The 85% bar is met, so 1b and 1c (constrained decoding, fine-tune) can wait. LiteRT-LM 0.19 also has native tool calling (`ConversationConfig.tools`, `OpenApiTool`), but its tool list is fixed per conversation, which doesn't fit the per-message router.
- Streaming, measured with a long chat reply: she starts speaking 4.4 s after the request; the whole reply takes 8.2 s.

## 3c. Notifications and knowledge ✓ (2026-11-22)

All on the phone, no server of ours:

| Tool | Does | Leaves the phone |
|---|---|---|
| `notifications` | Reads the notifications on screen (`NotificationListenerService`, after the user allows Notification access in Settings → Lain as assistant); she summarizes them and says which matters | nothing |
| `reply` | Answers a notification through its own reply button (WhatsApp, Signal, Messages…), after the user's yes | nothing (the app sends it) |
| `weather` | Open-Meteo: now, today, tomorrow, for a named place or the phone's last rough location (`ACCESS_COARSE_LOCATION`, asked once) | the place or rough coordinates |
| `wikipedia` | The best-matching article's summary; she answers in two or three sentences | the topic |

The morning brief opens with the weather when location is allowed. `assistant/knowledge.ts` holds the two clients.

## 3d. Everyday tools (group A) ✓ (2026-11-22)

| Tool | Does | Notes |
|---|---|---|
| `remind_me` + `repeat` | Every day, weekdays, weekends, or weekly | Native notices re-arm by the rule, so repeats work with the app closed; the rule syncs with the reminder |
| `my_reminders` / `cancel_reminder` | Lists upcoming ones (repeats shown at their next time); deletes the best match | |
| `list_add` / `list_show` / `list_remove` | Shopping, to-do, or any named list | `~pub/lain/lists/<id>`, encrypted per item; names normalized ("Grocery list" → shopping); Settings → Lists |
| `world_time` | Time in another city, and the difference from here | Open-Meteo place lookup with its time zone |
| `sun` | Sunrise and sunset, today or tomorrow | Open-Meteo |
| `define` | Meanings of a word | Wiktionary |
| `battery` | Level, charging, time to full, battery saver | |
| `now_playing` | The song playing and in which app | Media sessions, through notification access |
| `contact_info` | A contact's numbers | `READ_CONTACTS` |
| `send_via` | Opens WhatsApp (straight into the chat when the contact has an international number), Signal, Telegram, Messenger… with the text written | The user picks the chat or taps send |
| `settings_panel` | Wi-Fi, Bluetooth, mobile data, airplane mode, location, hotspot, battery saver, display, sound | Android doesn't let apps switch these; she opens the panel |
| `routine` | Good night: Do Not Disturb until the next alarm (`AlarmManager.nextAlarmClock`), plus tomorrow's first plans. Good morning: weather and today | |

That makes 37 tools. The router still offers at most 6 per message. Read-only ones (reminders, a list, battery, now playing, world time, sun, definitions) are also looked up by the app when the model won't. Tests: 222 offline checks, 147 database checks (lists and repeat rules synced and encrypted). On the Pixel, stock Gemma picked the right tool for **95% of 80 requests** (76/80), 3.5 s per reply.

## 4. Later steps (not built)

4. **VoiceInteractionService.** Planned in detail, together with the 3D overlay and the widget, in [PLAN-3d-widget.md](PLAN-3d-widget.md). It replaces the trampoline activity:
   - Lain opens as an overlay over the current app, and the model is kept warm by the bound service.
   - With the user's consent, it receives the current screen (`AssistStructure` and a screenshot) for "what's this?" and "reply to this".
   - It is reviewed strictly on Google Play; it needs a clear explanation and an opt-in.
5. **Proactive help.**
   - Notification triage through `NotificationListenerService`: "three messages, one matters". This is a sensitive permission and the plan is on-device only.
   - Weather in the brief. It needs location and one network call (Open-Meteo, no key).
6. **The home brain.** Superseded by [PLAN-desktop.md](PLAN-desktop.md) (Lain I/O Desktop on Tauri v2: bigger models, MCP plugins, serving your phones).
   - Hard requests (multi-step plans, long text) go, encrypted end to end, to the user's own machine: Ollama with Qwen3 8B.
   - They travel over a Gun mailbox or a direct WebSocket, paired by QR. Nothing passes through a third party.
   - The phone decides: simple requests stay local, and it escalates when E2B's answer is "I can't" or a tool call fails twice.

Optional throughout: a **wake word** ("Lain") through openWakeWord in a foreground service. It costs battery and shows a permanent notification, so it stays off by default.

## Risks

- **E2B reliability.** Wrong tool or bad arguments. Mitigations: the short list, a forgiving parser, errors fed back to the model, and approval before anything is sent. The real-model evaluation in step 1 decides whether 1b and 1c are needed.
- **Context length.** Tool rounds take up space in the persistent conversation. Facts are capped at 25 and the recent history at 6 messages. Watch for slowdowns in long sessions.
- **Character vs. assistant.** The tool prompt tells her to be exact about times and names even in character. If that isn't enough, add a "Lain / helpful" style setting to the prompt.
- **Play review.** `SET_ALARM`, `READ_CALENDAR` (asked for on first use), `POST_NOTIFICATIONS`, `SCHEDULE_EXACT_ALARM` (optional) and the assistant role each need a stated reason in the listing. `SCHEDULE_EXACT_ALARM` could be dropped if review objects; reminders still work, just less precisely.
