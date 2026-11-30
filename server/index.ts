// lain-server: the desktop's helper process (docs/PLAN-desktop.md §4). The Tauri app starts it;
// it can also run on its own during development (`npm run desktop:server`).
//
//   127.0.0.1:52460  local API for the desktop app (Bearer LAIN_TOKEN on every /lain/* request)
//   0.0.0.0:52461    your own Gun relay (the app's first peer; your phones can use it at home)
//   127.0.0.1:52462  llama-server (the model), reached only through the API
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { API_PORT, DATA_DIR, NETWORK, RELAY_PORT, TOKEN, log } from './config';
import { CATALOG, chooseModel, downloadModel, generate, loadModel, modelStatus, resetConversation, stopModel } from './models';
import { callTool, listPlugins, pluginTools, removePlugin, savePlugin, startPlugins, stopPlugins } from './plugins';
import { search } from './search';
import { linkStatus, setLinkKey, setLinkOptions, startLink } from './link';
import { installVoice, prepareVoice, runVoiceWorker, say, stopVoice, voiceStatus } from './voice';

// The relay is the same code as the public relays (relay/server.js), run as yours.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const relayModule = require('../relay/server.js') as { start: (o: Record<string, unknown>) => Promise<{ close: () => Promise<void> }> };

/** The webview's origin (macOS/Linux: tauri://localhost, Windows: http://tauri.localhost) or the dev server. */
const ALLOWED_ORIGIN = /^(tauri:\/\/localhost|https?:\/\/tauri\.localhost|http:\/\/localhost(:\d+)?|http:\/\/127\.0\.0\.1(:\d+)?)$/;

type Handler = (body: Record<string, any>, url: URL, res: http.ServerResponse) => Promise<unknown>;

const routes: Record<string, Handler> = {
  /** The webview's errors and notes, written to this log (the window has no console of its own). */
  'POST /lain/log': async (b) => { log(`[app ${String(b.level ?? 'log')}]`, String(b.message ?? '').slice(0, 2000)); return { ok: true }; },
  'GET /lain/status': async () => ({
    model: modelStatus(),
    relay: { port: RELAY_PORT, peers: NETWORK.peers, addresses: lanAddresses().map((a) => `ws://${a}:${RELAY_PORT}/gun`) },
    plugins: listPlugins().map((p) => ({ id: p.id, name: p.name, enabled: p.enabled, connected: p.connected, error: p.error, tools: p.tools.length })),
    link: linkStatus(),
    dataDir: DATA_DIR,
  }),
  /** The signed-in account's link key (null when signed out), so your phones can connect. */
  'POST /lain/link/key': async (b) => { setLinkKey(typeof b.key === 'string' && b.key ? b.key : null); return linkStatus(); },
  'POST /lain/link': async (b) => setLinkOptions(b),
  'GET /lain/link': async () => ({ ...linkStatus(), addresses: lanAddresses() }),
  'POST /lain/model/load': async (b) => loadModel(b.id),
  'POST /lain/model/download': async (b) => {
    const m = CATALOG.find((c) => c.id === b.id) ?? chooseModel();
    void downloadModel(m).then(() => log('downloaded', m.name)).catch((e) => log('download failed:', e.message));
    return modelStatus();
  },
  'POST /lain/model/stop': async () => { stopModel(); return modelStatus(); },
  'POST /lain/reset': async (b) => { resetConversation(String(b.conversation || 'app'), String(b.system ?? '')); return { ok: true }; },
  'POST /lain/generate': async (b) => {
    if (b.reset || b.system) resetConversation(String(b.conversation || 'app'), String(b.system ?? ''));
    return { text: await generate(String(b.conversation || 'app'), String(b.prompt ?? ''), undefined, b.image) };
  },
  /** Server-sent events: `data: {"delta": "..."}` per piece, then `data: {"done": true, "text": "..."}`. */
  'POST /lain/generate/stream': async (b, _url, res) => {
    if (b.reset || b.system) resetConversation(String(b.conversation || 'app'), String(b.system ?? ''));
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    try {
      const text = await generate(String(b.conversation || 'app'), String(b.prompt ?? ''), (delta) => res.write(`data: ${JSON.stringify({ delta })}\n\n`), b.image);
      res.end(`data: ${JSON.stringify({ done: true, text })}\n\n`);
    } catch (e) {
      res.end(`data: ${JSON.stringify({ error: (e as Error).message })}\n\n`);
    }
    return undefined;
  },
  'GET /lain/search': async (_b, url) => search(url.searchParams.get('q') ?? '', Number(url.searchParams.get('max') ?? 5)),
  /** Lain's voice (server/voice.ts): download it, then speak a reply in parts. */
  'POST /lain/voice/download': async () => { void installVoice().catch(() => undefined); return voiceStatus(); },
  'POST /lain/voice/say': async (b) => say(b),
  'GET /lain/plugins': async () => listPlugins(),
  'POST /lain/plugins': async (b) => savePlugin(b as never),
  'POST /lain/plugins/remove': async (b) => { await removePlugin(String(b.id)); return listPlugins(); },
  'GET /lain/tools': async () => pluginTools(),
  'POST /lain/tools/call': async (b) => callTool(String(b.name), (b.args ?? {}) as Record<string, unknown>, Boolean(b.approved)),
};

function lanAddresses(): string[] {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i): i is os.NetworkInterfaceInfo => Boolean(i) && i!.family === 'IPv4' && !i!.internal)
    .map((i) => i.address);
}

function readBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (d) => { raw += d; if (raw.length > 20_000_000) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('bad JSON')); } });
    req.on('error', reject);
  });
}

const api = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGIN.test(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-headers', 'authorization, content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${API_PORT}`);
  const json = (code: number, value: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  // No secret needed: the app reads this synchronously at start (model state only, nothing private).
  if (url.pathname === '/lain/health') { const m = modelStatus(); return json(200, { ok: true, model: { name: m.name, state: m.state, download: m.download }, voice: voiceStatus() }); }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { error: 'not allowed' });
  const route = routes[`${req.method} ${url.pathname}`];
  if (!route) return json(404, { error: 'no such route' });
  try {
    const value = await route(req.method === 'POST' ? await readBody(req) : {}, url, res);
    if (value !== undefined) json(200, value);
  } catch (e) {
    if (!res.headersSent) json(500, { error: (e as Error).message });
  }
});

async function main() {
  // Your own relay: syncs with the public relays and enforces the same moderation.
  const relay = await relayModule.start({
    port: RELAY_PORT,
    host: '0.0.0.0',
    dataDir: path.join(DATA_DIR, 'relay'),
    peers: NETWORK.peers,
    moderationPub: NETWORK.moderationPub,
    moderationUrl: NETWORK.moderationUrl,
    archivistPub: NETWORK.archivistPub,
    production: true,
    log: (...a: unknown[]) => log(...a),
  });
  await new Promise<void>((resolve) => api.listen(API_PORT, '127.0.0.1', resolve));
  log(`API on 127.0.0.1:${API_PORT} · relay on :${RELAY_PORT} (${lanAddresses().join(', ') || 'no LAN'}) · data ${DATA_DIR}`);
  const link = startLink();
  void startPlugins();
  // The model loads in the background when it's downloaded, so the first message doesn't wait for it.
  if (modelStatus().state !== 'missing') void loadModel().catch((e) => log('model:', e.message));
  // Her voice too (downloaded the first time, about 100 MB).
  prepareVoice();

  const shutdown = async () => {
    // Whatever hangs (a plugin, a socket that won't close), leave within 3 s: a server left running
    // would keep the ports, the model in memory, and the next launch from starting.
    setTimeout(() => process.exit(0), 3000);
    stopModel();
    stopVoice();
    await stopPlugins();
    api.close();
    await link.close().catch(() => undefined);
    await relay.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  // Started by the desktop app: it closes our stdin when it quits (also when it crashes), so leave with it.
  if (process.env.LAIN_WATCH_STDIN === '1') {
    process.stdin.on('end', shutdown);
    process.stdin.resume();
  }
}

// LAIN_VOICE_WORKER=1: this process is lain-server's voice engine (server/voice.ts), nothing else.
if (process.env.LAIN_VOICE_WORKER === '1') runVoiceWorker();
else main().catch((e) => { console.error(e); process.exit(1); });
