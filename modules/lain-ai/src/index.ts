import { EventSubscription, requireOptionalNativeModule } from 'expo-modules-core';

/** One spoken sentence's mouth track: `open` is comma-separated 0–100 values, one per `step` ms from `at` (epoch ms, when it is heard). */
/** `open` 0–100 and (newer native builds) `shape` −100 rounded … +100 spread, one per `step` ms. */
export type VoiceMouth = { at: number; step: number; open: string; shape?: string };
export type ModelDownloadProgress = { downloadedBytes: number; totalBytes: number };
/** 'wired': phone-line tone, small room, faint static. 'clean': the voice alone. */
export type VoiceEffect = 'wired' | 'clean';
export type CalendarEvent = { title: string; start: number; end: number; allDay: boolean; location: string | null };
export type AvatarLook = { clear: string; pink: string; cyan: string; line: string; lineStrong: string; ink: string; muted: string; panel: string; style: 'vaporwave' | 'wired' };
export type SurfaceStatus = { overlay: boolean; widgets: number; canPinWidget: boolean };
export type NativeSpeechState = { state: 'idle' | 'listening' | 'processing' | 'speaking' };

type LainAiNative = {
  /** `fileName` picks the model (see models.ts); omitted = stock Gemma. */
  getModelStatus(fileName?: string): {
    downloaded: boolean; path: string; bytes: number;
    /** This model's engine is already in memory (e.g. the JS reloaded but the process didn't). */
    loaded: boolean; loadedPath: string | null; backend: 'GPU' | 'CPU' | null;
    /** The user loaded the model before, so load it whenever the app opens. */
    autoLoad: boolean;
  };
  /** Resumable; with `sha256`, a damaged download is deleted and rejected. Optional args need a native build from 2026-11-15. */
  downloadModel(url: string, fileName?: string, sha256?: string, label?: string): Promise<string>;
  deleteModel?(fileName: string): Promise<boolean>;
  loadModel(path: string, systemPrompt?: string): Promise<{ ready: boolean; backend: 'GPU' | 'CPU' }>;
  generate(prompt: string): Promise<string>;
  unloadModel(): Promise<boolean>;
  /** Lain's neural voice (Kokoro, ~103 MB). Until it is installed, speak() uses the Android system voice. */
  /** `installing`: a download or unpack is running (e.g. started before a JS reload). */
  getVoiceStatus(): { installed: boolean; installing: boolean; effect: VoiceEffect };
  downloadVoice(url: string): Promise<boolean>;
  setVoiceEffect(effect: VoiceEffect): boolean;
  stopSpeaking(): Promise<boolean>;
  startListening(): Promise<boolean>;
  stopListening(): Promise<boolean>;
  speak(text: string): Promise<boolean>;
  // ---- Assistant (native build from 2026-11-21; optional so older builds don't crash) ----
  /** New conversation on the loaded engine with a new system prompt. */
  resetConversation?(systemPrompt: string): Promise<boolean>;
  setTimer?(seconds: number, label: string | null): Promise<boolean>;
  /** Next hour:minute, in the phone's clock app. */
  setAlarm?(hour: number, minute: number, label: string | null): Promise<boolean>;
  /** Opens the calendar app with the event filled in; the user saves it there. */
  addCalendarEvent?(title: string, startMs: number, endMs: number, location: string | null): Promise<boolean>;
  /** Needs READ_CALENDAR. */
  calendarEvents?(fromMs: number, toMs: number): Promise<CalendarEvent[]>;
  /** Replaces any notice with the same id. `url` (lainio://…) opens when it's tapped. */
  /** `repeat` (daily, weekdays, weekends, weekly): it re-arms itself after each time. */
  scheduleNotice?(id: string, atMs: number, title: string, body: string, url: string, daily: boolean, repeat?: string | null): boolean;
  cancelNotice?(id: string): boolean;
  listNotices?(): Array<{ id: string; at: number; title: string; body?: string; daily: boolean }>;
  getAssistantStatus?(): { isDefault: boolean; canNotify: boolean };
  openAssistantSettings?(): Promise<boolean>;
  // ---- Lain outside the app (docs/PLAN-3d-widget.md; native build from 2026-11-21) ----
  /** headless.ts is ready for requests from the assistant panel. */
  coreAttach?(): boolean;
  /** Direct-message notifications (inbox/LainInbox.kt): a periodic check, about every 15 minutes. */
  setMessageChecks?(enabled: boolean): boolean;
  messageChecksScheduled?(): boolean;
  showMessageNotice?(conversationId: string, title: string, body: string, count: number, atMs: number): boolean;
  cancelMessageNotice?(conversationId: string): boolean;
  /** The "LainInbox" headless task finished. */
  inboxDone?(): boolean;
  /** The answer to an onCoreRequest. */
  coreReply?(id: string, answer: string, pending: string | null, ran: string[], spoken?: boolean): boolean;
  /** Like generate; with `speak`, a plain-talk reply is spoken sentence by sentence as it's written. */
  /** `images`: local photo URIs shown to her with this message (needs a vision export: see canSeePhotos). */
  generateStream?(prompt: string, speak: boolean, images?: string[] | null): Promise<{ text: string; spoken: boolean }>;
  /** True when the loaded model can be shown photos. */
  canSeePhotos?(): boolean;
  /** A spoken conversation is going on in the Lain tab: she can be interrupted by voice. */
  setInterruptible?(on: boolean): boolean;
  /** The Lain tab's status, so the panel and widget show the same Lain. */
  setAppActivity?(status: string): boolean;
  /** The chosen model's persona, for requests made while the app isn't running. */
  setBasePrompt?(prompt: string): boolean;
  getBasePrompt?(): string | null;
  /** The theme's colours for the native avatar (overlay, widget). */
  setAvatarLook?(look: AvatarLook): boolean;
  /** Minutes the model stays loaded after the last use; 0 = always. */
  getKeepWarm?(): number;
  setKeepWarm?(minutes: number): boolean;
  getSurfaceStatus?(): SurfaceStatus;
  /** Asks the launcher to add Lain's widget. False when the launcher can't. */
  pinWidget?(): Promise<boolean>;
  // ---- Phone controls (PhoneControl.kt; native build from 2026-11-22) ----
  /** Needs READ_CONTACTS. */
  findContacts?(query: string): Promise<Array<{ name: string; number: string; type: string }>>;
  /** Calls directly with CALL_PHONE, else opens the dialer. */
  placeCall?(number: string): Promise<'calling' | 'dialer'>;
  composeText?(number: string, body: string): Promise<boolean>;
  setTorch?(on: boolean): Promise<boolean>;
  /** Returns the new volume in percent. */
  setVolume?(stream: string | null, percent: number | null, step: number | null): Promise<number>;
  /** False when the user hasn't allowed Do Not Disturb access (the setting opens). */
  setDoNotDisturb?(on: boolean, minutes: number | null): Promise<boolean>;
  /** The app's name, or null when no installed app matches. */
  openApp?(name: string): Promise<string | null>;
  navigate?(destination: string, mode: string | null): Promise<boolean>;
  mediaControl?(action: string): Promise<boolean>;
  playMusic?(query: string): Promise<boolean>;
  clockAction?(action: string): Promise<boolean>;
  /** The phone's last rough location (needs ACCESS_COARSE_LOCATION), or null. */
  lastLocation?(): Promise<{ lat: number; lon: number; age: number } | null>;
  battery?(): { percent: number; charging: boolean; minutesToFull: number | null; batterySaver: boolean };
  /** The next alarm in any clock app (epoch ms), or null. */
  nextAlarm?(): number | null;
  /** Needs notification access. */
  nowPlaying?(): Promise<{ title: string; artist: string | null; album: string | null; app: string; playing: boolean } | null>;
  /** wifi, internet, bluetooth, nfc, airplane, location, hotspot, battery, display, sound. */
  settingsPanel?(what: string): Promise<boolean>;
  openUrl?(url: string): Promise<boolean>;
  /** Shares text to that app's own chat picker (false when it isn't installed), or to any app. */
  shareText?(packageName: string | null, text: string): Promise<boolean>;
  // ---- Notifications (notify/LainNotifications.kt) ----
  notificationAccess?(): boolean;
  openNotificationAccess?(): Promise<boolean>;
  listNotifications?(app: string | null, limit: number): Promise<Array<{ key: string; app: string; title: string; text: string; at: number; canReply: boolean; conversation: boolean }>>;
  replyToNotification?(key: string, text: string): Promise<boolean>;
  /** The status bar's height in dp (works even when the JS started without a screen). */
  statusBarHeight?(): number;
  /** The native avatar view is in this build. */
  hasAvatarView?(): boolean;
  addListener(event: string, listener: (event: any) => void): EventSubscription;
};

const nativeModule = requireOptionalNativeModule<LainAiNative>('LainAi');
/** Kokoro-82M int8, English, packaged for sherpa-onnx (Apache-2.0). */
export const LAIN_VOICE_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-en-v0_19.tar.bz2';
export const LainAi = nativeModule;
export * from './models';
import type { LainModel } from './models';
/** True when the model's file is on the device (downloaded or sideloaded). */
export const isInstalled = (model: LainModel): boolean => {
  try { return Boolean(nativeModule?.getModelStatus(model.file).downloaded); } catch { return false; }
};
