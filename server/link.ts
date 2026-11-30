// Your phones using this computer's model (docs/PLAN-desktop.md §6), end-to-end encrypted with the
// account's link key (src/lib/link.ts). The desktop app hands that key over while you're signed in
// (POST /lain/link/key); without it, nobody can connect. Phones arrive two ways, and both get the
// same handshake and service:
//   - the home network: a WebSocket on :LINK_PORT/link
//   - anywhere else: through the relay (lain-relay's LinkRoom). This computer keeps one outgoing
//     connection to the account's room there; each phone in the room is a channel on it.
//
//   phone → {t:'auth', nonce, frame: seal({proof, device})}     after the desktop's {t:'hi', nonce}
//   desktop → seal({t:'ready', name, model})                     proves the desktop holds the key too
//   then requests (status, reset, generate) and replies, all sealed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LINK_PORT, LINK_VERSION, linkRoom, randomB64, sessionCipher, type LinkReply, type LinkRequest } from '../src/lib/link';
import { DATA_DIR, NETWORK, log } from './config';
import { generate, modelStatus, resetConversation } from './models';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const WebSocket = require('ws') as any;

type Device = { id: string; name: string; firstSeen: number; lastSeen: number; blocked?: boolean; via?: Via };
type Via = 'wifi' | 'relay';
/** `relay`: reachable from anywhere through the relay (on by default). */
type Saved = { id: string; enabled: boolean; relay: boolean; devices: Record<string, Device> };

const FILE = path.join(DATA_DIR, 'link.json');
function load(): Saved {
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8')) as Partial<Saved>;
    if (saved.id) return { id: saved.id, enabled: saved.enabled ?? true, relay: saved.relay ?? true, devices: saved.devices ?? {} };
  } catch { /* first start */ }
  return { id: crypto.randomUUID(), enabled: true, relay: true, devices: {} };
}
const saved = load();
function persist() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(saved, null, 2)); } catch (e) { log('link: could not save', (e as Error).message); }
}
persist();

/** The account's link key, from the desktop app while someone is signed in (memory only). */
let linkKey: string | null = null;

/** One phone's connection, direct or through the relay. */
type Pipe = {
  from: string;
  via: Via;
  send(text: string): void;
  close(code: number, reason: string): void;
  open(): boolean;
  onMessage(cb: (text: string) => void): void;
  onClose(cb: () => void): void;
};
const pipes = new Set<Pipe>();
const connected = new Map<string, Set<Pipe>>();
function closeAll(code: number, reason: string) { for (const p of [...pipes]) p.close(code, reason); }

export function setLinkKey(key: string | null) {
  if (key === linkKey) return;
  linkKey = key;
  // Signed out (or another account): drop everyone connected with the old key, and leave its room.
  closeAll(4001, 'signed out');
  log(key ? 'link: ready for your phones' : 'link: signed out, phones disconnected');
  void syncRelay();
}

export function linkStatus() {
  return {
    id: saved.id,
    name: os.hostname().replace(/\.local$/, ''),
    port: LINK_PORT,
    enabled: saved.enabled,
    ready: Boolean(linkKey) && saved.enabled,
    relay: { enabled: saved.relay, available: Boolean(NETWORK.linkRelay), state: relay.state, host: relayHost() },
    devices: Object.values(saved.devices)
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map((d) => ({ ...d, connected: (connected.get(d.id)?.size ?? 0) > 0 })),
  };
}

export function setLinkOptions(o: { enabled?: boolean; relay?: boolean; device?: string; blocked?: boolean; forget?: boolean }) {
  if (typeof o.enabled === 'boolean') {
    saved.enabled = o.enabled;
    if (!o.enabled) closeAll(4001, 'serving off');
  }
  if (typeof o.relay === 'boolean') {
    saved.relay = o.relay;
    if (!o.relay) for (const p of [...pipes]) if (p.via === 'relay') p.close(4001, 'relay off');
  }
  const d = o.device ? saved.devices[o.device] : undefined;
  if (d && o.forget) delete saved.devices[d.id];
  else if (d && typeof o.blocked === 'boolean') d.blocked = o.blocked;
  if (d && (o.forget || o.blocked)) connected.get(d.id)?.forEach((p) => p.close(4003, 'blocked'));
  persist();
  void syncRelay();
  return linkStatus();
}

const clean = (s: unknown, max: number) => String(s ?? '').replace(/[^\p{L}\p{N} ._'’()-]/gu, '').slice(0, max).trim();

/** The handshake and the service, the same for every phone however it arrived. */
function serve(pipe: Pipe) {
  if (!linkKey || !saved.enabled || (pipe.via === 'relay' && !saved.relay)) {
    pipe.send(JSON.stringify({ t: 'hi', v: LINK_VERSION, ready: false, reason: !saved.enabled || pipe.via === 'relay' ? 'off' : 'signed-out' }));
    pipe.close(4000, 'not ready');
    return;
  }
  pipes.add(pipe);
  const key = linkKey;
  const desktopNonce = randomB64(16);
  let cipher: Awaited<ReturnType<typeof sessionCipher>> | null = null;
  let device: Device | null = null;
  // Unauthenticated phones get 10 s to prove themselves.
  const authTimer = setTimeout(() => { if (!device) pipe.close(4002, 'too slow'); }, 10_000);
  pipe.send(JSON.stringify({ t: 'hi', v: LINK_VERSION, nonce: desktopNonce }));

  // Replies go out one at a time, so the frame counter stays in order.
  let out = Promise.resolve();
  const send = (message: unknown) => {
    out = out.then(async () => { if (cipher && pipe.open()) pipe.send(await cipher.seal(message)); }).catch(() => undefined);
    return out;
  };

  // Frames are opened in arrival order (the counter must match).
  let inbox = Promise.resolve();
  pipe.onMessage((text) => {
    inbox = inbox.then(() => onFrame(text)).catch((e) => {
      log(`link: dropped ${pipe.from}:`, (e as Error).message);
      pipe.close(4002, 'bad frame');
    });
  });

  async function onFrame(raw: string) {
    if (!device) {
      const hello = JSON.parse(raw) as { t?: string; nonce?: string; frame?: string };
      if (hello.t !== 'auth' || typeof hello.nonce !== 'string' || typeof hello.frame !== 'string') throw new Error('bad hello');
      cipher = await sessionCipher(key, hello.nonce, desktopNonce, 'desktop');
      const proof = await cipher.open<{ proof: string; device: { id: string; name: string } }>(hello.frame);
      const id = clean(proof?.device?.id, 64);
      if (proof?.proof !== 'lain-link' || !id) throw new Error('bad proof');
      const known = saved.devices[id];
      if (known?.blocked) { pipe.close(4003, 'blocked'); return; }
      device = { id, name: clean(proof.device.name, 40) || 'Phone', firstSeen: known?.firstSeen ?? Date.now(), lastSeen: Date.now(), via: pipe.via };
      saved.devices[id] = { ...known, ...device };
      persist();
      clearTimeout(authTimer);
      if (!connected.has(id)) connected.set(id, new Set());
      connected.get(id)!.add(pipe);
      log(`link: ${device.name} connected ${pipe.via === 'relay' ? 'through the relay' : `from ${pipe.from}`}`);
      await send({ t: 'ready', v: LINK_VERSION, name: linkStatus().name, model: model(), via: pipe.via });
      return;
    }
    const request = await cipher!.open<LinkRequest>(raw);
    void answer(request);
  }

  const conversation = () => `phone:${device!.id}`;
  async function answer(request: LinkRequest) {
    const reply = (r: Omit<LinkReply, 'id'>) => send({ id: request.id, ...r });
    try {
      device!.lastSeen = Date.now();
      if (request.method === 'status') return void reply({ result: model() });
      if (request.method === 'reset') {
        resetConversation(conversation(), String(request.params?.system ?? ''));
        return void reply({ result: true });
      }
      if (request.method === 'generate') {
        const text = await generate(conversation(), String(request.params?.prompt ?? ''), (delta) => void reply({ delta }));
        return void reply({ result: { text } });
      }
      void reply({ error: 'unknown method' });
    } catch (e) {
      void reply({ error: (e as Error).message });
    }
  }

  pipe.onClose(() => {
    clearTimeout(authTimer);
    pipes.delete(pipe);
    if (device) {
      connected.get(device.id)?.delete(pipe);
      saved.devices[device.id] = { ...saved.devices[device.id], lastSeen: Date.now() };
      persist();
      log(`link: ${device.name} disconnected`);
    }
  });
}

// ---------------- the home network ----------------

export function startLink() {
  const wss = new WebSocket.Server({ host: '0.0.0.0', port: LINK_PORT, path: '/link', maxPayload: 2_000_000 });
  wss.on('error', (e: Error) => log('link: server error', e.message));
  wss.on('connection', (ws: any, req: any) => {
    let alive = true;
    const ping = setInterval(() => { if (!alive) { ws.terminate(); return; } alive = false; try { ws.ping(); } catch { /* closed */ } }, 20_000);
    ws.on('pong', () => { alive = true; });
    ws.on('close', () => clearInterval(ping));
    serve({
      from: req.socket?.remoteAddress ?? '?',
      via: 'wifi',
      send: (text) => ws.send(text),
      close: (code, reason) => { try { ws.close(code, reason); } catch { ws.terminate(); } },
      open: () => ws.readyState === 1,
      onMessage: (cb) => ws.on('message', (data: Buffer) => cb(data.toString())),
      onClose: (cb) => ws.on('close', cb),
    });
  });
  log(`link: listening on :${LINK_PORT}`);
  void syncRelay();
  return {
    close: async () => {
      relay.stopped = true;
      relay.ws?.close();
      for (const client of wss.clients) client.terminate();
      await Promise.race([new Promise<void>((r) => wss.close(() => r())), new Promise<void>((r) => setTimeout(r, 1000))]);
    },
  };
}

// ---------------- anywhere: through the relay ----------------

type Channel = { pipe: Pipe; message?: (t: string) => void; closed?: () => void; done: boolean };
const relay = {
  ws: null as any,
  room: '',
  state: 'off' as 'off' | 'connecting' | 'connected' | 'error',
  channels: new Map<string, Channel>(),
  retry: null as ReturnType<typeof setTimeout> | null,
  backoff: 2000,
  stopped: false,
};

function relayHost(): string {
  try { return new URL(NETWORK.linkRelay).host; } catch { return ''; }
}

/** Connects to the account's room when you're signed in and serving is on, and leaves it otherwise. */
async function syncRelay() {
  const want = Boolean(linkKey && saved.enabled && saved.relay && NETWORK.linkRelay) && !relay.stopped;
  const room = want ? await linkRoom(linkKey!) : '';
  if (relay.ws && relay.room === room) return;
  if (relay.ws) { const old = relay.ws; relay.ws = null; old.close(1000, 'leaving'); dropChannels(); }
  if (relay.retry) { clearTimeout(relay.retry); relay.retry = null; }
  relay.room = room;
  if (!want) { relay.state = 'off'; return; }
  openRelay(room);
}

function openRelay(room: string) {
  relay.state = 'connecting';
  const ws = new WebSocket(`${NETWORK.linkRelay.replace(/\/+$/, '')}/${room}?role=desktop`, { maxPayload: 2_000_000, handshakeTimeout: 10_000 });
  relay.ws = ws;
  let keepAlive: ReturnType<typeof setInterval> | null = null;
  let lastPong = Date.now();
  ws.on('open', () => {
    relay.state = 'connected';
    relay.backoff = 2000;
    log(`link: reachable from anywhere through ${relayHost()}`);
    // Answered by Cloudflare without waking the room; also keeps routers from dropping the connection.
    keepAlive = setInterval(() => {
      if (Date.now() - lastPong > 75_000) { ws.terminate(); return; }
      try { ws.send('ping'); } catch { /* closing */ }
    }, 30_000);
  });
  ws.on('message', (data: Buffer) => {
    const text = data.toString();
    if (text === 'pong') { lastPong = Date.now(); return; }
    let m: { c?: string; d?: string; open?: boolean; close?: boolean };
    try { m = JSON.parse(text); } catch { return; }
    if (typeof m.c !== 'string') return;
    if (m.open) return openChannel(m.c);
    const ch = relay.channels.get(m.c);
    if (m.close) { if (ch) endChannel(m.c, ch); return; }
    if (typeof m.d === 'string') ch?.message?.(m.d);
  });
  ws.on('error', (e: Error) => { relay.state = 'error'; log('link: relay', e.message); });
  ws.on('close', (code: number) => {
    if (keepAlive) clearInterval(keepAlive);
    if (relay.ws !== ws) return;
    relay.ws = null;
    dropChannels();
    // 4009: this account's desktop connected from somewhere else (another computer took the room).
    if (code === 4009) log('link: another computer signed in to this account took over the relay room');
    if (relay.stopped) { relay.state = 'off'; return; }
    relay.state = 'connecting';
    relay.retry = setTimeout(() => { relay.retry = null; void syncRelay(); }, relay.backoff);
    relay.backoff = Math.min(60_000, relay.backoff * 2);
  });
}

function openChannel(c: string) {
  const ws = relay.ws;
  const ch: Channel = { done: false } as Channel;
  ch.pipe = {
    from: 'relay',
    via: 'relay',
    send: (text) => { if (!ch.done && ws.readyState === 1) ws.send(JSON.stringify({ c, d: text })); },
    close: () => {
      if (!ch.done && ws.readyState === 1) ws.send(JSON.stringify({ c, close: true }));
      endChannel(c, ch);
    },
    open: () => !ch.done && ws.readyState === 1,
    onMessage: (cb) => { ch.message = cb; },
    onClose: (cb) => { ch.closed = cb; },
  };
  relay.channels.set(c, ch);
  serve(ch.pipe);
}

function endChannel(c: string, ch: Channel) {
  if (ch.done) return;
  ch.done = true;
  relay.channels.delete(c);
  ch.closed?.();
}

function dropChannels() {
  for (const [c, ch] of [...relay.channels]) endChannel(c, ch);
}

function model() {
  const m = modelStatus();
  return { name: m.name, state: m.state, backend: m.backend };
}
