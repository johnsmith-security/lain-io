// LainAi on the desktop (docs/PLAN-desktop.md §3): the same interface as the phone's native module
// (index.ts), so the Lain tab, the brain and the tools run unchanged. Behind it:
//   - the model: lain-server on this computer, running llama.cpp (Gemma 4 26B-A4B on a 24 GB Mac)
//   - her voice: the phone's voice (Kokoro + Wired FX) made by lain-server (server/voice.ts) and
//     played here, sentence by sentence as replies stream in, with lip sync
//   - listening: the webview's speech recognition, when the system provides it
//   - desktop extras: web search (DuckDuckGo), plugins (MCP), the model download
// Phone-only functions (timers, calls, notifications…) are left out, so those tools are hidden.
import { SERVER_URL, server, serverToken } from '../../../src/desktop/bridge';
import type { LainAi as NativeLainAi } from './index';
import { MODELS, STOCK_PROMPT, resolveModel as resolvePhoneModel, type LainModel, type ModelOptions } from './models';

export * from './models';
export type { CalendarEvent, VoiceMouth, ModelDownloadProgress, VoiceEffect, NativeSpeechState, AvatarLook, SurfaceStatus } from './index';
/** lain-server downloads the voice itself; kept for the shared interface. */
export const LAIN_VOICE_URL = 'desktop';

type Listener = (event: any) => void;
const listeners = new Map<string, Set<Listener>>();
function emit(name: string, event: unknown) { listeners.get(name)?.forEach((l) => { try { l(event); } catch (e) { console.warn(e); } }); }

/** The conversation lain-server keeps for this window's Lain tab. */
const CONVERSATION = 'desktop-app';

type Health = {
  ok: boolean;
  model: { name: string; state: string; download: { got: number; total: number } | null };
  voice?: { installed: boolean; installing: boolean; download: { got: number; total: number } | null; error: string };
};

/** lain-server's model state, read synchronously (the app asks at start, before rendering). */
function health(): Health | null {
  try {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', `${SERVER_URL}/lain/health`, false);
    xhr.send();
    return xhr.status === 200 ? JSON.parse(xhr.responseText) : null;
  } catch { return null; }
}

// ---------------- voice (lain-server makes it, this window plays it) ----------------

type VoiceChunk = { rate: number; pcm: string; mouth?: { step: number; open: string; shape: string } };

let wiredVoice = true;
let audio: AudioContext | null = null;
function audioContext(): AudioContext {
  if (!audio) {
    audio = new AudioContext({ latencyHint: 'interactive' });
    console.info(`[voice] audio output opened: ${audio.state}, ${audio.sampleRate} Hz`);
    audio.onstatechange = () => console.info(`[voice] audio output ${audio?.state}`);
  }
  if (audio.state === 'suspended') void audio.resume().catch((e) => console.warn('[voice] audio output could not start:', e));
  return audio;
}
// WebKit may only start audio from a click or key press: open (or wake) the output on each one,
// so it's running by the time her reply arrives.
if (typeof window !== 'undefined') {
  const wake = () => { audioContext(); };
  window.addEventListener('pointerdown', wake, true);
  window.addEventListener('keydown', wake, true);
}

let generation = 0;
const playing = new Set<AudioBufferSourceNode>();

function pcmOf(b64: string): Float32Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Float32Array(bytes.buffer, 0, bytes.length >> 2);
}

/** One spoken reply, sentence by sentence; `finish` when no more text is coming. */
function speechStream() {
  const id = ++generation;
  const stream = `app-${id}-${Date.now()}`;
  const live = () => id === generation;
  let chain: Promise<void> = Promise.resolve();
  let opened = false;
  let started = false;
  let nextAt = 0;
  let lastEnd: Promise<void> = Promise.resolve();
  const done = () => {
    if (!live()) return;
    emit('onSpeechDone', { done: true });
    emit('onSpeechState', { state: 'idle' });
  };
  const play = (chunk: VoiceChunk) => {
    if (!live() || !chunk.pcm) return;
    const ctx = audioContext();
    const samples = pcmOf(chunk.pcm);
    const buffer = ctx.createBuffer(1, samples.length, chunk.rate);
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    // Back to back with what's queued; a little headroom when starting from silence.
    const at = Math.max(ctx.currentTime + 0.06, nextAt);
    console.info(`[voice] playing ${buffer.duration.toFixed(2)} s at ${chunk.rate} Hz (output ${ctx.state}, t=${ctx.currentTime.toFixed(2)})`);
    nextAt = at + buffer.duration;
    source.start(at);
    playing.add(source);
    lastEnd = new Promise((resolve) => { source.onended = () => { playing.delete(source); resolve(); }; });
    // When this chunk is actually heard, on the wall clock the avatar uses.
    const heardAt = Date.now() + (at - ctx.currentTime + (ctx.outputLatency || ctx.baseLatency || 0)) * 1000;
    if (!started) {
      started = true;
      setTimeout(() => { if (live()) emit('onSpeechState', { state: 'speaking' }); }, Math.max(0, heardAt - Date.now()));
    }
    if (chunk.mouth) emit('onVoiceMouth', { at: heardAt, step: chunk.mouth.step, open: chunk.mouth.open, shape: chunk.mouth.shape });
  };
  // In order: the Wired texture is one continuous sound, so parts are made one after another.
  const step = (body: Record<string, unknown>) => {
    chain = chain.then(async () => {
      if (!live()) return;
      try {
        play(await server<VoiceChunk>('/lain/voice/say', { stream, wired: wiredVoice, ...body }));
      } catch (error) {
        console.warn('[voice] could not make her voice:', error);
        if (!live()) return;
        generation++;
        emit('onSpeechError', { message: `Lain’s voice failed: ${(error as Error).message}` });
        emit('onSpeechState', { state: 'idle' });
      }
    });
  };
  return {
    append(text: string) {
      if (!text.trim() || !live()) return;
      console.info(`[voice] say: ${text.trim().slice(0, 60)}`);
      if (!opened) { opened = true; void audioContext(); step({ part: 'open' }); }
      step({ text });
    },
    finish() {
      if (!opened) { done(); return; }
      step({ part: 'close' });
      chain = chain.then(() => lastEnd).then(done);
    },
  };
}

function stopAudio() {
  generation++;
  for (const source of playing) { try { source.stop(); } catch { /* already stopped */ } }
  playing.clear();
}

// ---------------- listening (speech recognition, where the system has it) ----------------

type Recognition = { start(): void; stop(): void; abort(): void; lang: string; interimResults: boolean; continuous: boolean; onresult: ((e: any) => void) | null; onerror: ((e: any) => void) | null; onend: (() => void) | null; onstart: (() => void) | null };
const RecognitionCtor = (globalThis as any).SpeechRecognition ?? (globalThis as any).webkitSpeechRecognition;
let recognition: Recognition | null = null;

// ---------------- the model ----------------

/** Reads lain-server's event stream; calls `onDelta` per piece; resolves with the whole reply. */
async function streamReply(body: Record<string, unknown>, onDelta: (d: string) => void): Promise<string> {
  const res = await fetch(`${SERVER_URL}/lain/generate/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${await serverToken()}` },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) throw new Error(`lain-server answered ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const line = buffer.slice(0, cut).replace(/^data:\s*/, '');
      buffer = buffer.slice(cut + 2);
      if (!line) continue;
      const event = JSON.parse(line) as { delta?: string; done?: boolean; text?: string; error?: string };
      if (event.error) throw new Error(event.error);
      if (event.delta) { text += event.delta; onDelta(event.delta); }
      if (event.done) return (event.text ?? text).trim();
    }
  }
  return text.trim();
}

const TOOL_START = /^\s*(CALL\b|\{|```|\[|[a-z_]{2,30}\s*[({]|print\()/i;
const SENTENCE_END = /[.!?…]+["'”’)]*(?=\s)|\n+/;

let basePrompt: string | null = null;

const desktop = {
  /** True: this is the desktop build (lain-server behind it). */
  desktop: true as const,

  getModelStatus(_fileName?: string) {
    const h = health();
    const state = h?.model.state ?? 'missing';
    return {
      downloaded: state !== 'missing' && state !== 'downloading', path: 'desktop', bytes: 0,
      loaded: state === 'ready', loadedPath: state === 'ready' ? 'desktop' : null,
      backend: 'GPU' as const, autoLoad: true,
    };
  },
  /** Downloads this computer's model through lain-server and reports progress like the phone. */
  async downloadModel(): Promise<string> {
    await server('/lain/model/download', {});
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      const h = health();
      const d = h?.model.download;
      if (d) emit('onModelDownloadProgress', { downloadedBytes: d.got, totalBytes: d.total });
      if (h && h.model.state !== 'missing' && h.model.state !== 'downloading' && !d) return 'desktop';
    }
  },
  async deleteModel(): Promise<boolean> { return false; },
  async loadModel(_path: string, systemPrompt?: string) {
    await server('/lain/model/load', {});
    await server('/lain/reset', { conversation: CONVERSATION, system: systemPrompt ?? '' });
    return { ready: true, backend: 'GPU' as const };
  },
  async generate(prompt: string): Promise<string> {
    return (await server<{ text: string }>('/lain/generate', { conversation: CONVERSATION, prompt })).text;
  },
  /** Speaks plain-talk replies sentence by sentence as they stream in (tool calls stay silent). */
  async generateStream(prompt: string, speak: boolean): Promise<{ text: string; spoken: boolean }> {
    let full = '';
    let said = 0;
    let mode = speak ? 0 : -1; // 0 undecided, 1 speaking, -1 silent
    let voiceOut: ReturnType<typeof speechStream> | null = null;
    console.info(`[voice] reply streaming, speak=${speak}`);
    const feed = (final: boolean) => {
      if (mode === 0) {
        const head = full.trimStart();
        if (TOOL_START.test(head) || /^\s*\[?\s*context\b/i.test(head)) mode = -1;
        else if (head.length >= 12 || (final && head)) { mode = 1; voiceOut = speechStream(); }
      }
      if (mode !== 1) return;
      for (;;) {
        const rest = full.slice(said);
        const end = SENTENCE_END.exec(rest);
        const cut = end ? end.index + end[0].length : final ? rest.length : -1;
        if (cut < 0) return;
        const sentence = rest.slice(0, cut);
        said += cut;
        if (/CALL|\{/.test(sentence)) { mode = -1; return; }
        if (sentence.trim()) { voiceOut!.append(sentence); emit('onReplyText', { text: full.slice(0, said).trim() }); }
        if (final && said >= full.length) return;
      }
    };
    try {
      const text = await streamReply({ conversation: CONVERSATION, prompt }, (d) => { full += d; feed(false); });
      full = text;
      feed(true);
      return { text, spoken: Boolean(voiceOut) && mode !== 0 };
    } finally {
      (voiceOut as ReturnType<typeof speechStream> | null)?.finish();
    }
  },
  async resetConversation(systemPrompt: string) { await server('/lain/reset', { conversation: CONVERSATION, system: systemPrompt }); return true; },
  async unloadModel() { await server('/lain/model/stop', {}); return true; },

  getVoiceStatus() {
    const v = health()?.voice;
    return { installed: Boolean(v?.installed), installing: Boolean(v?.installing), effect: wiredVoice ? 'wired' as const : 'clean' as const };
  },
  /** lain-server downloads her voice (about 100 MB); progress is reported like the phone's. */
  async downloadVoice(_url?: string) {
    await server('/lain/voice/download', {});
    for (;;) {
      await new Promise((r) => setTimeout(r, 700));
      const v = health()?.voice;
      if (!v) continue;
      if (v.download) emit('onVoiceDownloadProgress', { downloadedBytes: v.download.got, totalBytes: v.download.total });
      if (v.installed) return true;
      if (!v.installing) throw new Error(v.error || 'The voice download stopped.');
    }
  },
  setVoiceEffect(effect: 'wired' | 'clean') { wiredVoice = effect !== 'clean'; return true; },
  async speak(text: string) { console.info(`[voice] speak (${text.length} chars)`); const s = speechStream(); s.append(text); s.finish(); return true; },
  async stopSpeaking() { stopAudio(); emit('onSpeechDone', { done: true }); emit('onSpeechState', { state: 'idle' }); return true; },
  async startListening() {
    if (!RecognitionCtor) throw new Error('Talking to Lain on this computer comes in a later update. You can type to her.');
    stopAudio();
    recognition?.abort();
    const r: Recognition = new RecognitionCtor();
    r.lang = navigator.language || 'en-US';
    r.interimResults = true;
    r.continuous = false;
    let final = '';
    r.onstart = () => emit('onSpeechState', { state: 'listening' });
    r.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) final += t; else interim += t;
      }
      if (interim) emit('onSpeechPartial', { text: interim });
    };
    r.onerror = (e) => emit('onSpeechError', { message: e.error === 'no-speech' ? '' : `Listening stopped (${e.error}).` });
    r.onend = () => { emit('onSpeechResult', { text: final.trim() }); emit('onSpeechState', { state: 'idle' }); recognition = null; };
    recognition = r;
    r.start();
    return true;
  },
  async stopListening() { recognition?.stop(); return true; },

  // Shared with the phone build, where they mean something; harmless here.
  setAppActivity() { return true; },
  setBasePrompt(prompt: string) { basePrompt = prompt; return true; },
  getBasePrompt() { return basePrompt; },
  setAvatarLook() { return true; },
  hasAvatarView() { return false; },
  coreAttach() { return true; },
  setInterruptible() { return true; },
  statusBarHeight() { return 0; },
  getAssistantStatus() { return { isDefault: false, canNotify: typeof Notification !== 'undefined' && Notification.permission === 'granted' }; },

  // ---------------- desktop extras ----------------

  /** This computer: model, own relay (addresses your phones can use), plugins. */
  desktopStatus: () => server<DesktopStatus>('/lain/status'),
  downloadDesktopModel: (id?: string) => server('/lain/model/download', { id }),
  /** Your phones using this computer's model: serving on/off, block or forget a phone. */
  setLink: (options: { enabled?: boolean; relay?: boolean; device?: string; blocked?: boolean; forget?: boolean }) => server<LinkStatus>('/lain/link', options),
  /** DuckDuckGo (Instant Answers): short answers and related links. */
  webSearch: (query: string) => server<WebSearch>(`/lain/search?q=${encodeURIComponent(query)}&max=5`),
  plugins: () => server<DesktopPlugin[]>('/lain/plugins'),
  savePlugin: (plugin: Partial<DesktopPlugin>) => server<DesktopPlugin>('/lain/plugins', plugin),
  removePlugin: (id: string) => server<DesktopPlugin[]>('/lain/plugins/remove', { id }),
  pluginTools: () => server<PluginTool[]>('/lain/tools'),
  callPluginTool: (name: string, args: Record<string, unknown>, approved: boolean) => server<{ result?: unknown; error?: string }>('/lain/tools/call', { name, args, approved }),

  addListener(event: string, listener: Listener) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(listener);
    return { remove: () => { listeners.get(event)?.delete(listener); } };
  },
};

export type WebSearch = { query: string; answer?: string; source?: string; results: Array<{ title: string; url: string; snippet: string }> };
export type PluginTool = { name: string; plugin: string; tool: string; description: string; inputSchema: { properties?: Record<string, { type?: string; description?: string }>; required?: string[] } | null; permission: 'ask' | 'allow' | 'off' };
export type DesktopPlugin = {
  id: string; name: string; enabled: boolean; command?: string; args?: string[]; env?: Record<string, string>;
  url?: string; headers?: Record<string, string>; permissions?: Record<string, 'ask' | 'allow' | 'off'>;
  connected?: boolean; error?: string; tools?: PluginTool[];
};
export type DesktopStatus = {
  model: { id: string; name: string; state: string; error: string; download: { got: number; total: number } | null; ramGb: number; catalog: Array<{ id: string; name: string; sizeGb: number; downloaded: boolean; fits: boolean }> };
  relay: { port: number; peers: string[]; addresses: string[] };
  plugins: Array<{ id: string; name: string; enabled: boolean; connected: boolean; error?: string; tools: number }>;
  link: LinkStatus;
  dataDir: string;
};
export type LinkStatus = {
  id: string; name: string; port: number; enabled: boolean;
  /** Someone is signed in, so phones of that account can connect. */
  ready: boolean;
  /** Reachable from anywhere through the relay (lain-relay's LinkRoom). */
  relay: { enabled: boolean; available: boolean; state: 'off' | 'connecting' | 'connected' | 'error'; host: string };
  devices: Array<{ id: string; name: string; firstSeen: number; lastSeen: number; blocked?: boolean; connected: boolean; via?: 'wifi' | 'relay' }>;
};

export const LainAi = desktop as unknown as NonNullable<typeof NativeLainAi> & typeof desktop;

/** On desktop every model id runs as this computer's model (with the stock persona prompt). */
export function resolveModel(_id: string | undefined | null, _options: ModelOptions = {}): LainModel {
  const name = health()?.model.name ?? 'this computer';
  return { ...MODELS['lain-000'], systemPrompt: STOCK_PROMPT, version: undefined, manifestUrl: undefined, name: `${name} · this computer`, tag: 'ON THIS COMPUTER', detail: 'Runs on this computer with llama.cpp, private and offline.', file: 'desktop' };
}
void resolvePhoneModel;

export const isInstalled = (_model: LainModel): boolean => true;
