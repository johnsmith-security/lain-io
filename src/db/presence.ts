// "Who's in the Wired": a heartbeat in your own signed space, read by the people you follow.
//
//   ~pub/presence                     JSON {v:1, at}                     public       (privatePresence off)
//                                     JSON {v:1, g, c: SEA.encrypt({at}, K_g)}   (privatePresence on)
//   ~pub/presenceKeys/<sha(viewer)>   SEA.encrypt(K_g, SEA.secret(viewer.epub, pair))
//   ~pub/epub                         the account's encryption pub (where Gun's user.create puts it;
//                                     auth(pair) never writes it, so each session publishes it)
//
// Settings decide what is published:
//   showActivity off     nothing (presence is cleared): nobody sees you online.
//   privatePresence on   only "connections" (the people you follow) get the key, so only they can
//                        read the timestamp. K_g is derived from your private key and a generation g,
//                        so every device of the account derives the same key. Unfollowing someone
//                        starts a new generation and re-shares it with everyone else, so the person
//                        you dropped can't read your heartbeat any more.
//
// A heartbeat is written every HEARTBEAT_MS while the app runs; someone counts as online when their
// last heartbeat is younger than ONLINE_MS. Seeing others works whatever your own settings are.

import { safeJson } from './encoding';
import {
  type Ctx, SEA, accountNs, collectMap, decryptWith, encryptFor, meNode, putAck, readOnce, requirePair, sha256, sha256url, subscribeLeaf, subscribeMap, userNode,
} from './graph';
import type { SettingsStore } from './settings';
import type { SEAPair, Unsubscribe } from './types';

export const HEARTBEAT_MS = 60_000;
/** A little over two heartbeats, so one dropped write doesn't flicker someone offline. */
export const ONLINE_MS = 150_000;

type Stored = { v: 1; at?: number; g?: number; c?: string };

export const isOnline = (at: number | null | undefined, now = Date.now()) => Boolean(at && now - at < ONLINE_MS && at - now < ONLINE_MS);

const presenceKey = async (pair: SEAPair, g: number) => sha256(`${pair.epriv}:lain-presence:${g}`);

/** One live subscription per watched person, shared by every row that shows them. */
type Watch = { at: number | null; listeners: Set<(at: number | null) => void>; stop: Unsubscribe };

export class Presence {
  private timer: ReturnType<typeof setInterval> | null = null;
  private stops: Unsubscribe[] = [];
  private generation = 0;
  private follows = new Set<string>();
  private watches = new Map<string, Watch>();
  private epubs = new Map<string, Promise<string | null>>();
  /** Opened presence keys by `${pub}:${g}`. */
  private keys = new Map<string, string>();

  constructor(private ctx: Ctx, private settings: SettingsStore) {}

  /** Called on sign-in. Publishes now, then every HEARTBEAT_MS, and follows setting and follow changes. */
  start() {
    this.stop();
    const { session } = requirePair(this.ctx);
    this.generation = Number(this.ctx.platform.kv.get(accountNs(this.ctx, 'presence'), 'g')) || 0;
    // Others need our epub to share their key with us and to open ours.
    void this.publishEpub().catch(() => {});
    // Another device may have started a newer generation (after an unfollow there): adopt it.
    this.stops.push(subscribeLeaf(meNode(this.ctx).get('presence'), (raw) => {
      const g = Number(safeJson<Stored>(raw)?.g) || 0;
      if (g > this.generation) { this.generation = g; this.saveGeneration(); }
    }));
    let ready = false;
    this.stops.push(subscribeMap(userNode(this.ctx, session.pub).get('follows'), (pub, value) => {
      const following = Boolean(safeJson(value));
      if (following && !this.follows.has(pub)) {
        this.follows.add(pub);
        if (ready && this.isPrivate()) void this.shareKey(pub).catch(() => {});
      } else if (!following && this.follows.delete(pub) && ready && this.isPrivate()) {
        void this.rotate().catch(() => {});
      }
    }));
    let last = this.mode();
    this.stops.push(this.settings.subscribe(() => {
      const next = this.mode();
      if (next === last) return;
      last = next;
      void this.beat().catch(() => {});
      if (ready && next === 'private') void this.shareAll().catch(() => {});
    }));
    // Give the follows list a moment to arrive before sharing keys with it.
    const boot = setTimeout(() => {
      ready = true;
      if (this.isPrivate()) void this.shareAll().catch(() => {});
      void this.beat().catch(() => {});
    }, 1500);
    this.stops.push(() => clearTimeout(boot));
    this.timer = setInterval(() => { void this.beat().catch(() => {}); }, HEARTBEAT_MS);
  }

  stop() {
    this.keys.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const s of this.stops) s();
    this.stops = [];
    this.follows.clear();
  }

  /** Publish a heartbeat now (also call when the app comes back to the foreground). */
  async beat(): Promise<void> {
    if (!this.ctx.pair) return;
    const node = meNode(this.ctx).get('presence');
    const mode = this.mode();
    if (mode === 'hidden') { await putAck(node, null); return; }
    const at = Date.now();
    if (mode === 'public') { await putAck(node, JSON.stringify({ v: 1, at })); return; }
    const key = await presenceKey(this.ctx.pair, this.generation);
    await putAck(node, JSON.stringify({ v: 1, g: this.generation, c: await encryptFor({ at }, key) }));
  }

  /** Last heartbeat of `pub` (ms), or null when hidden, unreadable or never seen. Live. */
  subscribe(pub: string, cb: (at: number | null) => void): Unsubscribe {
    let watch = this.watches.get(pub);
    if (!watch) {
      const fresh: Watch = { at: null, listeners: new Set(), stop: () => {} };
      let version = 0;
      let latest: unknown;
      const refresh = () => {
        const mine = ++version;
        void this.read(pub, latest).then((at) => {
          if (mine !== version) return;
          fresh.at = at;
          for (const l of fresh.listeners) l(at);
        });
      };
      const stops = [subscribeLeaf(userNode(this.ctx, pub).get('presence'), (raw) => { latest = raw; refresh(); })];
      // A private heartbeat can arrive before its key (or the key changes after an unfollow and
      // re-follow): watch our key slot too, and decode again when it changes.
      const me = this.ctx.pair?.pub;
      let closed = false;
      if (me) {
        void sha256url(me).then((slot) => {
          if (closed) return;
          stops.push(subscribeLeaf(userNode(this.ctx, pub).get('presenceKeys').get(slot), () => {
            for (const k of [...this.keys.keys()]) if (k.startsWith(`${pub}:`)) this.keys.delete(k);
            if (latest !== undefined) refresh();
          }));
        });
      }
      fresh.stop = () => { closed = true; for (const s of stops) s(); };
      this.watches.set(pub, fresh);
      watch = fresh;
    }
    const w = watch;
    w.listeners.add(cb);
    cb(w.at);
    return () => {
      w.listeners.delete(cb);
      if (!w.listeners.size) { w.stop(); this.watches.delete(pub); }
    };
  }

  /** Account deletion: remove the heartbeat and every shared key. */
  async wipeMine(): Promise<void> {
    this.stop();
    await putAck(meNode(this.ctx).get('presence'), null, 3000);
    const keys = await collectMap(meNode(this.ctx).get('presenceKeys'), { idleMs: 800, maxMs: 6000 });
    for (const k of keys.keys()) await putAck(meNode(this.ctx).get('presenceKeys').get(k), null, 3000);
  }

  // ---------- internals ----------

  private mode(): 'hidden' | 'public' | 'private' {
    const s = this.settings.get();
    if (!s.showActivity) return 'hidden';
    return s.privatePresence ? 'private' : 'public';
  }
  private isPrivate() { return this.mode() === 'private'; }
  private saveGeneration() { this.ctx.platform.kv.set(accountNs(this.ctx, 'presence'), 'g', String(this.generation)); }

  private epubOf(pub: string): Promise<string | null> {
    let p = this.epubs.get(pub);
    if (!p) {
      p = readOnce<string>(userNode(this.ctx, pub).get('epub'), this.ctx.config.readTimeoutMs).then((v) => (typeof v === 'string' && v ? v : null));
      this.epubs.set(pub, p);
      void p.then((v) => { if (!v) this.epubs.delete(pub); });
    }
    return p;
  }

  /** Decodes someone's presence value into a timestamp, decrypting it when it's private. */
  private async read(pub: string, raw: unknown): Promise<number | null> {
    const data = safeJson<Stored>(raw);
    if (!data || data.v !== 1) return null;
    if (typeof data.at === 'number') return data.at;
    if (typeof data.c !== 'string' || !this.ctx.pair) return null;
    const pair = this.ctx.pair;
    const cacheKey = `${pub}:${data.g}`;
    let key = this.keys.get(cacheKey);
    if (!key) {
      const epub = await this.epubOf(pub);
      if (!epub) return null;
      const box = await readOnce(userNode(this.ctx, pub).get('presenceKeys').get(await sha256url(pair.pub)), this.ctx.config.readTimeoutMs);
      const secret = await SEA.secret(epub, pair);
      if (!secret) return null;
      const opened = await decryptWith<string>(box, secret);
      if (typeof opened !== 'string') return null;   // not shared with us (or not yet)
      key = opened;
      this.keys.set(cacheKey, key);
    }
    const inner = await decryptWith<{ at: number }>(data.c, key);
    return typeof inner?.at === 'number' ? inner.at : null;
  }

  private async publishEpub() {
    const { pair } = requirePair(this.ctx);
    const node = meNode(this.ctx).get('epub');
    if ((await readOnce(node, this.ctx.config.readTimeoutMs)) !== pair.epub) await putAck(node, pair.epub);
  }

  /** Gives `viewer` the current generation's key, sealed so only they can open it. */
  private async shareKey(viewer: string): Promise<void> {
    const pair = this.ctx.pair;
    if (!pair) return;
    const ns = accountNs(this.ctx, 'presence-shared');
    if (this.ctx.platform.kv.get(ns, viewer) === String(this.generation)) return;
    const epub = await this.epubOf(viewer);
    if (!epub) return;
    const secret = await SEA.secret(epub, pair);
    if (!secret) return;
    const box = await encryptFor(await presenceKey(pair, this.generation), secret);
    await putAck(meNode(this.ctx).get('presenceKeys').get(await sha256url(viewer)), box);
    this.ctx.platform.kv.set(ns, viewer, String(this.generation));
  }

  private async shareAll() { for (const pub of [...this.follows]) await this.shareKey(pub); }

  /** New generation after an unfollow: the dropped person keeps only an old, unused key. */
  private async rotate() {
    this.generation = Math.max(this.generation + 1, Date.now());
    this.saveGeneration();
    this.ctx.platform.kv.clearPrefix(accountNs(this.ctx, 'presence-shared'));
    await this.beat();
    await this.shareAll();
  }
}
