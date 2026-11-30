// The phone using your computer's model (docs/PLAN-desktop.md §6). Lain I/O Desktop writes its
// home-network address to your account (src/desktop/link.web.ts); this connects to it, proves both
// sides hold the account's link key (src/lib/link.ts), and sends the brain's model calls there.
// The brain, the tools and the approvals stay on the phone: only `reset` and `generate` travel.
//
// The home network first (fast, direct). When the computer doesn't answer there, through the relay
// (lain-relay's LinkRoom), so the phone reaches it from any network: mobile data, another Wi-Fi.
// The relay only passes the encrypted frames along. With neither, Automatic uses the phone's model.
import { useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';
import { LainAi } from '../../../modules/lain-ai/src';
import { decryptWith, meNode, subscribeMap } from '../../db/graph';
import { linkKeyFor } from '../../db/linkKey';
import { getDb, newId } from '../../db/native';
import { DEFAULT_LINK_RELAY, LINK_VERSION, linkRoom, randomB64, sessionCipher, type DesktopRecord, type LinkModel, type LinkReply } from '../../lib/link';

export type LinkState = 'off' | 'searching' | 'connecting' | 'connected' | 'unreachable';
/** How the phone reaches the computer: the home network, or the relay. */
export type LinkVia = 'wifi' | 'relay';
export type LinkSnapshot = { state: LinkState; desktop: DesktopRecord | null; model: LinkModel | null; error: string; via: LinkVia | null };

/** Built into the app (src/lib/link.ts); EXPO_PUBLIC_LAIN_LINK_RELAY overrides it, '' turns it off. */
const RELAY = (process.env.EXPO_PUBLIC_LAIN_LINK_RELAY ?? DEFAULT_LINK_RELAY).replace(/\/+$/, '');
/** How long the home network gets before the relay is tried too. */
const RELAY_AFTER_MS = 1200;
/** Keeps the relay connection alive through mobile networks (answered by the relay itself). */
const RELAY_PING_MS = 25_000;

/** The connection broke (not a model error): the brain may fall back to the phone. */
export class LinkLostError extends Error {}

/** A desktop not seen announcing for this long is ignored. */
const STALE_MS = 3 * 24 * 60 * 60_000;
const CONNECT_MS = 4000;
/** A cold model on the computer can take a while to load before the first word. */
const FIRST_WORD_MS = 90_000;
const NEXT_WORD_MS = 30_000;

type Cipher = Awaited<ReturnType<typeof sessionCipher>>;
type Call = { onDelta?: (d: string) => void; resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; first: boolean };

class DesktopLink {
  private snap: LinkSnapshot = { state: 'off', desktop: null, model: null, error: '', via: null };
  private ping: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<() => void>();
  private account: string | null = null;
  private records = new Map<string, DesktopRecord>();
  private stopRecords: (() => void) | null = null;
  private wanted = false;
  private ws: WebSocket | null = null;
  private cipher: Cipher | null = null;
  private send: Promise<void> = Promise.resolve();
  private inbox: Promise<void> = Promise.resolve();
  private calls = new Map<number, Call>();
  private nextId = 1;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private backoff = 5000;
  private attempt = 0;
  private waiters = new Set<() => void>();
  /** Bumps on every new connection: the computer's conversation must be started again. */
  session = 0;

  get snapshot() { return this.snap; }
  subscribe = (l: () => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  private set(patch: Partial<LinkSnapshot>) {
    this.snap = { ...this.snap, ...patch };
    this.listeners.forEach((l) => l());
    if (this.snap.state !== 'connecting' && this.snap.state !== 'searching') { this.waiters.forEach((w) => w()); this.waiters.clear(); }
  }

  /** Follow the signed-in account's computers; `wanted`: the settings allow using one. */
  configure(wanted: boolean) {
    // The desktop build is the computer itself.
    if ((LainAi as unknown as { desktop?: boolean } | null)?.desktop) return;
    let pub: string | null = null;
    try { pub = getDb().session?.pub ?? null; } catch { /* database not ready */ }
    if (pub !== this.account) {
      this.stopRecords?.();
      this.stopRecords = null;
      this.records.clear();
      this.disconnect();
      this.account = pub;
      this.wanted = false;
      this.set({ state: 'off', desktop: null, model: null, error: '' });
      if (pub) this.followRecords();
    }
    const was = this.wanted;
    this.wanted = wanted && Boolean(pub);
    if (!this.wanted) {
      if (was || this.snap.state !== 'off') { this.disconnect(); this.set({ state: 'off', error: '' }); }
      return;
    }
    if (!was) { this.set({ state: 'searching' }); this.connectSoon(0); }
  }

  private followRecords() {
    const db = getDb();
    const pair = db.ctx.pair;
    if (!pair) return;
    this.stopRecords = subscribeMap(meNode(db.ctx).get('private').get('desktops'), (id, raw) => {
      void decryptWith<DesktopRecord>(raw, pair).then((record) => {
        if (!record || !Array.isArray(record.addresses) || !record.port) { this.records.delete(id); return; }
        const before = this.best();
        this.records.set(id, record);
        const now = this.best();
        // A newer address for the computer, or a different computer: connect to it.
        if (this.wanted && now && (!before || before.id !== now.id || before.addresses.join() !== now.addresses.join())) {
          this.disconnect();
          this.connectSoon(0);
        }
      });
    });
  }

  /** The most recently announced computer. */
  private best(): DesktopRecord | null {
    const fresh = [...this.records.values()].filter((r) => Date.now() - r.at < STALE_MS);
    return fresh.sort((a, b) => b.at - a.at)[0] ?? null;
  }

  private connectSoon(ms: number) {
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => { this.retry = null; void this.connect(); }, ms);
  }

  private async connect() {
    if (!this.wanted || this.ws) return;
    const desktop = this.best();
    if (!desktop) { this.set({ state: 'searching', desktop: null }); return; }
    const pair = getDb().ctx.pair;
    if (!pair) return;
    const attempt = ++this.attempt;
    this.lastReason = '';
    this.set({ state: 'connecting', desktop, error: '' });
    const key = await linkKeyFor(pair);
    // Every home address at once (Wi-Fi, Ethernet…): the first that completes the handshake wins.
    const tries = desktop.addresses.map((address) => this.handshake(`ws://${address}:${desktop.port}/link`, key, 'wifi'));
    const home = firstOf(tries);
    // Not answering at home within a moment (or not at home at all): the relay too.
    const quick = await Promise.race([home, new Promise<undefined>((r) => setTimeout(() => r(undefined), tries.length ? RELAY_AFTER_MS : 0))]);
    let won = quick ?? null;
    if (!won && RELAY && attempt === this.attempt) {
      const viaRelay = this.handshake(`${RELAY}/${await linkRoom(key)}?role=phone`, key, 'relay');
      tries.push(viaRelay);
      won = await firstOf(quick === undefined ? [home, viaRelay] : [viaRelay]);
    }
    if (attempt !== this.attempt || !this.wanted) { won?.ws.close(); return; }
    for (const t of tries) void t.then((r) => { if (r && r !== won) r.ws.close(); });
    if (!won) {
      this.set({ state: 'unreachable', via: null, error: this.lastReason || (RELAY ? 'No connection' : 'Not on this network') });
      this.connectSoon(this.backoff);
      this.backoff = Math.min(60_000, this.backoff * 2);
      return;
    }
    this.backoff = 5000;
    this.ws = won.ws;
    this.cipher = won.cipher;
    this.send = Promise.resolve();
    this.inbox = Promise.resolve();
    this.session++;
    if (this.ping) clearInterval(this.ping);
    this.ping = won.via === 'relay' ? setInterval(() => { try { won.ws.send('ping'); } catch { /* closing */ } }, RELAY_PING_MS) : null;
    won.ws.onmessage = (e) => {
      const frame = String(e.data);
      if (frame === 'pong') return;
      this.inbox = this.inbox.then(async () => {
        const reply = await this.cipher!.open<LinkReply>(frame);
        this.onReply(reply);
      }).catch(() => this.drop('The link to your computer broke.'));
    };
    won.ws.onclose = (e) => { if (this.ws === won.ws) this.drop(closeReason((e as { code?: number }).code) || 'Your computer went away.'); };
    won.ws.onerror = () => undefined;
    this.set({ state: 'connected', model: won.model, error: '', via: won.via });
  }

  private lastReason = '';

  /** Opens one address and runs the handshake; null when it fails. */
  private handshake(url: string, key: string, via: LinkVia): Promise<{ ws: WebSocket; cipher: Cipher; model: LinkModel; via: LinkVia } | null> {
    return new Promise((resolve) => {
      let ws: WebSocket;
      try { ws = new WebSocket(url); } catch { resolve(null); return; }
      let cipher: Cipher | null = null;
      let step: 'hi' | 'ready' = 'hi';
      const fail = (reason?: string) => { if (reason) this.lastReason = reason; clearTimeout(timer); try { ws.close(); } catch { /* closed */ } resolve(null); };
      const timer = setTimeout(() => fail(), CONNECT_MS);
      ws.onerror = () => fail();
      ws.onclose = (e) => fail(closeReason((e as { code?: number })?.code));
      ws.onmessage = async (e) => {
        try {
          if (step === 'hi') {
            const hi = JSON.parse(String(e.data)) as { t: string; v: number; nonce?: string; ready?: boolean; reason?: string };
            if (hi.t !== 'hi' || hi.ready === false || !hi.nonce) {
              return fail(hi.reason === 'off' ? 'Serving phones is off on your computer' : hi.reason === 'signed-out' ? 'Sign in on your computer' : hi.reason === 'offline' ? 'Your computer is off, asleep or offline' : 'Your computer refused');
            }
            if (hi.v > LINK_VERSION) return fail('Update Lain IO on this phone');
            const nonce = randomB64(16);
            cipher = await sessionCipher(key, nonce, hi.nonce, 'phone');
            step = 'ready';
            ws.send(JSON.stringify({ t: 'auth', nonce, frame: await cipher.seal({ proof: 'lain-link', device: device() }) }));
            return;
          }
          // The computer's first sealed frame proves it holds the key too.
          const ready = await cipher!.open<{ t: string; model: LinkModel }>(String(e.data));
          if (ready?.t !== 'ready') return fail();
          clearTimeout(timer);
          ws.onmessage = null;
          ws.onclose = null;
          ws.onerror = null;
          resolve({ ws, cipher: cipher!, model: ready.model, via });
        } catch {
          fail('Your computer is signed in to another account');
        }
      };
    });
  }

  private onReply(reply: LinkReply) {
    if ((reply as { t?: string }).t) return;
    const call = this.calls.get(reply.id);
    if (!call) return;
    if (reply.delta) {
      call.first = false;
      this.arm(reply.id, call);
      call.onDelta?.(reply.delta);
      return;
    }
    clearTimeout(call.timer);
    this.calls.delete(reply.id);
    if (reply.error) call.reject(new Error(reply.error));
    else call.resolve(reply.result);
  }

  private arm(id: number, call: Call) {
    clearTimeout(call.timer);
    call.timer = setTimeout(() => {
      this.calls.delete(id);
      call.reject(new LinkLostError('Your computer stopped answering.'));
      this.drop('Your computer stopped answering.');
    }, call.first ? FIRST_WORD_MS : NEXT_WORD_MS);
  }

  private drop(reason: string) {
    if (this.ping) { clearInterval(this.ping); this.ping = null; }
    const ws = this.ws;
    this.ws = null;
    this.cipher = null;
    try { ws?.close(); } catch { /* closed */ }
    for (const [id, call] of this.calls) { clearTimeout(call.timer); call.reject(new LinkLostError(reason)); this.calls.delete(id); }
    if (this.wanted) {
      this.set({ state: 'unreachable', via: null, error: reason });
      this.connectSoon(this.backoff);
    }
  }

  private disconnect() {
    this.attempt++;
    if (this.ping) { clearInterval(this.ping); this.ping = null; }
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onclose = null;
      try { ws.close(); } catch { /* closed */ }
    }
    for (const [, call] of this.calls) { clearTimeout(call.timer); call.reject(new LinkLostError('Disconnected.')); }
    this.calls.clear();
  }

  /** Back in the app (maybe on another network): try again now instead of after the backoff. */
  wake() {
    if (!this.wanted) return;
    if (!this.ws) { this.backoff = 5000; this.connectSoon(0); return; }
    // On the relay but maybe back home: switch to the direct link when it answers and nothing is running.
    if (this.snap.via === 'relay' && this.calls.size === 0) void this.tryHome();
  }

  private async tryHome() {
    const desktop = this.best();
    const pair = getDb().ctx.pair;
    if (!desktop?.addresses.length || !pair) return;
    const key = await linkKeyFor(pair);
    const won = await firstOf(desktop.addresses.map((a) => this.handshake(`ws://${a}:${desktop.port}/link`, key, 'wifi')));
    if (!won) return;
    if (!this.wanted || this.snap.via !== 'relay' || this.calls.size) { won.ws.close(); return; }
    this.disconnect();
    won.ws.close();
    this.connectSoon(0);
  }

  /** True when connected, waiting up to `ms` for a connection that's being made. */
  whenReady(ms: number): Promise<boolean> {
    if (this.snap.state === 'connected') return Promise.resolve(true);
    if (!this.wanted || (this.snap.state !== 'connecting' && this.snap.state !== 'searching')) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); this.waiters.delete(done); resolve(this.snap.state === 'connected'); };
      const t = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  private request<T>(method: 'status' | 'reset' | 'generate', params?: unknown, onDelta?: (d: string) => void): Promise<T> {
    const ws = this.ws;
    const cipher = this.cipher;
    if (!ws || !cipher) return Promise.reject(new LinkLostError('Not connected to your computer.'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const call: Call = { onDelta, resolve, reject, timer: setTimeout(() => undefined, 0), first: true };
      this.calls.set(id, call);
      this.arm(id, call);
      this.send = this.send.then(async () => { ws.send(await cipher.seal({ id, method, params })); })
        .catch(() => this.drop('Could not reach your computer.'));
    });
  }

  /** Starts the computer's conversation for this phone over, with `system` as its system prompt. */
  reset(system: string) { return this.request<boolean>('reset', { system }); }

  /** One reply from the computer's model, streamed through `onDelta`. */
  async generate(prompt: string, onDelta?: (d: string) => void): Promise<string> {
    const result = await this.request<{ text: string }>('generate', { prompt }, onDelta);
    return String(result?.text ?? '').trim();
  }
}

/** What a close code from the computer or the relay means, for Settings. */
function closeReason(code?: number): string | undefined {
  switch (code) {
    case 4003: return 'This phone is blocked on your computer';
    case 4004: return 'Your computer is off, asleep or offline';
    case 4010: return 'Your computer restarted';
    case 4001: return 'Your computer closed the link';
    default: return undefined;
  }
}

/** Resolves with the first non-null result, or null when all are null. */
function firstOf<T>(tries: Array<Promise<T | null>>): Promise<T | null> {
  return new Promise((resolve) => {
    let left = tries.length;
    if (!left) resolve(null);
    for (const t of tries) void t.then((r) => { if (r) resolve(r); else if (--left === 0) resolve(null); });
  });
}

/** This phone, as the computer lists it. The id stays on this phone. */
function device(): { id: string; name: string } {
  const kv = getDb().ctx.platform.kv;
  let id = kv.get('link', 'device');
  if (!id) { id = newId(); kv.set('link', 'device', id); }
  const c = (Platform.constants ?? {}) as { Model?: string; Brand?: string };
  const name = [c.Brand && !String(c.Model ?? '').toLowerCase().startsWith(c.Brand.toLowerCase()) ? c.Brand : '', c.Model].filter(Boolean).join(' ');
  return { id, name: name ? name.replace(/^\w/, (x) => x.toUpperCase()) : 'Phone' };
}

export const desktopLink = new DesktopLink();

AppState.addEventListener('change', (state) => { if (state === 'active') desktopLink.wake(); });

export type LainEngine = 'auto' | 'phone' | 'desktop';

/** The link's state, for screens. */
export function useDesktopLink(): LinkSnapshot {
  return useSyncExternalStore(desktopLink.subscribe, () => desktopLink.snapshot);
}
