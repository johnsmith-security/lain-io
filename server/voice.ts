// Lain's voice on the desktop: the phone's voice (Kokoro-82M int8 through sherpa-onnx, speaker 1
// lifted two semitones, the Wired texture), generated here and played by the app's window.
// The webview's own speech (macOS speechSynthesis in WKWebView) stays silent inside Tauri, and
// sounded nothing like her anyway.
//
// The app opens a stream per reply and sends it sentence by sentence (POST /lain/voice/say); each
// answer is Float32 PCM at the pitch-lifted rate plus the lip-sync track for that sentence.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, log } from './config';
import { MOUTH_FRAMES_PER_SECOND, WiredFx, mouthShape, mouthTrack, speakableText } from './voiceFx';

/** The phone's voice archive (modules/lain-ai/src/index.ts LAIN_VOICE_URL). */
export const VOICE_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-en-v0_19.tar.bz2';
const VOICE_DIR = path.join(DATA_DIR, 'voice');
const READY = path.join(VOICE_DIR, '.ready');

// Same as LainVoice.kt: speaker 1 (af_bella), generated slower and played faster by the same
// factor (pitch + formants up 2 semitones, pace unchanged), a little slower than normal speech.
const LAIN_SPEAKER = 1;
const PITCH_SEMITONES = 2.0;
const LAIN_TEMPO = 0.92;
const PITCH_FACTOR = 2 ** (PITCH_SEMITONES / 12);
const LAIN_SPEED = LAIN_TEMPO / PITCH_FACTOR;
const SENTENCE_PAUSE_MS = 320;

// ---------------- the engine (its own process) ----------------
//
// sherpa-onnx runs in a child process: its synchronous calls take about a second per sentence and
// would freeze this server (relay, streamed replies), and its async calls crash Bun's compiled
// binary. The child is this same program started with LAIN_VOICE_WORKER=1 (see runVoiceWorker),
// speaking newline-delimited JSON over stdin/stdout. A crash there only costs one sentence.

type Addon = {
  createOfflineTts(config: unknown): unknown;
  getOfflineTtsSampleRate(handle: unknown): number;
  offlineTtsGenerate(handle: unknown, req: { text: string; sid: number; speed: number }): { samples: Float32Array; sampleRate: number };
};

/**
 * sherpa-onnx.node with its dylibs beside it (it finds them through @loader_path). Releases ship
 * them in the app's Resources/sherpa; development uses node_modules.
 */
function loadAddon(): Addon {
  const triple = `${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;
  const exeDir = path.dirname(process.execPath);
  const candidates = [
    process.env.LAIN_SHERPA_DIR,
    path.join(exeDir, '..', 'Resources', 'sherpa'), // macOS .app
    path.join(exeDir, 'sherpa'), // Windows / Linux next to the binary
    path.join(__dirname, '..', 'node_modules', `sherpa-onnx-${triple}`),
    path.join(process.cwd(), 'node_modules', `sherpa-onnx-${triple}`),
  ].filter((d): d is string => Boolean(d));
  const dir = candidates.find((d) => fs.existsSync(path.join(d, 'sherpa-onnx.node')));
  if (!dir) throw new Error(`the voice engine (sherpa-onnx) is missing; looked in ${candidates.join(', ')}`);
  const mod = { exports: {} as Addon };
  process.dlopen(mod, path.join(dir, 'sherpa-onnx.node'));
  return mod.exports;
}

/** The child's main loop: {id, text} in, {id, rate, pcm} or {id, error} out. Logs go to stderr. */
export function runVoiceWorker() {
  let engine: { addon: Addon; handle: unknown; rate: number } | null = null;
  const load = () => {
    if (engine) return engine;
    const addon = loadAddon();
    const t0 = Date.now();
    const handle = addon.createOfflineTts({
      model: {
        kokoro: {
          model: path.join(VOICE_DIR, 'model.int8.onnx'),
          voices: path.join(VOICE_DIR, 'voices.bin'),
          tokens: path.join(VOICE_DIR, 'tokens.txt'),
          dataDir: path.join(VOICE_DIR, 'espeak-ng-data'),
        },
        numThreads: 4,
        provider: 'cpu',
        debug: 0,
      },
      maxNumSentences: 1,
    });
    engine = { addon, handle, rate: addon.getOfflineTtsSampleRate(handle) };
    process.stderr.write(`voice loaded in ${Date.now() - t0} ms (${engine.rate} Hz)\n`);
    return engine;
  };
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (data: string) => {
    buffer += data;
    let cut: number;
    while ((cut = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 1);
      if (!line.trim()) continue;
      let id = 0;
      try {
        const req = JSON.parse(line) as { id: number; text?: string };
        id = req.id;
        const e = load();
        if (!req.text) { process.stdout.write(`${JSON.stringify({ id, rate: e.rate, pcm: '' })}\n`); continue; }
        const audio = e.addon.offlineTtsGenerate(e.handle, { text: req.text, sid: LAIN_SPEAKER, speed: LAIN_SPEED });
        process.stdout.write(`${JSON.stringify({ id, rate: audio.sampleRate, pcm: b64(audio.samples) })}\n`);
      } catch (error) {
        process.stdout.write(`${JSON.stringify({ id, error: (error as Error).message })}\n`);
      }
    }
  });
  // The server closes our stdin when it stops (or crashes): leave with it.
  process.stdin.on('end', () => process.exit(0));
  process.stdin.resume();
}

type Pending = { resolve: (v: { rate: number; samples: Float32Array }) => void; reject: (e: Error) => void };
let worker: ChildProcess | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function startWorker(): ChildProcess {
  if (worker && worker.exitCode === null && !worker.killed) return worker;
  // Compiled (Bun): the binary runs its own entry point. Development: node + tsx + this entry file.
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
  const args = isBun ? [] : [...process.execArgv, process.argv[1]];
  const child = spawn(process.execPath, args, { env: { ...process.env, LAIN_VOICE_WORKER: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (data: string) => {
    out += data;
    let cut: number;
    while ((cut = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, cut);
      out = out.slice(cut + 1);
      let msg: { id: number; rate?: number; pcm?: string; error?: string };
      try { msg = JSON.parse(line); } catch { continue; }
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error));
      else {
        const bytes = Buffer.from(msg.pcm ?? '', 'base64');
        p.resolve({ rate: msg.rate ?? 24000, samples: new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length >> 2) });
      }
    }
  });
  child.stderr!.on('data', (d) => log(String(d).trim()));
  child.on('exit', (code, signal) => {
    if (worker === child) worker = null;
    if (pending.size) log(`voice engine stopped (${signal ?? code})`);
    for (const p of pending.values()) p.reject(new Error('the voice engine stopped'));
    pending.clear();
  });
  worker = child;
  return child;
}

/** Kokoro speech for [text] (clean, at the engine's rate); '' just loads the voice. */
function synth(text: string): Promise<{ rate: number; samples: Float32Array }> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    startWorker().stdin!.write(`${JSON.stringify({ id, text })}\n`);
  });
}

export function stopVoice() { worker?.stdin?.end(); worker?.kill(); worker = null; }

// ---------------- download ----------------

let download: { got: number; total: number } | null = null;
let downloadError = '';

export function voiceStatus() {
  return { installed: fs.existsSync(READY), installing: Boolean(download), download, error: downloadError };
}

/** Downloads and unpacks the voice (about 100 MB), once. Resolves when it's ready. */
let installing: Promise<void> | null = null;
export function installVoice(): Promise<void> {
  if (fs.existsSync(READY)) return Promise.resolve();
  installing ??= (async () => {
    downloadError = '';
    const archive = `${VOICE_DIR}.tar.bz2.part`;
    const staging = `${VOICE_DIR}.extracting`;
    try {
      download = { got: 0, total: 0 };
      const res = await fetch(VOICE_URL);
      if (!res.ok || !res.body) throw new Error(`download answered ${res.status}`);
      download.total = Number(res.headers.get('content-length')) || 0;
      fs.mkdirSync(path.dirname(archive), { recursive: true });
      const out = fs.createWriteStream(archive);
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        download.got += value.length;
        if (!out.write(value)) await new Promise((r) => out.once('drain', r));
      }
      await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())));
      fs.rmSync(staging, { recursive: true, force: true });
      fs.mkdirSync(staging, { recursive: true });
      // bsdtar (macOS, Windows 10+) and GNU tar both read .tar.bz2; drop the archive's top folder.
      await new Promise<void>((resolve, reject) => {
        const tar = spawn('tar', ['-xjf', archive, '-C', staging, '--strip-components', '1'], { stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        tar.stderr.on('data', (d) => { err += d; });
        tar.on('error', reject);
        tar.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`unpacking failed: ${err.slice(0, 200)}`))));
      });
      for (const required of ['model.int8.onnx', 'voices.bin', 'tokens.txt', 'espeak-ng-data']) {
        if (!fs.existsSync(path.join(staging, required))) throw new Error(`the voice archive is missing ${required}`);
      }
      fs.writeFileSync(path.join(staging, '.ready'), '1');
      fs.rmSync(VOICE_DIR, { recursive: true, force: true });
      fs.renameSync(staging, VOICE_DIR);
      log('voice installed');
      void synth('').catch((e) => log('voice:', e.message));
    } catch (e) {
      downloadError = (e as Error).message;
      log('voice download failed:', downloadError);
      throw e;
    } finally {
      download = null;
      installing = null;
      fs.rmSync(archive, { force: true });
      fs.rmSync(staging, { recursive: true, force: true });
    }
  })();
  return installing;
}

// ---------------- speaking ----------------

type Stream = { fx: WiredFx; used: number };
const streams = new Map<string, Stream>();

export type VoiceChunk = {
  /** Playback rate (Hz): the engine's rate lifted by the pitch factor. */
  rate: number;
  /** Float32 PCM, base64. */
  pcm: string;
  /** Lip sync for the spoken part (from the start of `pcm`), one value per `step` ms. */
  mouth?: { step: number; open: string; shape: string };
};

const b64 = (a: Float32Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');
function concat(parts: Float32Array[]) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/**
 * One step of a spoken reply: `open` (the line opening), `text` (a sentence or more), or `close`
 * (the room tail and closing static). `wired: false` is the clean voice.
 */
export async function say(b: { stream?: string; part?: string; text?: string; wired?: boolean }): Promise<VoiceChunk> {
  if (!fs.existsSync(READY)) throw new Error('Lain’s voice is not downloaded yet.');
  const id = String(b.stream || 'default');
  const text = b.part === 'open' || b.part === 'close' ? '' : speakableText(String(b.text ?? ''));
  // Generated before touching the stream's texture, so parts stay in order.
  const audio = await synth(text);
  const rate = Math.round(audio.rate * PITCH_FACTOR);
  for (const [key, s] of streams) if (Date.now() - s.used > 10 * 60_000) streams.delete(key);
  let s = streams.get(id);
  if (!s || b.part === 'open') { s = { fx: new WiredFx(rate, b.wired !== false), used: Date.now() }; streams.set(id, s); }
  s.used = Date.now();
  if (b.part === 'open') return { rate, pcm: b64(s.fx.open()) };
  if (b.part === 'close') { streams.delete(id); return { rate, pcm: b64(s.fx.close()) }; }
  if (!text) return { rate, pcm: '' };
  const clean = audio.samples;
  log(`voice: ${(clean.length / audio.rate).toFixed(1)} s for “${text.slice(0, 50)}”`);
  // The mouth follows the clean speech, before the Wired hiss and static.
  const hop = Math.trunc(rate / MOUTH_FRAMES_PER_SECOND);
  return {
    rate,
    pcm: b64(concat([s.fx.process(clean), s.fx.pause(SENTENCE_PAUSE_MS)])),
    mouth: { step: 1000 / MOUTH_FRAMES_PER_SECOND, open: mouthTrack(clean, hop).join(','), shape: mouthShape(clean, hop, rate).join(',') },
  };
}

/** Loads the voice in the background (or fetches it the first time), so her first reply doesn't wait. */
export function prepareVoice() {
  if (fs.existsSync(READY)) void synth('').catch((e) => log('voice:', e.message));
  else void installVoice().catch(() => undefined);
}
