// "Breaking", a bot account that relays news headlines into the Feed ("The Wired").
//   npm run bot:breaking               keeps running: checks the feeds every 15 minutes
//   npm run bot:breaking -- --once     one round, then exits (for cron / launchd)
//   npm run bot:breaking -- --dry      prints what it would post; no account, nothing posted
// Feeds come from src/lib/news.ts (the same catalog Lain's `news` tool reads). Each round it
// posts at most BREAKING_PER_ROUND new stories, taking turns between feeds, skipping stories
// older than BREAKING_MAX_AGE_H hours and the same headline from a second source. The first
// round only posts the few newest, so starting it never floods the Feed.
// Pictures: the bot downloads the story's picture once and attaches it as post media (Lain's own
// media host), so phones scrolling past never contact the news site. It prefers the article's
// share picture (og:image, usually 1000–2000 px) over the feed's, which is often a thumbnail.
// Env (optional): BREAKING_FEEDS=bbc-world,npr,… BREAKING_EVERY_MIN=15 BREAKING_PER_ROUND=2
//   BREAKING_MAX_AGE_H=6 BREAKING_PICTURES=off (link cards only) BREAKING_USERNAME=breaking BREAKING_PASSWORD=…
// State (keys, what it has posted, its generated password) persists in tools/.breaking-state.json
// (gitignored, mode 600).

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { LainDb, MediaRef } from '../src/db';
import { NEWS_FEEDS, fetchFeed, fetchShareImage, type Headline, type NewsFeed, NEWS_USER_AGENT } from '../src/lib/news';
import { connect, gradientPng, log, revokeStaleDevices } from './bot-kit';

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry');
const ONCE = args.has('--once') || DRY;
const env = process.env;
const USERNAME = env.BREAKING_USERNAME ?? 'breaking';
const STATE = env.BREAKING_STATE ?? path.join(__dirname, '.breaking-state.json');
const EVERY_MS = Math.max(5, Number(env.BREAKING_EVERY_MIN ?? 15)) * 60_000;
const PER_ROUND = Math.max(1, Math.min(10, Number(env.BREAKING_PER_ROUND ?? 2)));
const FIRST_ROUND = Math.min(PER_ROUND, 3);
const PICTURES = !/^(off|0|false|no)$/i.test(env.BREAKING_PICTURES ?? '');
const MAX_AGE_MS = Math.max(1, Number(env.BREAKING_MAX_AGE_H ?? 6)) * 3_600_000;
const KEEP_MS = 4 * 86_400_000; // how long it remembers what it saw
const DEFAULT_FEEDS = ['bbc-world', 'npr', 'guardian-world', 'aljazeera', 'verge', 'ars', 'sciencedaily'];
const FEED_IDS: string[] = env.BREAKING_FEEDS ? env.BREAKING_FEEDS.split(',').map((s: string) => s.trim()).filter(Boolean) : DEFAULT_FEEDS;
const FEEDS: NewsFeed[] = FEED_IDS
  .map((id: string) => { const f = NEWS_FEEDS.find((x) => x.id === id); if (!f) log(`unknown feed "${id}" (ids are in src/lib/news.ts)`); return f; })
  .filter((f): f is NewsFeed => Boolean(f));

const SEEN = 'breaking:seen';
const TITLES = 'breaking:titles';
const ACCOUNT = 'breaking:account';
const titleKey = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 120);
const itemKey = (h: Headline) => `${h.feed}|${h.id}`.slice(0, 300);

type Memory = { get(ns: string, k: string): string | null; set(ns: string, k: string, v: string): void; del(ns: string, k: string): void; list(ns: string): Array<{ key: string; value: string }> };

/** Memory for --dry (nothing is kept). */
const scratch = (): Memory => {
  const m = new Map<string, string>();
  return { get: (ns, k) => m.get(`${ns}\n${k}`) ?? null, set: (ns, k, v) => { m.set(`${ns}\n${k}`, v); }, del: (ns, k) => { m.delete(`${ns}\n${k}`); }, list: () => [] };
};

// ---------------- pictures ----------------

/** Image type and size from the first bytes (JPEG, PNG, WebP, GIF), or null. */
export function sniffImage(b: Uint8Array): { mime: string; width?: number; height?: number } | null {
  const u16 = (i: number) => (b[i] << 8) | b[i + 1];
  const le16 = (i: number) => b[i] | (b[i + 1] << 8);
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { mime: 'image/png', width: (u16(16) << 16) | u16(18), height: (u16(20) << 16) | u16(22) };
  }
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { mime: 'image/gif', width: le16(6), height: le16(8) };
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    const kind = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (kind === 'VP8 ') return { mime: 'image/webp', width: le16(26) & 0x3fff, height: le16(28) & 0x3fff };
    if (kind === 'VP8L') { const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24); return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }; }
    if (kind === 'VP8X') return { mime: 'image/webp', width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    return { mime: 'image/webp' };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { mime: 'image/jpeg', height: u16(i + 5), width: u16(i + 7) };
      i += 2 + u16(i + 2);
    }
    return { mime: 'image/jpeg' };
  }
  return null;
}

type Picture = { bytes: Uint8Array; mime: string; width?: number; height?: number; url: string };

/** Downloads one picture; undefined when it fails or isn't a usable image. */
async function download(url: string): Promise<Picture | undefined> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10_000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': NEWS_USER_AGENT }, signal: abort.signal });
    if (!res.ok) return undefined;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > 3 * 1024 * 1024 || bytes.length < 500) return undefined;
    const image = sniffImage(bytes);
    return image ? { bytes, url, ...image } : undefined;
  } catch (error) {
    log(`  picture skipped (${(error as Error).message})`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The story's best picture: the article's share picture (usually 1000–2000 px, when the site lets
 * us read the page) or the feed's (often a 140–400 px thumbnail), whichever is wider.
 */
async function bestPicture(h: Headline): Promise<Picture | undefined> {
  const share = await fetchShareImage(h.url);
  const [fromPage, fromFeed] = await Promise.all([
    share ? download(share) : undefined,
    h.image && h.image !== share ? download(h.image) : undefined,
  ]);
  if (!fromPage || !fromFeed) return fromPage ?? fromFeed;
  // Some feeds (The Verge, WIRED) carry a bigger picture than the page's share card.
  return (fromFeed.width ?? 0) > (fromPage.width ?? 0) ? fromFeed : fromPage;
}

async function picture(db: LainDb, h: Headline): Promise<MediaRef | undefined> {
  const p = await bestPicture(h);
  if (!p) return undefined;
  try {
    return await db.media.upload(p.bytes, { mime: p.mime, ...(p.width && p.height ? { width: p.width, height: p.height } : {}) });
  } catch (error) {
    log(`  picture not uploaded (${(error as Error).message})`);
    return undefined;
  }
}

// ---------------- the account ----------------

async function signIn(db: LainDb) {
  const kv = db.ctx.platform.kv;
  if (db.session) { log(`restored session @${db.session.username}`); return; }
  const password = env.BREAKING_PASSWORD ?? kv.get(ACCOUNT, 'password') ?? randomBytes(24).toString('base64url');
  if (await db.isUsernameAvailable(USERNAME)) {
    kv.set(ACCOUNT, 'password', password); // before signing up, so a crash can't lose it
    await db.signUp({ username: USERNAME, password });
    const names = [...new Set(FEEDS.map((f) => f.name))];
    await db.profiles.updateMine({
      name: 'Breaking',
      bio: `Headlines from public news feeds (${names.slice(0, 4).join(', ')}${names.length > 4 ? '…' : ''}), relayed into the Wired. I’m a bot: I don’t read replies or messages.`,
      accent: '#ff4fd8',
    });
    try {
      await db.media.setAvatar(gradientPng(7, { width: 256, height: 256, from: [255, 40, 70], to: [40, 10, 60] }), 'image/png', (avatar) => db.profiles.updateMine({ avatar }));
    } catch (error) { log('avatar skipped:', (error as Error).message); }
    log(`signed up as @${USERNAME}`);
  } else {
    await db.signIn({ username: USERNAME, password });
    log(`signed in as @${USERNAME}`);
  }
}

// ---------------- a round ----------------

/** Which new stories to post this round: taking turns between feeds, newest first in each. */
function pick(lists: Headline[][], memory: Memory, now: number, max: number): Headline[] {
  const fresh = lists.map((list) => list.filter((h) => h.at && now - h.at < MAX_AGE_MS && h.at <= now + 600_000
    && !memory.get(SEEN, itemKey(h)) && !memory.get(TITLES, titleKey(h.title))));
  const picked: Headline[] = [];
  const titles = new Set<string>();
  for (let i = 0; picked.length < max && fresh.some((l) => i < l.length); i++) {
    for (const list of fresh) {
      const h = list[i];
      if (!h || titles.has(titleKey(h.title))) continue;
      titles.add(titleKey(h.title));
      picked.push(h);
      if (picked.length >= max) break;
    }
  }
  return picked.sort((a, b) => a.at - b.at); // oldest first, so the Feed reads newest on top
}

function postText(h: Headline): string {
  const summary = h.summary && h.summary.toLowerCase() !== h.title.toLowerCase() ? h.summary : '';
  // The link card under the post shows the headline; the text says what the story is.
  return summary ? (summary.length > 280 ? `${summary.slice(0, 280).replace(/\s+\S*$/, '')}…` : summary) : h.title;
}

async function round(db: LainDb | null, memory: Memory, first: boolean) {
  const now = Date.now();
  const results = await Promise.allSettled(FEEDS.map((f) => fetchFeed(f, { timeoutMs: 12_000 })));
  const lists = results.map((r, i) => {
    if (r.status === 'rejected') { log(`  ${FEEDS[i].name}: ${(r.reason as Error).message}`); return []; }
    return r.value;
  });
  const total = lists.reduce((n, l) => n + l.length, 0);
  const picked = pick(lists, memory, now, first ? FIRST_ROUND : PER_ROUND);
  if (first) {
    // Everything already out there counts as seen: only the few newest get posted.
    for (const list of lists) for (const h of list) if (!picked.includes(h)) memory.set(SEEN, itemKey(h), String(now));
  }
  log(`round: ${total} headlines from ${lists.filter((l) => l.length).length}/${FEEDS.length} feeds, posting ${picked.length}`);
  for (const h of picked) {
    if (!db) {
      const p = PICTURES ? await bestPicture(h) : undefined;
      log(`  [dry] ${h.source} · ${new Date(h.at).toISOString().slice(11, 16)} · ${h.title}${p ? ` [picture ${p.width ?? '?'}×${p.height ?? '?'} ${p.mime.slice(6)} ${(p.bytes.length / 1024) | 0} KB]` : ' [no picture]'}\n        ${h.url}${p ? `\n        ${p.url.slice(0, 140)}` : ''}`);
    } else {
      try {
        const media = PICTURES ? await picture(db, h) : undefined;
        await db.social.createPost(postText(h), { link: { url: h.url, provider: 'link', title: h.title, author: h.source }, ...(media ? { media: [media] } : {}) });
        log(`  posted ${h.source}: ${h.title.slice(0, 80)}${media ? ' [picture]' : ''}`);
      } catch (error) {
        log(`  post failed (${h.source}): ${(error as Error).message}`);
        continue; // try it again next round
      }
    }
    memory.set(SEEN, itemKey(h), String(now));
    memory.set(TITLES, titleKey(h.title), String(now));
  }
  for (const ns of [SEEN, TITLES]) for (const e of memory.list(ns)) if (now - Number(e.value) > KEEP_MS) memory.del(ns, e.key);
}

async function main() {
  if (!FEEDS.length) throw new Error('No feeds: set BREAKING_FEEDS to ids from src/lib/news.ts');
  log(`feeds: ${FEEDS.map((f) => f.name).join(', ')}`);
  let db: LainDb | null = null;
  let memory: Memory = scratch();
  if (!DRY) {
    const connection = await connect(STATE);
    db = connection.db;
    log(`relay ${connection.peers.join(', ')}`);
    await signIn(db);
    await revokeStaleDevices(db);
    memory = db.ctx.platform.kv;
    log(`pub ${db.session!.pub.slice(0, 16)}…`);
  }
  let first = memory.list(SEEN).length === 0;
  // A restart (an update, a crash) doesn't post early: the next round waits out the interval.
  const since = Date.now() - Number(memory.get(ACCOUNT, 'lastRound') ?? 0);
  if (!ONCE && !first && since < EVERY_MS) {
    log(`last round ${Math.round(since / 60_000)} min ago; next in ${Math.round((EVERY_MS - since) / 60_000)} min`);
    await new Promise((r) => setTimeout(r, EVERY_MS - since));
  }
  for (;;) {
    await round(db, memory, first).catch((error) => log('round failed:', (error as Error).message));
    if (!DRY) memory.set(ACCOUNT, 'lastRound', String(Date.now()));
    first = false;
    if (ONCE) break;
    await new Promise((r) => setTimeout(r, EVERY_MS));
  }
  // Let the state file and Gun acks flush before exiting.
  await new Promise((r) => setTimeout(r, 1500));
  process.exit(0);
}

if (require.main === module) main().catch((error) => { console.error(error); process.exit(1); });
