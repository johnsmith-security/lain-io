// The model on this computer (docs/PLAN-desktop.md §4): llama.cpp's llama-server running a GGUF
// model, chosen by the machine's memory. Conversations are kept here, one per client (the desktop
// app's Lain tab, each paired phone), since llama-server keeps none itself.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MODEL_PORT, MODELS_DIR, log } from './config';

export type ModelInfo = {
  id: string;
  name: string;
  file: string;
  /** Vision: lets her look at images and the screen. */
  mmproj?: string;
  url: string;
  mmprojUrl?: string;
  /** Rough download size, GB. */
  sizeGb: number;
  /** Memory this machine should have to run it well, GB. */
  minRamGb: number;
};

const HF = 'https://huggingface.co';
/**
 * Our own fine-tune (Lain AI/lain-000-desktop): a private test build, not published yet, so it has
 * no download URL. Listed (and preferred) only on machines where its GGUF was copied into MODELS_DIR.
 */
const LOCAL_ONLY: ModelInfo[] = [
  {
    id: 'lain-000-desktop', name: 'lain-000-desktop (test build)', file: 'lain-000-desktop-v2-Q4_K_M.gguf',
    url: '', sizeGb: 16.0, minRamGb: 24,
  },
].filter((m) => fs.existsSync(path.join(MODELS_DIR, m.file)));
export const CATALOG: ModelInfo[] = [
  ...LOCAL_ONLY,
  {
    id: 'gemma-4-26b', name: 'Gemma 4 26B-A4B', file: 'gemma-4-26B_q4_0-it.gguf', mmproj: 'gemma-4-26B-it-mmproj.gguf',
    url: `${HF}/google/gemma-4-26B-A4B-it-qat-q4_0-gguf/resolve/main/gemma-4-26B_q4_0-it.gguf`,
    mmprojUrl: `${HF}/google/gemma-4-26B-A4B-it-qat-q4_0-gguf/resolve/main/gemma-4-26B-it-mmproj.gguf`,
    sizeGb: 15.6, minRamGb: 24,
  },
  {
    id: 'gemma-4-e4b', name: 'Gemma 4 E4B', file: 'gemma-4-E4B_q4_0-it.gguf', mmproj: 'gemma-4-E4B-it-mmproj.gguf',
    url: `${HF}/google/gemma-4-E4B-it-qat-q4_0-gguf/resolve/main/gemma-4-E4B_q4_0-it.gguf`,
    mmprojUrl: `${HF}/google/gemma-4-E4B-it-qat-q4_0-gguf/resolve/main/gemma-4-E4B-it-mmproj.gguf`,
    sizeGb: 6.1, minRamGb: 12,
  },
];

const ramGb = os.totalmem() / 1024 ** 3;
const has = (m: ModelInfo) => fs.existsSync(path.join(MODELS_DIR, m.file));

/** The model to use: the best one downloaded that fits this machine, else the best that fits. */
export function chooseModel(wanted?: string): ModelInfo {
  const fits = CATALOG.filter((m) => m.minRamGb <= ramGb + 1);
  return CATALOG.find((m) => m.id === wanted) ?? fits.find(has) ?? CATALOG.find(has) ?? fits[0] ?? CATALOG[CATALOG.length - 1];
}

/** llama-server: bundled next to this program in releases, Homebrew's during development. */
function llamaBinary(): string {
  const candidates = [process.env.LAIN_LLAMA_SERVER, path.join(path.dirname(process.execPath), 'llama-server'), '/opt/homebrew/bin/llama-server', '/usr/local/bin/llama-server'];
  const found = candidates.find((c) => c && fs.existsSync(c));
  if (!found) throw new Error('llama-server is missing');
  return found;
}

type State = 'missing' | 'downloading' | 'stopped' | 'loading' | 'ready' | 'error';
let child: ChildProcess | null = null;
let current: ModelInfo | null = null;
let state: State = 'stopped';
let error = '';
let download: { got: number; total: number } | null = null;

export function modelStatus() {
  const m = current ?? chooseModel();
  return { id: m.id, name: m.name, state: has(m) ? state : download ? 'downloading' : 'missing', error, download, backend, ramGb: Math.round(ramGb), catalog: CATALOG.map((c) => ({ id: c.id, name: c.name, sizeGb: c.sizeGb, downloaded: has(c), fits: c.minRamGb <= ramGb + 1 })) };
}

async function healthy(): Promise<boolean> {
  try { return (await fetch(`http://127.0.0.1:${MODEL_PORT}/health`)).ok; } catch { return false; }
}

/** Downloads a model (resumable, `.part` file) and its vision module. */
export async function downloadModel(m: ModelInfo): Promise<void> {
  fs.mkdirSync(MODELS_DIR, { recursive: true });
  for (const [file, url] of [[m.file, m.url], ...(m.mmproj && m.mmprojUrl ? [[m.mmproj, m.mmprojUrl]] : [])] as Array<[string, string]>) {
    const dest = path.join(MODELS_DIR, file);
    if (fs.existsSync(dest)) continue;
    const part = `${dest}.part`;
    const start = fs.existsSync(part) ? fs.statSync(part).size : 0;
    const res = await fetch(url, { headers: start ? { Range: `bytes=${start}-` } : {} });
    if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
    const total = start + Number(res.headers.get('content-length') ?? 0);
    download = { got: start, total };
    const out = fs.createWriteStream(part, { flags: start && res.status === 206 ? 'a' : 'w' });
    if (res.status !== 206) download.got = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      out.write(chunk);
      download.got += chunk.length;
    }
    await new Promise<void>((r) => out.end(r));
    fs.renameSync(part, dest);
  }
  download = null;
}

/** The backend in use: the GPU (Metal, Vulkan, CUDA), or the CPU when the GPU couldn't start. */
let backend: 'GPU' | 'CPU' = 'GPU';

/** Starts llama-server with the model (if it isn't already running it). Falls back to the CPU. */
let loading: { id: string; promise: Promise<ReturnType<typeof modelStatus>> } | null = null;
export function loadModel(wanted?: string): Promise<ReturnType<typeof modelStatus>> {
  // One load at a time: the server's startup load and the app's own request used to race, the
  // second killing the first llama-server mid-load and then failing to get its port.
  const id = chooseModel(wanted).id;
  if (loading?.id === id) return loading.promise;
  const promise = (loading?.promise.catch(() => undefined) ?? Promise.resolve()).then(() => loadModelNow(wanted));
  const entry = { id, promise };
  loading = entry;
  void promise.catch(() => undefined).finally(() => { if (loading === entry) loading = null; });
  return promise;
}

async function loadModelNow(wanted?: string): Promise<ReturnType<typeof modelStatus>> {
  try {
    return await startModel(wanted, process.env.LAIN_CPU_ONLY === '1' ? 'CPU' : 'GPU');
  } catch (e) {
    // Anything that stops the GPU start (no Metal compiler, too little GPU memory…) gets one CPU try.
    if (backend === 'CPU' || /isn't downloaded/.test((e as Error).message)) throw e;
    log('the GPU could not start; trying the CPU');
    return startModel(wanted, 'CPU');
  }
}

async function startModel(wanted: string | undefined, on: 'GPU' | 'CPU'): Promise<ReturnType<typeof modelStatus>> {
  const m = chooseModel(wanted);
  if (current?.id === m.id && state === 'ready' && backend === on && await healthy()) return modelStatus();
  await stopModelAndWait();
  await stopLeftover();
  current = m;
  backend = on;
  if (!has(m)) { state = 'missing'; throw new Error(`${m.name} isn't downloaded yet`); }
  state = 'loading';
  error = '';
  const args = [
    '-m', path.join(MODELS_DIR, m.file),
    ...(m.mmproj && fs.existsSync(path.join(MODELS_DIR, m.mmproj)) ? ['--mmproj', path.join(MODELS_DIR, m.mmproj)] : []),
    '--host', '127.0.0.1', '--port', String(MODEL_PORT),
    '-c', '16384', '-np', '2', '--jinja', '--no-webui',
    ...(on === 'GPU' ? ['-ngl', '999'] : ['--device', 'none', '-ngl', '0', '--no-mmproj-offload', '-t', String(Math.max(4, os.cpus().length - 2))]),
  ];
  log(`starting llama-server (${on}):`, m.name);
  child = spawn(llamaBinary(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
  if (child.pid) try { fs.writeFileSync(PID_FILE, String(child.pid)); } catch { /* best effort */ }
  let tail = '';
  child.stderr?.on("data", (d) => { tail = (tail + d.toString()).slice(-8000); });
  child.on('exit', (code) => {
    if (state !== 'stopped') {
      state = 'error';
      // The most telling lines: errors first, else the last ones.
      const lines = tail.split('\n').filter(Boolean);
      const errs = lines.filter((l) => / E /.test(l) && !/MTLCompilerService/.test(l));
      error = `llama-server stopped (${code}): ${(errs.length ? errs.slice(-3) : lines.slice(-2)).join(' ')}`;
      log(error);
    }
    child = null;
  });
  const until = Date.now() + 5 * 60_000;
  while (Date.now() < until) {
    if ((state as State) === 'error') throw new Error(error);
    if (await healthy()) { state = 'ready'; log('model ready:', m.name); return modelStatus(); }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('the model took too long to load');
}

/** Our llama-server's pid, so one left behind by a lain-server that was killed can be cleaned up. */
const PID_FILE = path.join(MODELS_DIR, 'llama-server.pid');

/**
 * A llama-server from an earlier lain-server that didn't get to stop it (killed, crashed) still
 * holds the port and answers health checks with whatever it had loaded: stop it first.
 */
async function stopLeftover() {
  let pid = 0;
  try { pid = Number(fs.readFileSync(PID_FILE, 'utf8')); } catch { return; }
  fs.rmSync(PID_FILE, { force: true });
  if (!pid || pid === child?.pid) return;
  try {
    // Only if it's really a llama-server (the pid may have been reused since).
    const command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    if (!/llama-server/.test(command)) return;
    log(`stopping a leftover llama-server (${pid})`);
    process.kill(pid, 'SIGTERM');
    for (let i = 0; i < 50; i++) { await new Promise((r) => setTimeout(r, 100)); process.kill(pid, 0); }
    process.kill(pid, 'SIGKILL');
  } catch { /* gone (or ps unavailable) */ }
}

/** Stops llama-server and waits until it has exited (and freed its port); SIGKILL after 5 s. */
async function stopModelAndWait() {
  const old = child;
  stopModel();
  if (!old || old.exitCode !== null || old.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => { old.kill('SIGKILL'); }, 5000);
    old.once('exit', () => { clearTimeout(force); resolve(); });
  });
}

export function stopModel() {
  state = 'stopped';
  if (child) fs.rmSync(PID_FILE, { force: true });
  child?.kill();
  child = null;
}

// ---------------- conversations ----------------

type Message = { role: 'system' | 'user' | 'assistant'; content: string | Array<Record<string, unknown>> };
const conversations = new Map<string, Message[]>();
/** History kept per conversation, besides the system prompt (the phone keeps a similar window). */
const KEEP = 40;

/** Starts `conversation` over with a new system prompt. */
export function resetConversation(conversation: string, system: string) {
  conversations.set(conversation, [{ role: 'system', content: system }]);
}

/**
 * One reply in `conversation`, streamed through `onChunk` as it's written. `image` (a data URL)
 * is shown to the model with the prompt when the model has vision.
 */
export async function generate(conversation: string, prompt: string, onChunk?: (text: string) => void, image?: string): Promise<string> {
  if (state !== 'ready') await loadModel();
  const history = conversations.get(conversation) ?? [];
  if (!conversations.has(conversation)) conversations.set(conversation, history);
  const content: Message['content'] = image ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: image } }] : prompt;
  history.push({ role: 'user', content });
  const res = await fetch(`http://127.0.0.1:${MODEL_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // No hidden "thinking" before the answer: she speaks as she writes, and it would only delay her.
    body: JSON.stringify({ messages: history, stream: true, temperature: 0.8, top_p: 0.9, top_k: 40, max_tokens: 1024, chat_template_kwargs: { enable_thinking: false } }),
  });
  if (!res.ok || !res.body) { history.pop(); throw new Error(`the model answered ${res.status}`); }
  let text = '';
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      try {
        const delta = JSON.parse(data).choices?.[0]?.delta?.content;
        if (delta) { text += delta; onChunk?.(delta); }
      } catch { /* keep-alive or partial line */ }
    }
  }
  // Images are big: keep only the words in the history.
  if (image) history[history.length - 1] = { role: 'user', content: prompt };
  history.push({ role: 'assistant', content: text });
  while (history.length > KEEP + 1) history.splice(1, 2);
  return text.trim();
}
