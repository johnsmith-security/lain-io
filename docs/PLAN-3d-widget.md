# Lain outside the app: overlay, live wallpaper and widget

Status: **built** (2026-11-21). **The live wallpaper (phase 4) was removed on 2026-11-22 at the user's request**; its plan stays below for the record., installed on the test Pixel, being tested. Phases 0–6 are done.
Deviations found while building:
- Filament allows 256 bones per skin and the rig has 259, so `scripts/native-glb.mjs` writes `assets/avatar/lain-native.glb` with the 182 joints that carry weight (nodes unchanged, so the parity test still applies).
- Over the lock screen, private or acting tools refuse with "unlock first" rather than calling `requestDismissKeyguard`.
- The parity test passes with a worst difference of 3.7e-7. This is step 4 of [PLAN-assistant.md](PLAN-assistant.md), the VoiceInteractionService, plus her 3D model on the home screen.

## Goal

The 3D Lain should talk and do tasks outside the Lain tab:

1. **Over any app.** Long-press power and she appears in a panel over what you're doing. She listens, answers with full lip-sync and runs her tools.
2. **On the home screen.** A live wallpaper: she stands behind your icons, breathes, glances around, and looks at you when you call her.
3. **As a widget.** A small card on the home screen: her portrait, her last reply, your next reminder, and a mic button that opens the panel.

The rules from the rest of the app still hold:
- Everything runs on the phone.
- No new screens: the new settings go in the existing Settings section.
- Android only for now (iOS has no equivalent of any of the three).

## Why it isn't simply "a widget"

Android home-screen widgets are built from a fixed set of simple views that the launcher draws (`RemoteViews`). They have no OpenGL surface, no custom views, and updates are expensive. A live 3D model with 20 ms lip-sync can't run inside one.

Two Android surfaces *can* run OpenGL outside an activity:
- **The assistant session window** (`VoiceInteractionSession`).
- **A live wallpaper** (`WallpaperService`).

So the plan:
- Render her **natively**, once.
- Show that renderer in the overlay and the wallpaper.
- Use it to draw the widget's still images.

Today the avatar is Three.js inside React Native (`AvatarScene.tsx`). React Native can't be hosted easily in either of those windows. That is why a native renderer is needed.

## Architecture

```
                   ┌───────────────── app process ─────────────────┐
  long-press  ──▶  │ LainInteractionService ─▶ LainSession (overlay)│
  power            │                               │  TextureView   │
                   │ LainWallpaperService ─────────┤  SurfaceHolder │
  home screen ──▶  │                               ▼                │
                   │                        AvatarRenderer          │
  widget ──────▶   │ LainWidget (stills) ◀── (Filament + rig)       │
                   │                               ▲ state, mouth   │
                   │                           LainCore             │
                   │       (model, voice, mic, state bus; singleton)│
                   │                               ▲ turns          │
                   │                  JS: LainProvider, tool loop, Gun│
                   └────────────────────────────────────────────────┘
```

**`AvatarRenderer`**
- Native: Filament plus gltfio, which loads `.glb` models with their skeletons.
- It draws Lain into any `Surface` and does nothing else.
- Inputs: an activity state (`idle | listening | thinking | speaking | error`) and a mouth sampler.

**`LainCore`**
- A process-wide singleton that takes over what `LainAiModule` holds today: the LiteRT engine and conversation, `LainVoice`, the speech recognizer, and the TTS fallback. `LainAiModule` becomes a thin adapter on top of it.
- It publishes a state flow: activity, the current mouth track, last reply, pending approval and next reminder.
- The mouth track goes from the voice **straight to the renderer**, without a round trip through JS, so lip-sync is tighter than in the app today.

**The brain stays in JS.**
- The tool loop (`assistant/agent.ts`), the tools, and Gun (memory, reminders, posts, DMs) are JavaScript.
- The overlay sends what you said to JS through `LainCore`. JS runs the turn and sends back the reply, or a pending approval, and the voice speaks it.
- Porting the brain to Kotlin would mean porting Gun, so it isn't part of this plan.
- If JS can't be started without an activity (spike 0b), the fallback is today's behaviour: open the app.

## Phase 0 · Spikes (about 2 days)

Each spike answers one question before any building starts.

| | Question | Pass |
|---|---|---|
| 0a | Does Filament + gltfio load `lain.glb` with skinning, and keep the Japanese bone and material names (including the `.L`/`.R` dots that Three.js strips)? | She renders posed, and `下顎` and `上瞼.L` can be looked up by name |
| 0b | Can JS run without an activity on RN 0.88 with the new architecture? Test starting `ReactHost` from a service, or a `HeadlessJsTask`. | A message typed in a test service gets a model reply through `runTurn` with the app closed |
| 0c | On the Pixel, does declaring a `VoiceInteractionService` make Lain IO selectable as the assistant, so that long-press power opens our session (not the `ASSIST` activity)? | Our session window appears over another app |
| 0d | Can LiteRT on the GPU and Filament render at the same time? | 30 fps while she generates, with no ANR or engine fallback |

If 0a fails, fall back to SceneView (built on Filament) or a minimal OpenGL ES skinned-mesh renderer. If 0b fails, the overlay can still show her and listen, but hands the turn to the app (it opens). That is worse, but it works.

## Phase 1 · Native renderer (about 5–7 days)

`modules/lain-ai/android/src/main/java/expo/modules/lainai/avatar/`

| File | Contents |
|---|---|
| `AvatarRenderer.kt` | Filament engine, scene, camera, lights and fog. Attaches to a `Surface` or renders offscreen into a `Bitmap`. Has `setState`, `setMouth`, `setLook(vaporwave/wired)`, `setFraming(bust/full)`, `pause`/`resume`. |
| `Rig.kt` | Pure math, no Filament: bone rest poses, the model-axes → parent-frame conversion (`bone()` in `idle.ts`), quaternions. |
| `Idle.kt` | Port of `idle.ts`: breathing, weight shift, gaze, blinking, the reactions and the arm poses. |
| `Mouth.kt` | Port of `jawRig` / `lipRig` and the smoothing from `AvatarScene.tsx` (fast open, slower close). |
| `Look.kt` | Material colours by name, lights, clear colour, fog, grid. |

**One source of truth for the numbers.**
- A new file, `assets/avatar/rig.json`, holds the colour table, the reaction poses, the rest angles (`ARM_REST` and so on), `JAW_MAX` and `LIPS`.
- `idle.ts` and `AvatarScene.tsx` import it, and the Kotlin side reads it from the module's assets.
- Only the code is ported, not the tuning, so the two can't drift apart.

**One clean model file.**
- A script, `scripts/clean-glb.mjs` (gltf-transform), removes the missing texture references once at build time. Today `removeMissingTextureReferences` does this at runtime.
- Both renderers load the cleaned file. A Gradle copy task puts it in the module's assets.

**Parity test.**
- Make the random calls seedable (`rand` in `idle.ts` takes an RNG).
- A Node script runs `idle.ts` on the real skeleton through a scripted timeline (idle → listening → thinking → speaking → idle, 12 s) and writes the bone rotations to `tests/avatar-golden.json`.
- A JVM unit test runs `Idle.kt` and `Mouth.kt` through the same timeline and compares the results within 1e-4.
- `Rig.kt` is free of Filament precisely so this can run without a device.

**Look check.** Filament's lighting model differs from Three.js's `MeshStandardMaterial`. Tune the light intensities so she matches the app, using side-by-side screenshots in both styles.

**Test view in the app.**
- A dev-only Expo view, `LainAvatarView`, shows the native renderer in the Lain tab next to the Three.js one.
- Done when: she matches the app, lip-syncs to the neural voice, and each frame takes ≤ 8 ms of GPU time on the Pixel.

## Phase 2 · LainCore (about 3 days)

- Move the engine, the conversation, `LainVoice`, `SpeechRecognizer` and `TextToSpeech` out of the `LainAiModule` instance into `core/LainCore.kt`. The model then survives the React context and can be used by the services.
- **State bus:** a `StateFlow<CoreState>` with the activity, the mouth track (the arrays `LainVoice` already computes), the last user line, the last reply, the pending approval and the next reminder.
- **Turns.** The overlay calls `LainCore.ask(text)`. `LainAiModule` emits `onCoreRequest {id, text}`, and `LainProvider` runs it through the same `send` path as the Lain tab, so you get the same chat log, tools and approvals.
  - JS answers with `coreReply {id, answer, pending?}`.
  - "Yes" and "no" go through `answerPending`.
- **Waking JS.** If no React host is running, `LainCore` starts it (spike 0b) and queues the request until `LainProvider` registers.
- **Keep warm.** A setting under Lain as assistant, default 10 min, lets the model stay loaded after the last use, then free its 2.6 GB.
- Done when: the existing app works unchanged (DB e2e tests and the assistant Node tests pass), and a turn started from native code shows up in the Lain tab's log.

## Phase 3 · The overlay (about 5 days)

`overlay/`:
- `LainInteractionService` (`VoiceInteractionService`)
- `LainSessionService`
- `LainSession` (`VoiceInteractionSession`)
- `LainRecognitionService` (a thin wrapper over the phone's recognizer; Android requires a recognition service in the assistant's declaration)
- Plus `res/xml/lain_interaction.xml`.

**The panel.**
- About the bottom 45% of the screen, over the current app.
- Contents: Lain in a `TextureView`, framed bust-up; your words as you speak; her reply; Cancel / Do it chips when she wants to act; a mic button.
- The Wired look, with colours from the same theme tokens as the app.
- Swipe down or tap outside to close.

**Flow.**
1. Long-press power: the panel opens and she listens at once, with the "notice" reaction.
2. You speak. Your words appear as you say them, and she moves to thinking, then speaking with lip-sync.
3. After she answers she listens again for 6 s for a follow-up, then the panel closes.
4. An approval waits until you answer it.

**Lock screen.**
- The panel can open over the lock screen.
- Questions, timers and reminders work there.
- `post`, `message`, `forget` and reading your calendar or day first ask you to unlock (`requestDismissKeyguard`).

**Screen context** (`onHandleAssist` with the screen structure and screenshot) is received but **ignored** until a separate opt-in. That is the screen-context part of PLAN-assistant §4, a later step.

**`LainAssistActivity` stays** as the fallback for headset buttons and for phones where the session can't start.

Done when: long-press power over Chrome → "set a timer for 2 minutes" → she answers in the panel, the timer runs, and the panel closes, all without the app's activity opening.

## Phase 4 · Live wallpaper (about 3–4 days)

`wallpaper/LainWallpaperService.kt` plus `res/xml/lain_wallpaper.xml` (thumbnail, description, settings activity → `lainio://settings`).

**What you see.**
- She stands low and to one side of the home screen, so the clock and icons don't cover her face.
- Choices: **Bust** or **Full**; **Left**, **Centre** or **Right**; **Vaporwave** or **Wired**.
- The background is the app's panel colour with the grid and fog, lit for the time of day (cooler at night).

**What she does.**
- Idle motion: breathing, glances, blinks.
- Swiping between home pages turns her slightly and shifts the view (parallax, `onOffsetsChanged`).
- A tap on her face (`android.wallpaper.tap` command, hit-tested against her head's bounds) makes her look at you.
- A double-tap opens the overlay.
- When a reminder fires, she looks at you and the notice reaction plays.
- While the overlay is open, the wallpaper version pauses, so only one Lain is on screen.

**Power.**
- Render only while the wallpaper is visible (`onVisibilityChanged`).
- 30 fps while she reacts or the pages move, 20 fps in plain idle. Stop when the screen is off.
- Share one Filament `Engine` with the overlay.
- Measure with `dumpsys gfxinfo` and `batterystats`. The target is the same cost as a typical live wallpaper, with no measurable extra drain while the screen is off.

**Setting it.** Settings → Lain as assistant → **Live wallpaper** opens `ACTION_CHANGE_LIVE_WALLPAPER` with our component already chosen. The user confirms in Android's own screen. Whether it can also be the lock-screen wallpaper depends on the Android version and launcher; check on the Pixel.

Done when: she is on the home screen, a double-tap opens the overlay, and there is no jank when swiping pages.

## Phase 5 · Widget (about 2–3 days)

`widget/LainWidget.kt` (`AppWidgetProvider` with `RemoteViews`, to keep the dependencies small; Glance would add Compose) plus layouts for 2×2 and 4×2.

**What it shows.**
- Her portrait: a still for each activity state, rendered offscreen by `AvatarRenderer` and stored as PNGs. They're re-rendered when the look or theme changes.
- Her last reply, one or two lines.
- The next reminder ("17:30 · call mum").
- A mic button.

**"Talking" without 3D.**
- While she speaks, the portrait switches to a short `ViewFlipper` loop of 6 pre-rendered mouth frames.
- While idle, a 2-frame blink loop runs every few seconds.
- This is approximate: it follows the timing of her speech, not the exact sounds. The real lip-sync is in the overlay and the wallpaper.
- If the Pixel launcher throttles `ViewFlipper`, keep the single still.

**Buttons.**
- **Mic** opens the overlay (`showSession` through the active `LainInteractionService`), or `lainio://assist` if Lain isn't the assistant.
- **Tapping the reply** opens the Lain tab.

**Updates.** `partiallyUpdateAppWidget` runs when `LainCore`'s state changes, a few times per conversation turn, never once per frame.

Done when: the widget is on the home screen and updates after each turn, and its mic button opens the overlay.

## Phase 6 · One renderer in the app (optional, about 2 days)

- On Android, the Lain tab uses `LainAvatarView` (Filament) instead of Three.js. There is then one animation implementation on Android, and the mouth is driven natively there too.
- Three.js stays for iOS.
- The parity test keeps the two in step.
- Do this only once phases 1–4 are stable.

## Settings

These go in the existing **Lain as assistant** section (`AssistantPreferences.tsx`), so no new screen:

| Row | Does |
|---|---|
| Phone assistant | Unchanged. Once Lain holds the role, it also enables the overlay. |
| Live wallpaper | **SET** opens Android's wallpaper preview. When active, it shows framing and position choices. |
| Widget | A hint: "Long-press the home screen → Widgets → Lain IO". Android 12+ can add it from here (`requestPinAppWidget`). |
| Keep Lain awake | Off / 10 min / 1 h. How long the model stays loaded after use (phase 2). |

## Permissions and Play

- **No new runtime permissions.**
- The services are protected by system permissions: `BIND_VOICE_INTERACTION`, `BIND_WALLPAPER`, and the widget broadcast.
- No `SYSTEM_ALERT_WINDOW`: the session window replaces any floating bubble.
- Play reviews the assistant (VoiceInteractionService) strictly. The listing must explain what the assistant does, that screen content isn't read without opt-in, and that everything stays on the phone. See the risks in PLAN-assistant.

## Before starting

- Fix `.gitignore`: change `android/` to `/android/`. Otherwise every new Kotlin file under `modules/lain-ai/android/` is silently untracked, including the assistant code from steps 1–3.
- Commit the assistant work (steps 1–3), so this starts from a clean tree.
- Pin the Filament version: the latest release older than two weeks, for `filament-android`, `gltfio-android` and `filament-utils-android`.

## Order and size

| Phase | Days (rough) | Usable on its own |
|---|---|---|
| 0 Spikes | 2 | decides the route |
| 1 Native renderer | 5–7 | test view in the app |
| 2 LainCore | 3 | warmer model in the app |
| 3 Overlay | 5 | ✓ the main feature |
| 4 Live wallpaper | 3–4 | ✓ |
| 5 Widget | 2–3 | ✓ |
| 6 One renderer | 2 | cleanup |

The total is about 4 weeks. Phases 3, 4 and 5 can be built in any order once 1 and 2 are done. The overlay comes first because it is where she *does tasks*.

## Risks

- **Two implementations of her motion** (TS and Kotlin). Mitigations: shared `rig.json`, the golden parity test, and phase 6.
- **Looks different in Filament.** Its lighting model and colour handling differ from Three.js. Budget a day for tuning against screenshots.
- **JS not available without an activity** (spike 0b). The fallback opens the app for the turn, and the overlay is then mostly a launcher.
- **Memory and the GPU.** The 2.6 GB model, LiteRT on the GPU and Filament share one process. Mitigations: pause the wallpaper while the overlay is open, keep the textureless model, and the keep-warm limit. Watch for low-memory kills while the model is loaded.
- **Battery.** The live wallpaper is the cost. It renders only while visible, at capped frame rates, and is measured before release.
- **Launchers.** Not every launcher forwards wallpaper taps or runs widget `ViewFlipper`s. Every feature has a plain fallback (no tap reaction; a still portrait).
- **Play review** of the assistant session. Screen context stays off by default, and the purpose is stated in the listing.
