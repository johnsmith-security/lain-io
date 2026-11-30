// On-device Lain: lain-000 (Gemma 4 E2B fine-tuned as Lain) through the native lain-ai module (download, load,
// generate, speech in/out). Lives above the screens so the loaded model and the
// conversation survive switching tabs. The conversation is saved in the signed-in
// user's Gun graph (encrypted, ~pub/lain/chats/main, persisted on the device with
// radisk), so it survives restarts.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { AppState, Linking, PermissionsAndroid, Platform, TextInput } from 'react-native';

type TextInputHandle = ComponentRef<typeof TextInput>;
import { LAIN_VOICE_URL, LainAi, RETIRED_MODEL_FILES, isInstalled, resolveModel, type LainModel, type VoiceEffect } from '../../../modules/lain-ai/src';
import { useKeyboard } from '../../app/keyboard';
import { useNavigation } from '../../app/navigation';
import { getDb, newId, type Settings } from '../../db/native';
import { useLainChat, useLainReminders, useSession, useSettings } from '../../db/hooks';
import { errorMessage } from '../../lib/alerts';
import { toast } from '../../ui/Popup';
import type { Pending } from './assistant/agent';
import { REMINDER_KEEP_MS, syncBrief, syncReminders } from './assistant/notices';
import type { ToolEnv } from './assistant/tools';
import { brain, CHAT_ID, converse, systemPromptFor } from './brain';
import { THEMES, isThemeId } from '../../theme/themes';
import { useModels } from './modelCatalog';
import { MouthTrack } from './mouth';
import { startDesktopLink } from '../../desktop/link';
import { desktopLink, useDesktopLink } from './desktopLink';

export type LainStatus = 'missing' | 'downloaded' | 'downloading' | 'loading' | 'ready' | 'thinking' | 'listening' | 'processing' | 'speaking' | 'error';
/** Lain's own neural voice: not downloaded yet, downloading, or installed. */
export type VoiceStatus = 'missing' | 'downloading' | 'ready';
/** `photo`: a photo you showed her (a local file on this phone; other devices only see the text). */
export type LainMessage = { id: string; role: 'you' | 'lain'; text: string; photo?: string };

/** Which photo goes with which chat message, on this phone (the synced chat holds text only). */
const PHOTOS = 'lain-photos';
const photoOf = (id: string): string | undefined => { try { return getDb().ctx.platform.kv.get(PHOTOS, id) ?? undefined; } catch { return undefined; } };

type LainState = {
  /** False in Expo Go / without the native module. */
  available: boolean;
  /** Her model (lain-000). */
  model: LainModel;
  status: LainStatus;
  messages: LainMessage[];
  error: string;
  /** Model download progress, 0–100. */
  progress: number;
  draft: string;
  setDraft: (text: string) => void;
  composerRef: React.RefObject<TextInputHandle | null>;
  send: (text: string, keepKeyboard?: boolean, spoken?: boolean, photo?: string) => Promise<void>;
  /** The loaded model can be shown photos (a vision export of lain-000). */
  canSeePhotos: boolean;
  /** "What did I miss?": Lain summarizes the Wired's new posts since you last asked. */
  catchUp: () => Promise<void>;
  /** Today's calendar and reminders, then the Wired. */
  brief: () => Promise<void>;
  /** An action Lain asked to do (post, message) and is waiting for a yes or no on. */
  pending: Pending | null;
  answerPending: (approved: boolean) => Promise<void>;
  prepare: (options?: { quiet?: boolean }) => Promise<void>;
  voice: VoiceStatus;
  /** Voice download progress, 0–100. */
  voiceProgress: number;
  downloadVoice: () => Promise<void>;
  setVoiceEffect: (effect: VoiceEffect) => void;
  /** Where her mouth is while she speaks; read by the avatar every frame (never re-renders). */
  mouth: MouthTrack;
  toggleListening: () => Promise<void>;
};

/** Statuses in which the model is loaded and busy or idle. */
export const ACTIVE_STATUSES: LainStatus[] = ['thinking', 'listening', 'processing', 'speaking'];

const LainContext = createContext<LainState | null>(null);

export function LainProvider({ children }: { children: React.ReactNode }) {
  const keyboard = useKeyboard();
  const nav = useNavigation();
  const [status, setStatusState] = useState<LainStatus>(LainAi ? 'missing' : 'error');
  const session = useSession();
  const [settings] = useSettings();
  const models = useModels();
  const model = resolveModel(settings?.selectedModel, { isInstalled, models, testBuilds: settings?.testBuilds });
  const modelRef = useRef(model);
  modelRef.current = model;
  // Tools read settings at call time; before they load, defaults apply (memory on).
  const settingsRef = useRef<Settings>((settings ?? {}) as Settings);
  settingsRef.current = (settings ?? {}) as Settings;
  // Your computer's model (Lain I/O Desktop, docs/PLAN-desktop.md §6). On the desktop build this
  // announces the computer to your phones; on a phone it connects to it when Settings allow.
  useEffect(() => startDesktopLink(Boolean(session)), [session?.pub]);
  const engine = settings?.lainEngine ?? 'auto';
  useEffect(() => { desktopLink.configure(Boolean(session) && engine !== 'phone'); }, [session?.pub, engine]);
  const link = useDesktopLink();
  /** Lain can answer through the computer, even without the phone's model. */
  const remoteReady = link.state === 'connected' && engine !== 'phone';
  const saved = useLainChat(session ? CHAT_ID : null);
  // Messages not yet seen back from Gun (just sent, or signed out). Dropped once saved.
  const [local, setLocal] = useState<Array<LainMessage & { at: number }>>([]);
  useEffect(() => { setLocal([]); }, [session?.pub]);
  const messages = useMemo<LainMessage[]>(() => {
    const ids = new Set(saved.map((m) => m.id));
    return [...saved, ...local.filter((m) => !ids.has(m.id))].sort((a, b) => a.at - b.at).map(({ id, role, text }) => ({ id, role, text, photo: role === 'you' ? photoOf(id) : undefined }));
  }, [saved, local]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const remember = useCallback((role: LainMessage['role'], text: string, photo?: string) => {
    const message = { id: newId(), role, text, at: Date.now(), photo };
    setLocal((current) => [...current, message]);
    try {
      const db = getDb();
      if (photo) db.ctx.platform.kv.set(PHOTOS, message.id, photo);
      if (db.session) db.lain.addChatMessage(CHAT_ID, role, text, { id: message.id, at: message.at }).catch((failure) => console.warn('[Lain AI] could not save message', failure));
    } catch { /* database not ready: keep it in memory */ }
  }, []);
  const [draft, setDraft] = useState('');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const composerRef = useRef<TextInputHandle | null>(null);
  const [voice, setVoice] = useState<VoiceStatus>(() => (LainAi?.getVoiceStatus?.().installed ? 'ready' : 'missing'));
  const [voiceProgress, setVoiceProgress] = useState(0);
  const mouth = useRef(new MouthTrack()).current;
  mouth.driven = voice === 'ready';
  // Native callbacks need the current status synchronously.
  const statusRef = useRef(status);
  const setStatus = useCallback((next: LainStatus) => { statusRef.current = next; setStatusState(next); }, []);

  // The pending approval lives in the shared brain: the assistant panel can set it too.
  const [pending, setPending] = useState<Pending | null>(brain.pending);
  useEffect(() => brain.subscribe(() => setPending(brain.pending)), []);

  /** The system prompt for a fresh conversation, and a key that changes when its memory part does. */
  const systemPrompt = useCallback(() => {
    let db: ReturnType<typeof getDb> | null = null;
    try { db = getDb(); } catch { /* not ready */ }
    return systemPromptFor(db, settingsRef.current, modelRef.current.systemPrompt, messagesRef.current);
  }, []);

  const toolEnv = (): ToolEnv => ({ db: getDb(), settings: settingsRef.current, now: Date.now() });

  // Voice conversation: after she answers something you said, she listens again, until you go
  // quiet; while she speaks you can talk over her (native barge-in).
  const voiceMode = useRef(false);
  const setVoiceMode = useCallback((on: boolean) => {
    voiceMode.current = on;
    LainAi?.setInterruptible?.(on);
  }, []);

  const send = useCallback(async (text: string, keepKeyboard = false, spoken = false, photo?: string) => {
    const typed = text.trim();
    // A photo on its own still gets an answer; the synced chat says "[photo]" where it isn't shown.
    const prompt = typed || (photo ? 'What do you see in this photo?' : '');
    if (!prompt || !LainAi || !['ready', 'listening', 'processing'].includes(statusRef.current)) return;
    if (keepKeyboard) {
      keyboard.setVisible(true);
      requestAnimationFrame(() => composerRef.current?.focus());
    }
    setVoiceMode(spoken);
    remember('you', photo ? (typed ? `[photo] ${typed}` : '[photo]') : prompt, photo);
    setDraft('');
    setError('');
    setStatus('thinking');
    try {
      const turn = await converse(prompt, { env: toolEnv(), systemPrompt, images: photo ? [photo] : undefined });
      remember('lain', turn.answer);
      // Streamed replies were spoken while they were written; the voice reports its own state.
      if (!turn.spoken) {
        setStatus('speaking');
        await LainAi.speak(turn.answer);
      }
    } catch (failure) {
      setError(errorMessage(failure, 'Lain could not answer right now.').slice(0, 180));
      setStatus('error');
    }
  }, [keyboard, setStatus, remember, systemPrompt, setVoiceMode]);

  const answerPending = useCallback((approved: boolean) => send(approved ? 'Yes, do it.' : 'No, cancel that.'), [send]);

  useEffect(() => {
    if (!LainAi) return;
    const subs = [
      LainAi.addListener('onModelDownloadProgress', ({ downloadedBytes, totalBytes }) => {
        setProgress(totalBytes > 0 ? Math.min(100, Math.floor((downloadedBytes / totalBytes) * 100)) : 0);
      }),
      LainAi.addListener('onVoiceDownloadProgress', ({ downloadedBytes, totalBytes }) => {
        setVoiceProgress(totalBytes > 0 ? Math.min(100, Math.floor((downloadedBytes / totalBytes) * 100)) : 0);
      }),
      LainAi.addListener('onSpeechResult', ({ text }) => {
        if (text?.trim()) { setStatus('ready'); void send(text, false, true); }
        else setVoiceMode(false);
      }),
      LainAi.addListener('onSpeechError', ({ message }) => {
        // Nothing was said: the conversation is over, quietly.
        if (!message) { setVoiceMode(false); return; }
        setVoiceMode(false);
        setError(message || 'Speech recognition stopped.');
        // Damaged voice files are removed natively; offer the download again.
        if (LainAi?.getVoiceStatus && !LainAi.getVoiceStatus().installed) setVoice('missing');
      }),
      LainAi.addListener('onSpeechState', ({ state }) => {
        if (state === 'idle') {
          const current = statusRef.current;
          setStatus(current === 'speaking' || current === 'listening' ? 'ready' : current);
        } else if (state === 'listening' || state === 'processing' || state === 'speaking') setStatus(state);
      }),
      LainAi.addListener('onVoiceMouth', ({ at, step, open, shape }) => { mouth.push(at, step, open, shape); }),
      LainAi.addListener('onSpeechDone', () => {
        mouth.clear();
        setStatus('ready');
        if (voiceMode.current) setTimeout(() => { if (voiceMode.current && statusRef.current === 'ready') void LainAi?.startListening().catch(() => setVoiceMode(false)); }, 250);
      }),
      // You talked over her: she stopped; listen to you.
      LainAi.addListener('onBargeIn', () => {
        if (!voiceMode.current) return;
        setStatus('ready');
        void LainAi?.startListening().catch(() => setVoiceMode(false));
      }),
    ];
    return () => subs.forEach((sub) => sub.remove());
  }, [send, setStatus, mouth, setVoiceMode]);

  // Leaving the app ends a voice conversation (the microphone isn't used in the background).
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => { if (state !== 'active' && voiceMode.current) setVoiceMode(false); });
    return () => sub.remove();
  }, [setVoiceMode]);

  const preparing = useRef(false);
  /** Download (first time) and load the model. `quiet` skips the "connected" popup, for auto-load at launch. */
  const prepare = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    if (preparing.current) return;
    if (!LainAi) {
      setError('Expo Go cannot run the local model. From the Lain IO folder, run “npm run android” to build and install the Android version, then open Lain IO (not Expo Go).');
      setStatus('error');
      return;
    }
    preparing.current = true;
    try {
      setError('');
      const chosen = modelRef.current;
      let stored = LainAi.getModelStatus(chosen.file);
      if (!stored.downloaded) {
        setStatus('downloading');
        setProgress(0);
        stored = { ...stored, path: await LainAi.downloadModel(chosen.url, chosen.file, chosen.sha256 ?? undefined, chosen.name), downloaded: true, bytes: 0 };
        // A new published version replaces the old file: free the space (about 2.6 GB each).
        for (let v = 1; v < (chosen.version ?? 1); v++) void LainAi.deleteModel?.(`${chosen.id}-v${v}.litertlm`).catch(() => undefined);
      }
      // The stock Gemma file from before lain-000 was the only model: free its 2.6 GB.
      for (const file of RETIRED_MODEL_FILES) void LainAi.deleteModel?.(file).catch(() => undefined);
      setStatus('loading');
      if (!quiet) toast.show({ id: 'lain-model', busy: true, title: `Waking ${chosen.name}…`, detail: 'Loading the model into memory. The first time takes up to a minute.' });
      const system = systemPrompt();
      const started = Date.now();
      const loaded = await LainAi.loadModel(stored.path, system.prompt);
      brain.promptKey = system.key;
      setStatus('ready');
      if (!quiet) toast.show({ id: 'lain-model', tone: 'success', title: 'Lain is connected', detail: `${chosen.name} on the ${String(loaded.backend).toUpperCase()} in ${((Date.now() - started) / 1000).toFixed(1)} s · works offline` });
    } catch (failure) {
      console.error('[Lain AI] Model download or initialization failed', failure);
      const message = errorMessage(failure, 'The model could not be prepared.').slice(0, 180);
      setError(message);
      setStatus('error');
      if (!quiet) toast.show({ id: 'lain-model', tone: 'error', title: 'Lain couldn’t wake up', detail: message });
    } finally {
      preparing.current = false;
    }
  }, [setStatus, systemPrompt]);

  // Once the user has loaded Lain, keep her loaded: reuse an engine that is already in
  // memory, otherwise load it again quietly whenever the app opens.
  // Switching model in Settings swaps the engine (the chat history is kept).
  // With the computer connected, she's ready without the phone's model (it still loads, as the fallback).
  useEffect(() => {
    if (!LainAi) return;
    // Never interrupt a turn or her voice (the link can come and go mid-reply).
    const settle = (next: LainStatus) => { if (!ACTIVE_STATUSES.includes(statusRef.current) && statusRef.current !== 'loading' && statusRef.current !== 'downloading') setStatus(next); };
    const stored = LainAi.getModelStatus(model.file);
    if (!stored.downloaded) {
      if (stored.loadedPath) void LainAi.unloadModel();
      settle(remoteReady ? 'ready' : 'missing');
      return;
    }
    // Already in memory (the JS reloaded): its prompt is unknown, so the first message refreshes it.
    if (stored.loaded) { brain.promptKey = brain.promptKey || 'unknown'; settle('ready'); }
    else if (stored.autoLoad || stored.loadedPath) { if (remoteReady) settle('ready'); void prepare({ quiet: true }); }
    else settle(remoteReady ? 'ready' : 'downloaded');
  }, [prepare, setStatus, model.file, remoteReady]);

  const toggleListening = useCallback(async () => {
    if (!LainAi) return;
    if (statusRef.current === 'listening') { setVoiceMode(false); await LainAi.stopListening(); return; }
    if (statusRef.current === 'speaking') { setVoiceMode(false); await LainAi.stopSpeaking?.(); return; }
    if (statusRef.current !== 'ready') return;
    // Android asks here; the desktop's webview asks when listening starts.
    // Android asks here; the desktop's webview asks when listening starts (PermissionsAndroid doesn't exist there).
    const granted = Platform.OS !== 'android' || (await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO)) === PermissionsAndroid.RESULTS.GRANTED;
    if (!granted) {
      setError('Microphone permission is needed for voice chat. You can still type to Lain.');
      return;
    }
    try {
      setError('');
      await LainAi.startListening();
    } catch (failure) {
      setError(errorMessage(failure, 'On-device speech recognition is unavailable.'));
    }
  }, [setVoiceMode]);

  const downloadVoice = useCallback(async () => {
    if (!LainAi || voice === 'ready') return;
    if (!LainAi.downloadVoice) { setError('Rebuild the app (npm run android) to add Lain’s voice.'); return; }
    setVoice('downloading');
    setVoiceProgress(0);
    try {
      await LainAi.downloadVoice(LAIN_VOICE_URL);
      setVoice('ready');
    } catch (failure) {
      setVoice('missing');
      setError(errorMessage(failure, 'Lain’s voice could not be downloaded.').slice(0, 180));
    }
  }, [voice]);

  // After a JS reload mid-install, show the install that is still running and wait for it.
  useEffect(() => {
    if (LainAi?.getVoiceStatus?.().installing) void downloadVoice();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Optional calls: a JS bundle newer than the installed native build must not crash the app.
  const setVoiceEffect = useCallback((effect: VoiceEffect) => { LainAi?.setVoiceEffect?.(effect); }, []);

  const catchUp = useCallback(() => send('What did I miss in the Wired?'), [send]);
  const brief = useCallback(() => send('Brief me: my morning brief.'), [send]);

  // ---- Lain as the phone's assistant (docs/PLAN-assistant.md §2) ----
  // lainio://assist   long-press power/home (LainAssistActivity): open Lain, listening
  // lainio://brief    the morning brief notification
  // lainio://reminder a reminder notification
  // lainio://lain     the assistant panel's "Open Lain IO", the widget
  // The model may still be loading (a cold start), so the action waits until she's ready.
  const queued = useRef<'listen' | 'brief' | null>(null);
  const runQueued = useCallback(() => {
    const action = queued.current;
    if (!action || statusRef.current !== 'ready') return;
    queued.current = null;
    nav.go('lain');
    if (action === 'listen') void toggleListening();
    else void brief();
  }, [nav, toggleListening, brief]);
  useEffect(() => {
    const handle = (url: string | null | undefined) => {
      if (!url?.startsWith('lainio://')) return;
      const what = url.slice('lainio://'.length).split(/[/?]/)[0];
      if (what !== 'assist' && what !== 'brief' && what !== 'reminder' && what !== 'lain') return;
      nav.go('lain');
      if (what === 'reminder' || what === 'lain') return;
      queued.current = what === 'assist' ? 'listen' : 'brief';
      if (statusRef.current === 'downloaded') void prepare({ quiet: true });
      runQueued();
    };
    void Linking.getInitialURL().then(handle);
    const sub = Linking.addEventListener('url', ({ url }) => handle(url));
    return () => sub.remove();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (status === 'ready' && session) runQueued(); }, [status, session, runQueued]);

  // Reminders and the morning brief are scheduled on this phone from the synced settings.
  const reminders = useLainReminders();
  const [remindersSettled, setRemindersSettled] = useState(false);
  useEffect(() => {
    setRemindersSettled(false);
    if (!session) return;
    const timer = setTimeout(() => setRemindersSettled(true), 8000);
    return () => clearTimeout(timer);
  }, [session?.pub]);
  useEffect(() => {
    if (!session) return;
    syncReminders(reminders, { cancel: remindersSettled });
    const old = reminders.filter((r) => !r.repeat && r.at < Date.now() - REMINDER_KEEP_MS);
    if (remindersSettled) for (const r of old) void getDb().lain.deleteReminder(r.id).catch(() => {});
  }, [session, reminders, remindersSettled]);
  useEffect(() => { if (session) syncBrief(settings?.morningBrief); }, [session, settings?.morningBrief]);

  // Lain outside the app (docs/PLAN-3d-widget.md): the panel and widget show the same
  // Lain as this tab, in this theme, and answer with this model's persona when the app is closed.
  useEffect(() => { LainAi?.setAppActivity?.(status); }, [status]);
  useEffect(() => { LainAi?.setBasePrompt?.(model.systemPrompt); }, [model.systemPrompt]);
  const appTheme = settings?.appTheme;
  const themeId = isThemeId(appTheme) ? appTheme : 'wired';
  const lainStyle = 'vaporwave';
  useEffect(() => {
    const p = THEMES[themeId].palette;
    LainAi?.setAvatarLook?.({ clear: p.panelDeep, pink: p.pink, cyan: p.cyan, line: p.line, lineStrong: p.lineStrong, ink: p.ink, muted: p.muted, panel: p.panel, style: lainStyle });
  }, [themeId, lainStyle]);

  // Asked again whenever the model (re)loads: a text-only file can't be shown photos.
  const canSeePhotos = useMemo(() => { try { return status === 'ready' && Boolean(LainAi?.canSeePhotos?.()); } catch { return false; } }, [status]);

  const value = useMemo<LainState>(() => ({
    available: Boolean(LainAi), model, status, messages, error, progress, draft, setDraft, composerRef, send, catchUp, brief, pending, answerPending, prepare, toggleListening, canSeePhotos,
    voice, voiceProgress, downloadVoice, setVoiceEffect, mouth,
  }), [model, status, messages, error, progress, draft, send, catchUp, brief, pending, answerPending, prepare, toggleListening, canSeePhotos, voice, voiceProgress, downloadVoice, setVoiceEffect, mouth]);
  return <LainContext.Provider value={value}>{children}</LainContext.Provider>;
}

export function useLain(): LainState {
  const lain = useContext(LainContext);
  if (!lain) throw new Error('useLain must be used inside <LainProvider>.');
  return lain;
}
