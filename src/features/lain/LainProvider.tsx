// On-device Lain: Gemma 4 E2B through the native lain-ai module (download, load,
// generate, speech in/out). Lives above the screens so the loaded model and the
// conversation survive switching tabs. The conversation is saved in the signed-in
// user's Gun graph (encrypted, ~pub/lain/chats/main, persisted on the device with
// radisk), so it survives restarts.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { Alert, Linking, PermissionsAndroid, TextInput } from 'react-native';

type TextInputHandle = ComponentRef<typeof TextInput>;
import { LAIN_VOICE_URL, LainAi, isInstalled, resolveModel, type LainModel, type VoiceEffect } from '../../../modules/lain-ai/src';
import { useKeyboard } from '../../app/keyboard';
import { useNavigation } from '../../app/navigation';
import { getDb, newId, type Settings } from '../../db/native';
import { useLainChat, useLainReminders, useSession, useSettings } from '../../db/hooks';
import { errorMessage } from '../../lib/alerts';
import { resolvePending, runTurn, type Pending, type Turn } from './assistant/agent';
import { buildBrief, composeSystemPrompt, memoryFacts, wantsBrief } from './assistant/context';
import { REMINDER_KEEP_MS, syncBrief, syncReminders } from './assistant/notices';
import { readApproval } from './assistant/protocol';
import { TOOLS, type ToolEnv } from './assistant/tools';
import { nowLine } from './assistant/when';
import { buildDigest, markCaughtUp, wantsCatchUp } from './digest';
import { useModels } from './modelCatalog';
import { MouthTrack } from './mouth';

export type LainStatus = 'missing' | 'downloaded' | 'downloading' | 'loading' | 'ready' | 'thinking' | 'listening' | 'processing' | 'speaking' | 'error';
/** Lain's own neural voice: not downloaded yet, downloading, or installed. */
export type VoiceStatus = 'missing' | 'downloading' | 'ready';
export type LainMessage = { id: string; role: 'you' | 'lain'; text: string };

type LainState = {
  /** False in Expo Go / without the native module. */
  available: boolean;
  /** The model chosen in Settings (falls back to stock Gemma until the fine-tune is published). */
  model: LainModel;
  status: LainStatus;
  messages: LainMessage[];
  error: string;
  /** Model download progress, 0–100. */
  progress: number;
  draft: string;
  setDraft: (text: string) => void;
  composerRef: React.RefObject<TextInputHandle | null>;
  send: (text: string, keepKeyboard?: boolean) => Promise<void>;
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

/** Lain has one continuous conversation per account. */
const CHAT_ID = 'main';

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
  const saved = useLainChat(session ? CHAT_ID : null);
  // Messages not yet seen back from Gun (just sent, or signed out). Dropped once saved.
  const [local, setLocal] = useState<Array<LainMessage & { at: number }>>([]);
  useEffect(() => { setLocal([]); }, [session?.pub]);
  const messages = useMemo<LainMessage[]>(() => {
    const ids = new Set(saved.map((m) => m.id));
    return [...saved, ...local.filter((m) => !ids.has(m.id))].sort((a, b) => a.at - b.at).map(({ id, role, text }) => ({ id, role, text }));
  }, [saved, local]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const remember = useCallback((role: LainMessage['role'], text: string) => {
    const message = { id: newId(), role, text, at: Date.now() };
    setLocal((current) => [...current, message]);
    try {
      const db = getDb();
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

  const [pending, setPendingState] = useState<Pending | null>(null);
  const pendingRef = useRef<Pending | null>(null);
  const setPending = useCallback((next: Pending | null) => { pendingRef.current = next; setPendingState(next); }, []);

  /** The system prompt for a fresh conversation, and a key that changes when its memory part does. */
  const systemPrompt = useCallback(() => {
    let db: ReturnType<typeof getDb> | null = null;
    try { db = getDb(); } catch { /* not ready */ }
    const facts = db ? memoryFacts(db, settingsRef.current.lainMemory !== false) : [];
    const username = db?.session?.username;
    return {
      prompt: composeSystemPrompt(modelRef.current.systemPrompt, { facts, recent: messagesRef.current, username }),
      key: JSON.stringify([modelRef.current.id, username ?? '', facts]),
    };
  }, []);
  /** Which memory the loaded conversation was started with. */
  const promptKey = useRef('');

  const toolEnv = (): ToolEnv => ({ db: getDb(), settings: settingsRef.current, now: Date.now() });

  /** Runs one exchange and shows and speaks the result. */
  const respond = useCallback(async (work: () => Promise<Turn>, onDone?: () => void) => {
    const turn = await work();
    onDone?.();
    setPending(turn.pending ?? null);
    remember('lain', turn.answer);
    setStatus('speaking');
    await LainAi!.speak(turn.answer);
  }, [remember, setPending, setStatus]);

  const send = useCallback(async (text: string, keepKeyboard = false) => {
    const prompt = text.trim();
    if (!prompt || !LainAi || !['ready', 'listening', 'processing'].includes(statusRef.current)) return;
    if (keepKeyboard) {
      keyboard.setVisible(true);
      requestAnimationFrame(() => composerRef.current?.focus());
    }
    remember('you', prompt);
    setDraft('');
    setError('');
    setStatus('thinking');
    const generate = (p: string) => LainAi!.generate(p);
    try {
      // Waiting on "Post this?": a yes or no answers it; anything else drops it.
      const waiting = pendingRef.current;
      let note = '';
      if (waiting) {
        const approved = readApproval(prompt);
        if (approved !== null) { await respond(() => resolvePending(generate, waiting, approved, toolEnv(), TOOLS)); return; }
        setPending(null);
        note = `(The user didn't answer your question, so ${waiting.call.tool} did not run.)\n`;
      } else {
        // Memory changed since this conversation started: start a fresh one that includes it
        // (and the last few exchanges, so nothing feels forgotten).
        const next = systemPrompt();
        if (promptKey.current && next.key !== promptKey.current && LainAi.resetConversation) {
          await LainAi.resetConversation(next.prompt);
          promptKey.current = next.key;
        }
      }
      let modelPrompt = `${nowLine()}\n${note}${prompt}`;
      let caughtUpAt = 0;
      if (wantsBrief(prompt) && getDb().session) {
        caughtUpAt = Date.now();
        modelPrompt = `${nowLine()}\n${await buildBrief(toolEnv())}`;
      } else if (wantsCatchUp(prompt)) {
        // She reads the Wired first; the model gets the posts, the chat shows only your question.
        caughtUpAt = Date.now();
        const digest = await buildDigest();
        if (!digest.prompt) {
          const quiet = 'The Wired was quiet while you were away. No new signals… just the hum.';
          remember('lain', quiet);
          markCaughtUp(getDb(), caughtUpAt);
          setStatus('speaking');
          await LainAi.speak(quiet);
          return;
        }
        modelPrompt = `${nowLine()}\n${digest.prompt}`;
      }
      await respond(async () => {
        const turn = await runTurn(generate, modelPrompt, toolEnv(), TOOLS);
        if (!turn.answer) throw new Error('Lain returned an empty response. Try a shorter message.');
        return turn;
      }, () => { if (caughtUpAt) markCaughtUp(getDb(), caughtUpAt); });
    } catch (failure) {
      setError(errorMessage(failure, 'Lain could not answer right now.').slice(0, 180));
      setStatus('error');
    }
  }, [keyboard, setStatus, remember, respond, setPending, systemPrompt]);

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
      LainAi.addListener('onSpeechResult', ({ text }) => { if (text?.trim()) { setStatus('ready'); void send(text); } }),
      LainAi.addListener('onSpeechError', ({ message }) => {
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
      LainAi.addListener('onSpeechDone', () => { mouth.clear(); setStatus('ready'); }),
    ];
    return () => subs.forEach((sub) => sub.remove());
  }, [send, setStatus, mouth]);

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
      setStatus('loading');
      const system = systemPrompt();
      const loaded = await LainAi.loadModel(stored.path, system.prompt);
      promptKey.current = system.key;
      setStatus('ready');
      if (!quiet) Alert.alert('Lain is connected', `${chosen.name} is ready on the ${loaded.backend}. You can chat offline.`);
    } catch (failure) {
      console.error('[Lain AI] Model download or initialization failed', failure);
      setError(errorMessage(failure, 'The model could not be prepared.').slice(0, 180));
      setStatus('error');
    } finally {
      preparing.current = false;
    }
  }, [setStatus, systemPrompt]);

  // Once the user has loaded Lain, keep her loaded: reuse an engine that is already in
  // memory, otherwise load it again quietly whenever the app opens.
  // Switching model in Settings swaps the engine (the chat history is kept).
  useEffect(() => {
    if (!LainAi) return;
    const stored = LainAi.getModelStatus(model.file);
    if (!stored.downloaded) {
      if (stored.loadedPath) void LainAi.unloadModel();
      setStatus('missing');
      return;
    }
    // Already in memory (the JS reloaded): its prompt is unknown, so the first message refreshes it.
    if (stored.loaded) { promptKey.current = 'unknown'; setStatus('ready'); }
    else if (stored.autoLoad || stored.loadedPath) void prepare({ quiet: true });
    else setStatus('downloaded');
  }, [prepare, setStatus, model.file]);

  const toggleListening = useCallback(async () => {
    if (!LainAi) return;
    if (statusRef.current === 'listening') { await LainAi.stopListening(); return; }
    if (statusRef.current === 'speaking') { await LainAi.stopSpeaking?.(); return; }
    if (statusRef.current !== 'ready') return;
    const permission = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
    if (permission !== PermissionsAndroid.RESULTS.GRANTED) {
      setError('Microphone permission is needed for voice chat. You can still type to Lain.');
      return;
    }
    try {
      setError('');
      await LainAi.startListening();
    } catch (failure) {
      setError(errorMessage(failure, 'On-device speech recognition is unavailable.'));
    }
  }, []);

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
      if (what !== 'assist' && what !== 'brief' && what !== 'reminder') return;
      nav.go('lain');
      if (what === 'reminder') return;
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
    const old = reminders.filter((r) => r.at < Date.now() - REMINDER_KEEP_MS);
    if (remindersSettled) for (const r of old) void getDb().lain.deleteReminder(r.id).catch(() => {});
  }, [session, reminders, remindersSettled]);
  useEffect(() => { if (session) syncBrief(settings?.morningBrief); }, [session, settings?.morningBrief]);

  const value = useMemo<LainState>(() => ({
    available: Boolean(LainAi), model, status, messages, error, progress, draft, setDraft, composerRef, send, catchUp, brief, pending, answerPending, prepare, toggleListening,
    voice, voiceProgress, downloadVoice, setVoiceEffect, mouth,
  }), [model, status, messages, error, progress, draft, send, catchUp, brief, pending, answerPending, prepare, toggleListening, voice, voiceProgress, downloadVoice, setVoiceEffect, mouth]);
  return <LainContext.Provider value={value}>{children}</LainContext.Provider>;
}

export function useLain(): LainState {
  const lain = useContext(LainContext);
  if (!lain) throw new Error('useLain must be used inside <LainProvider>.');
  return lain;
}
