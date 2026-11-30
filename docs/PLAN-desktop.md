# Lain I/O Desktop (Tauri v2)

Status: **first version built on macOS** (2026-11-22). Decided:
- **Headless is skipped for now.**
- **Web search** is DuckDuckGo's official Instant Answer API: answers and related links. DuckDuckGo has no public full-results API, and scraping its pages isn't allowed. A full-results provider can come later as a plugin.
- **Your own relay** is on by default.

What works:
- The whole app in a Tauri 2 window, built from the same `src/` as the phone, using the `.web.ts` twins listed in §3.
- **lain-server** (`server/`), compiled with Bun and started by the app:
  - your own relay (LAN-reachable, enforcing moderation);
  - Gemma 4 26B-A4B through llama.cpp, with a CPU fallback;
  - web search and the MCP plugin host with per-tool permissions;
  - Settings → This computer / Plugins.
- **Phones use the desktop's model at home** (phase 4, first part, 2026-11-23):
  - No QR code. The desktop writes its LAN addresses to the account (`~pub/private/desktops/<id>`, encrypted), and phones signed in to the same account find it.
  - The link key comes from the account's keys (`src/db/linkKey.ts`). Each connection gets a fresh session key; frames are AES-GCM, numbered and tagged with the sender (`src/lib/link.ts`).
  - lain-server `server/link.ts` listens on `:52464/link` and serves `reset` and `generate` (streamed), with one conversation per phone. Signing out on the desktop disconnects phones. *Settings → Your phones* turns serving on or off and blocks or forgets phones.
  - On the phone, `src/features/lain/desktopLink.ts` connects. *Settings → Where Lain thinks* offers Automatic, My computer or This phone. With Automatic, a lost link finishes the turn on the phone's model (`brain.ts`).
  - Android release builds now allow plain `ws://` (`usesCleartextTraffic`), since the link and your relay are on the LAN.

Not yet:
- **Voice:** the phone's voice (Kokoro af_bella +2 semitones, Wired FX), made by lain-server in a child process (`server/voice.ts`) and played by the window with lip sync. Listening only works where the webview has speech recognition.
- **Phones, still to do:**
  - Away from home (WebRTC or the relay mailbox).
  - Desktop plugin tools on the phone (`tools.for`/`tools.call`).
  - `speakStream`: replies from the computer are spoken once they're complete, not sentence by sentence.
  - mDNS discovery (the address comes from the account instead).
- **Distribution:** desktop notifications, the DMG, signing, Windows and Linux.

How to work on it:
- Build: `npm run desktop:build`, or `scripts/desktop-dev.sh` (logs in `/tmp/lainapp.log`, plus `lain-server.log` and `lain-app.log` in the app's data folder).

Why the app is served from `http://localhost:52463` and not `tauri://`: WebKit blocks plain `http`/`ws` requests from a secure `tauri://` page, even to 127.0.0.1, and lain-server and the relay are plain `http`/`ws` on this computer.

The same Lain I/O app on Windows, macOS and Linux: feed, messages, friends, settings, and Lain with her 3D avatar and voice. On top of that it adds three things the phone can't do:

1. **Bigger models.** Gemma 4 26B-A4B (or any GGUF model) through llama.cpp, used by the desktop app *and* served to your phones.
2. **Plugins.** Any **MCP server** (Model Context Protocol) plugs in as Lain tools: Home Assistant (smart home), web search, files, browser, calendar, email…
3. **Serving connections.** Your phones pair with it and use its model and plugins, end-to-end encrypted, at home or away. It is also a Gun peer (and optionally your own relay), so your data has a home that isn't a public server.

It stays true to the app's rules:
- No central backend: the "server" is your own computer.
- Everything private is encrypted with your account keys.
- Anything Lain does as you waits for your yes.

Related plans: the phone assistant ([PLAN-assistant.md](PLAN-assistant.md), whose step 6 "the home brain" this replaces), the 3D avatar ([PLAN-3d-widget.md](PLAN-3d-widget.md)), and the fine-tune (`Lain AI/lain-e2b/PLAN.md`, a larger lain-000 later).

## 1. Architecture

```
Lain I/O Desktop (Tauri 2)
│
├─ WebView: the Lain I/O app, built for web from the same code (Expo web / react-native-web)
│    src/features/* screens, src/db (Gun + encryption), the Three.js avatar, the Lain tab
│    db Platform = desktopPlatform (Tauri SQL + OS keychain)    LainAi = desktop implementation
│
├─ Rust core (src-tauri)
│    window · tray · start at login · global push-to-talk key · notifications · deep links
│    updater · single instance · OS keychain · voice: sherpa-onnx (Kokoro voice, Whisper listening)
│    screen capture (opt-in) · starts and watches the two sidecars below
│
├─ Sidecar 1: lain-server (TypeScript, compiled to one binary per platform)
│    Gun peer with disk storage (+ optional relay for your devices)
│    brain: the tool loop, router, memory, tools (shared code with the phone)
│    MCP host: plugin processes (stdio) and remote MCP servers (HTTP), permissions, approvals
│    phone link: pairing, encrypted sessions, remote generate and remote tools
│    model manager: catalog, downloads, starts llama-server with the right options
│
└─ Sidecar 2: llama-server (llama.cpp, prebuilt per platform: Metal / Vulkan / CUDA / CPU)
     OpenAI-compatible API on 127.0.0.1 only; reached only through lain-server
```

**Headless mode:** `lain-server` and `llama-server` also run with no window, for example on a home server, a NAS, or your minikube cluster with a GPU node. They ship as one Docker image. The desktop window is just one client of the server, the same as a phone.

## 2. Why Tauri v2, and how it holds the pieces

- **Small and always on:** a few MB, using the system webview. It has a tray icon, starts at login, updates itself, and builds installers for all three systems. That suits an app that lives in the background serving your phones.
- **Rust core for the machine-level parts:** audio in and out, voice models, keychain, screen capture and global shortcuts are best done natively. The Rust crates exist: `sherpa-rs` (Kokoro and Whisper through sherpa-onnx, the same engine as the phone's voice), `cpal`, `keyring`, `xcap`.
- **Sidecars for everything that already exists in TypeScript:** Gun, the relay code, the brain and tools, and the MCP TypeScript SDK. Tauri 2's `externalBin` ships them inside the app and starts them, and capabilities restrict what the webview can reach.
- **Webview differences:** each system has its own engine (WebView2 on Windows, WKWebView on macOS, WebKitGTK on Linux). The app is plain React, WebGL and WebCrypto; phase 0 checks each one.

Tauri 2 plugins used: `shell` (sidecars), `tray`, `autostart`, `updater`, `global-shortcut`, `notification`, `single-instance`, `deep-link` (`lainio://`), `window-state`, `dialog`, `opener`, `os`, `sql` (SQLite), `process`.

## 3. Reusing the app (the web build)

The database layer never imports Expo directly (`src/db/platform.ts`), so most of `src/` runs unchanged. What needs a desktop version:

| Piece | On the phone | On desktop |
|---|---|---|
| Local storage (`LocalKV`) | expo-sqlite + SQLCipher | `desktopPlatform.ts`: tauri-plugin-sql (SQLite), database key in the OS keychain |
| Secret storage (`SecureKV`) | expo-secure-store | OS keychain through a Rust command (`keyring`) |
| Gun persistence | radisk on the device | The webview's Gun talks to lain-server's Gun on 127.0.0.1, which keeps the data on disk. One store, which phones can also sync with |
| Crypto | react-native-quick-crypto | WebCrypto (built into every webview); the polyfill already falls back |
| Media (`nativeMedia.ts`) | image picker, manipulator, video thumbnails | `desktopMedia.ts`: file dialog, canvas resize, `<video>` frame for thumbnails |
| `LainAi` (model, voice, listening, tools) | native module `modules/lain-ai` | `modules/lain-ai/src/index.desktop.ts`, the same interface implemented with Tauri commands (voice, keychain) and lain-server (model, brain, MCP) |
| Avatar | Filament (native) or Three.js | Three.js through expo-gl's web build |
| Phone-only tools | timers, calls, notifications… | Hidden on desktop; MCP and desktop tools take their place |

**Build:** `npx expo export -p web` writes `desktop/web-dist`, which Tauri loads with `frontendDist`. A `desktop` build flag picks `index.desktop.ts` and `desktopPlatform.ts`.

## 4. lain-server

TypeScript in `server/`, sharing `src/db` and `src/features/lain/{brain,assistant}` with the app. It's compiled to a single binary per platform with `bun build --compile`. If Gun or the MCP SDK misbehave under Bun (phase 0 checks), it falls back to a Node single-executable application.

**Gun:**
- A full peer, signed in as your account, with disk storage.
- It syncs with the public relays and your phones, and can serve as your own relay (reusing `relay/server.js`), turned on in Settings.

**Brain:**
- The same tool loop, router, memory and approvals as the phone.
- On desktop the router has more room: a bigger model handles more tools at once. With many MCP tools, it picks them by **embedding search** (llama-server's embedding endpoint with a small embedding model) on top of the keyword triggers.

**Models:**
- A catalog chosen by hardware, detected at first run:

  | Hardware | Model |
  |---|---|
  | ≥ 16 GB VRAM, or ≥ 24 GB Apple Silicon | **Gemma 4 26B-A4B** (MoE, about 4B active) |
  | 8–12 GB | Gemma 4 E4B |
  | Anything | E2B |

  You can also bring your own GGUF model, and a larger lain-000 can be added later.
- Resumable downloads from Hugging Face, checked by checksum.
- lain-server starts `llama-server` with the right GPU layers, context size, and parallel slots (one per connected device).

**Conversations:** `llama-server` doesn't keep a conversation itself, so lain-server keeps one per device (and per desktop chat), with its system prompt and history. It trims that the same way the phone does.

## 5. Plugins (MCP host)

- **Kinds:**
  - **Local plugins** run as child processes over stdio: `npx`/`uvx` packages, or a binary.
  - **Remote MCP servers** connect over streamable HTTP, for example Home Assistant's own MCP Server integration at `http://homeassistant.local:8123/mcp_server/sse`, using a long-lived token.
- **Plugin manager UI:**
  - Add from a short curated list, or by command or URL.
  - Per plugin: on or off, its tools, its logs.
  - Secrets (tokens) live in the OS keychain.
- **Permissions:**
  - Each tool is **read** or **act**. Act tools always ask first, on the device you're using: the desktop window, or your phone if the request came from it.
  - New plugins start with every tool set to "ask".
- **Naming:** tools are namespaced (`home.light_turn_off`, `search.query`) and go through the same CALL/RESULT protocol as the built-in tools, so the brain treats them alike.
- **First plugins:**
  1. **Home Assistant:** the smart-home manager (lights, heating, shutters, locks, presence). Locks and alarms are always "ask", and refused when the request comes from a locked phone.
  2. **Web search:** a SearXNG instance (optional, can run in the same Docker setup), or Brave Search with your key.
  3. **Files:** the official filesystem MCP server, limited to folders you pick.
  4. **Browser:** Playwright MCP, to read pages and fill forms (act tools ask first).
  5. **Calendar and email:** CalDAV and IMAP MCP servers (opt-in).
- **Safety:**
  - A plugin is code running on your computer, so the manager shows where it comes from and what it can do.
  - Only curated plugins install with one click; others need an explicit "I trust this".

## 6. Phones using the desktop (serving connections)

**Pairing:**
1. Desktop → Settings → *Pair a phone* shows a QR code with: the desktop's device key, its LAN addresses, a one-time code, and a relay mailbox id.
2. The phone (signed in to the **same account**) scans it. Both prove they belong to the account by signing with the account key, and agree on a session key (SEA ECDH between the two devices' keys).
3. A paired device appears in *Devices*, where it can be renamed or revoked.

**Transport:** every frame is encrypted with the session key, whatever carries it.
- **At home:** direct WebSocket on the LAN. The desktop announces `_lainio._tcp` over mDNS, and the phone finds it.
- **Away:** WebRTC data channel, signalled through Gun. If that fails, a Gun mailbox on the relay: slower, but it always works. The relay only ever sees ciphertext.

**Protocol** (JSON-RPC 2.0 inside the encrypted frames):

| Method | What |
|---|---|
| `hello` | Versions, model in use, which tools it offers |
| `generate` | `{conversation, prompt, system?, reset?}` → the reply, streamed in chunks |
| `tools.for` | `{text}` → the desktop tools that fit this message (embedding search) |
| `tools.call` | `{name, args, approved}` → the RESULT; act tools need `approved` from the phone's approval card |
| `status` | Model loaded, GPU or CPU, queue length |

**On the phone:**
- **Settings → Lain → Model:** *This phone (E2B)*, *My computer*, or **Automatic** (the computer when it's reachable, the phone when not).
- **The brain stays on the phone.** Only `generate` goes to the desktop, so phone tools (timers, calls, notifications) still run where they must. Desktop plugin tools are added to the per-message tool list from `tools.for`.
- **Streaming:** chunks arrive as they're written, and her voice speaks each sentence as now. This needs one native addition: a `speakStream(begin/append/finish)` API on `LainAi`, since today's streaming happens inside native code.
- **Panel and widget** work the same way: `LainCore.ask` goes to the JS brain, which uses the desktop.

**Limits:**
- The computer has to be on: a small always-on box or the headless server is better than a laptop that sleeps.
- With a bad connection, Automatic falls back to the phone within a few seconds.

## 7. Desktop features

- **Talk to her anywhere:** a global push-to-talk key (configurable), a mini window with the avatar, and a tray menu.
- **Screen context** (opt-in, per request): "what's this?" captures the screen (or one window) and sends it to the model if it accepts images, or to OCR otherwise.
- **Files and clipboard:** "summarize this PDF", drag and drop into the chat, "copy that as a list". Through the files plugin and Tauri dialogs.
- **Notifications from Lain:** reminders and morning brief on desktop too, from the same synced reminders.
- **Long-form help:** writing, planning, reading long documents. This is where the bigger model earns its place.

## 8. Repository layout

```
Lain IO/
  src/                       app (shared): db, features, assistant, brain
  modules/lain-ai/src/       index.ts (phone) + index.desktop.ts (desktop LainAi)
  server/                    lain-server (TypeScript): gun, brain host, mcp host, phone link, models
  desktop/
    src-tauri/               Rust core, capabilities, sidecar config, voice, keychain, tray
    web-dist/                expo web export (build output)
    sidecars/                lain-server-<triple>, llama-server-<triple> (build output)
  docker/                    headless image: lain-server + llama-server (+ SearXNG optional)
```

## 9. Phases (risk first)

| Phase | What | Done when | Rough size |
|---|---|---|---|
| **0 · Spikes** | (a) Expo web export inside Tauri on macOS, Windows, Linux: sign in, feed, DMs, avatar, with Gun, SEA/WebCrypto, SQLite and the keychain. (b) lain-server compiled with Bun, started as a sidecar, with Gun and the MCP SDK working. (c) llama-server sidecar running Gemma 4 26B-A4B on your Mac (Metal) and E4B on CPU. (d) A phone on the LAN exchanging encrypted frames with lain-server | All four run; the list of web gaps is known | 3–4 days |
| **1 · The app on desktop** | desktopPlatform, desktopMedia, web fixes, window, tray, autostart, deep links, single instance | Every screen works on all three systems | ~1 week |
| **2 · Lain on desktop** | `LainAi` desktop version: model (llama-server through lain-server), voice (sherpa-rs Kokoro + Whisper), push-to-talk, avatar lip-sync, brain in lain-server; model manager UI | Chatting and talking to her on desktop, with the same memory and reminders as the phone | ~1 week |
| **3 · Plugins** | MCP host, plugin manager UI, permissions and approvals, embedding tool search; Home Assistant, search, files and browser plugins | "Turn off the living room lights" works from the desktop; the tool test set (extended with MCP cases) stays ≥ 90% on the 26B model | ~1 week |
| **4 · Phones use the desktop** | Pairing, encrypted transport (LAN, WebRTC, mailbox), `generate`/`tools.*`, phone settings, `speakStream`, approvals on the phone | The phone answers with the 26B model at home and away, and falls back to E2B offline | ~1 week |
| **5 · Desktop features** | Screen context, files and clipboard, desktop notifications, mini window | Each one is opt-in and works on all three systems | ~4 days |
| **6 · Shipping** | Signed installers (MSI/NSIS, DMG notarized, AppImage/deb/rpm), the updater, GPU builds of llama-server, the Docker image, docs | A fresh machine installs, pairs and serves a phone in under 10 minutes | ~1 week |

About 6–7 weeks in total. Phases 3 and 4 can be built in either order once 2 is done.

## 10. Risks

- **Webview differences (WebKitGTK especially):** WebGL, WebCrypto and IndexedDB behave slightly differently per engine. Phase 0 runs the app on all three before anything else. On Linux, WebKitGTK versions vary by distribution, so the AppImage needs testing on a few.
- **Expo web gaps:** secure-store has no web version (keychain command instead); SQLite (tauri-plugin-sql instead of expo-sqlite); media helpers (desktop versions). Each is behind an interface already, except media, which gets one.
- **Two Gun instances** (webview and lain-server) must not fight. The webview treats lain-server as its only local peer and keeps no disk store of its own.
- **Bun compatibility** for Gun and the MCP SDK. Fallback: Node single-executable application.
- **GPU builds:**
  - **CUDA:** large downloads and licensing. Ship the Vulkan and Metal builds by default; download CUDA on request.
  - **AMD on Windows:** goes through Vulkan.
- **Model quality and tools:** with many MCP tools, picking the right one gets harder. Embedding search plus the tool test set (extended with plugin cases) is the gate.
- **Plugin security:** MCP servers are arbitrary code. Curated list, explicit trust, act-tools always ask, and secrets in the keychain.
- **Signing costs:** macOS notarization needs an Apple Developer account; Windows signing needs a certificate, or the SmartScreen warning has to be accepted.
- **Always-on power use:** llama-server unloads the model after a configurable idle time (like the phone's "keep Lain loaded").

## 11. Decisions to make

- **Name:** "Lain I/O Desktop", plus "Lain Server" for the headless image?
- **Web search default:** SearXNG (private, self-hosted) or Brave (key, simpler)?
- **Own relay on by default** on desktop, or opt-in?
- **Which systems first:** macOS (your Mac) first, then Windows and Linux in phase 1?
