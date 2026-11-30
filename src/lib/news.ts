// News from RSS and Atom feeds (all of NEWS_FEEDS, for everyone: there is no setting), with no
// account, key or server of ours. Used by Lain's `news` tool (on the phone) and by the "Breaking" bot
// (tools/breaking-bot.ts), which relays new headlines into the Feed. Only the feed request leaves
// the phone: no personal data, no search terms (topics are filtered here, after the download).
// Pure parsing and fetch code with no XML library: tested in Node (tests/assistant.test.ts).

export type NewsTopic = 'world' | 'tech' | 'science' | 'japan';

export type NewsFeed = { id: string; name: string; url: string; topic: NewsTopic };

/** Sources that answer without an account (checked 2026-11-22; Reuters closed its public feeds). */
export const NEWS_FEEDS: NewsFeed[] = [
  { id: 'bbc-world', name: 'BBC News', url: 'https://feeds.bbci.co.uk/news/world/rss.xml', topic: 'world' },
  { id: 'npr', name: 'NPR', url: 'https://feeds.npr.org/1001/rss.xml', topic: 'world' },
  { id: 'guardian-world', name: 'The Guardian', url: 'https://www.theguardian.com/world/rss', topic: 'world' },
  { id: 'aljazeera', name: 'Al Jazeera', url: 'https://www.aljazeera.com/xml/rss/all.xml', topic: 'world' },
  { id: 'dw', name: 'DW', url: 'https://rss.dw.com/rdf/rss-en-all', topic: 'world' },
  { id: 'france24', name: 'France 24', url: 'https://www.france24.com/en/rss', topic: 'world' },
  { id: 'nyt-world', name: 'The New York Times', url: 'https://rss.nytimes.com/services/xml/rss/nyt/World.xml', topic: 'world' },
  { id: 'bbc-tech', name: 'BBC Technology', url: 'https://feeds.bbci.co.uk/news/technology/rss.xml', topic: 'tech' },
  { id: 'verge', name: 'The Verge', url: 'https://www.theverge.com/rss/index.xml', topic: 'tech' },
  { id: 'ars', name: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/index', topic: 'tech' },
  { id: 'hn', name: 'Hacker News', url: 'https://hnrss.org/frontpage', topic: 'tech' },
  { id: 'techcrunch', name: 'TechCrunch', url: 'https://techcrunch.com/feed/', topic: 'tech' },
  { id: 'wired', name: 'WIRED', url: 'https://www.wired.com/feed/rss', topic: 'tech' },
  { id: 'sciencedaily', name: 'ScienceDaily', url: 'https://www.sciencedaily.com/rss/top/science.xml', topic: 'science' },
  { id: 'nasa', name: 'NASA', url: 'https://www.nasa.gov/news-release/feed/', topic: 'science' },
  { id: 'japantimes', name: 'The Japan Times', url: 'https://www.japantimes.co.jp/feed/', topic: 'japan' },
];

export type Headline = {
  title: string;
  url: string;
  /** The feed's name ("BBC News"). */
  source: string;
  feed: string;
  topic: NewsTopic;
  /** ms since 1970, or 0 when the feed has no date. */
  at: number;
  summary: string;
  /** An https picture, when the feed has one. */
  image?: string;
  /** The feed's own id for the item (its guid), else the link. */
  id: string;
};

// ---------------- parsing ----------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/** XML text (CDATA or escaped) → plain text, HTML stripped. */
export function plainText(raw: string): string {
  const cdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  // Escaped HTML (Guardian, NPR) decodes into tags, so tags go after decoding too.
  const once = decodeEntities(cdata.replace(/<[^>]+>/g, ' '));
  return decodeEntities(once.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

const tag = (item: string, name: string): string | null => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(item);
  return m ? m[1] : null;
};
const attr = (el: string, name: string): string | null => {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(el);
  return m ? decodeEntities(m[2] ?? m[3] ?? '') : null;
};

function linkOf(item: string): string {
  const rss = tag(item, 'link');
  if (rss && plainText(rss)) return plainText(rss);
  // Atom: <link rel="alternate" href="…"/> (rel defaults to alternate).
  const links = item.match(/<link\b[^>]*>/gi) ?? [];
  const alt = links.find((l) => { const rel = attr(l, 'rel'); return !rel || rel === 'alternate'; }) ?? links[0];
  return alt ? attr(alt, 'href') ?? '' : '';
}

/** Feeds that only list small thumbnails but serve bigger sizes at a predictable URL. */
function largerImage(url: string): string {
  // BBC: …/ace/standard/240/… and …/images/ic/240x135/… come in 976px too; the share picture
  // (…/ace/branded_news/1200/…) has a BBC NEWS badge, the same picture without it is …/standard/1200/.
  return url
    .replace(/^(https:\/\/ichef\.bbci\.co\.uk\/ace\/)branded_news\/(\d+)\//, '$1standard/$2/')
    // Only ever up: a 1200 px share picture stays 1200.
    .replace(/^(https:\/\/ichef\.bbci\.co\.uk\/ace\/(?:standard|ws)\/)(\d+)\//, (whole, head: string, size: string) => (Number(size) < 976 ? `${head}976/` : whole))
    .replace(/^(https:\/\/ichef\.bbci\.co\.uk\/images\/ic\/)(\d+)x\d+\//, (whole, head: string, w: string) => (Number(w) < 976 ? `${head}976x549/` : whole));
}

function imageOf(item: string): string | undefined {
  // Feeds often list several sizes (The Guardian: 140 then 460); take the widest.
  const candidates: { url: string; width: number }[] = [];
  const add = (url: string | null, width?: string | null) => { if (url) candidates.push({ url, width: Number(width) || 0 }); };
  for (const el of item.match(/<media:(thumbnail|content)\b[^>]*>/gi) ?? []) {
    const type = attr(el, 'type'); const medium = attr(el, 'medium');
    if (/thumbnail/i.test(el) || medium === 'image' || type?.startsWith('image/') || (!type && !medium)) add(attr(el, 'url'), attr(el, 'width'));
  }
  for (const el of item.match(/<enclosure\b[^>]*>/gi) ?? []) {
    if (attr(el, 'type')?.startsWith('image/')) add(attr(el, 'url'));
  }
  // Last resort: the first picture in the summary's HTML.
  const html = decodeEntities((tag(item, 'description') ?? tag(item, 'content:encoded') ?? tag(item, 'content') ?? tag(item, 'summary') ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
  const img = /<img\b[^>]*\ssrc\s*=\s*"([^"]+)"/i.exec(html);
  if (img) add(img[1]);
  const usable = candidates.filter((c) => /^https:\/\//.test(c.url) && c.url.length <= 500);
  // Stable sort: equal (or unknown) widths keep feed order.
  usable.sort((a, b) => b.width - a.width);
  return usable[0] ? largerImage(usable[0].url) : undefined;
}

function dateOf(item: string): number {
  for (const name of ['pubDate', 'published', 'updated', 'dc:date']) {
    const raw = tag(item, name);
    if (raw) { const t = Date.parse(plainText(raw)); if (Number.isFinite(t)) return t; }
  }
  return 0;
}

/** Every item in an RSS 2.0, RSS 1.0 (RDF) or Atom document, newest first. */
export function parseFeed(xml: string, feed: Pick<NewsFeed, 'id' | 'name' | 'topic'>): Headline[] {
  const out: Headline[] = [];
  for (const m of xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)) {
    const item = m[2];
    const title = plainText(tag(item, 'title') ?? '');
    const url = linkOf(item);
    if (!title || !/^https?:\/\//.test(url)) continue;
    let summary = plainText(tag(item, 'description') ?? tag(item, 'summary') ?? tag(item, 'content') ?? '');
    // Aggregators (Hacker News) put only "Article URL: … Comments URL: …" there.
    if (/^(Article URL|Comments URL):/i.test(summary)) summary = '';
    if (summary.length > 400) summary = `${summary.slice(0, 400).replace(/\s+\S*$/, '')}…`;
    const guid = plainText(tag(item, 'guid') ?? tag(item, 'id') ?? '') || url;
    out.push({ title: title.slice(0, 300), url, source: feed.name, feed: feed.id, topic: feed.topic, at: dateOf(item), summary, image: imageOf(item), id: guid });
  }
  return out.sort((a, b) => b.at - a.at);
}

// ---------------- fetching ----------------

/** Sites see this; nothing personal goes in it. */
export const NEWS_USER_AGENT = 'LainIO/1.0 (news reader)';

type Fetch = (url: string, init?: any) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export async function fetchFeed(feed: NewsFeed, options: { fetch?: Fetch; timeoutMs?: number } = {}): Promise<Headline[]> {
  const doFetch: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 8000);
  try {
    const res = await doFetch(feed.url, { headers: { 'User-Agent': NEWS_USER_AGENT, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' }, signal: abort.signal });
    if (!res.ok) throw new Error(`${feed.name} answered ${res.status}`);
    return parseFeed(await res.text(), feed);
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new Error(`${feed.name} didn't answer`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The article page's share picture (og:image, else twitter:image): what sites show in link
 * previews, usually 1000–2000 px wide where feeds list thumbnails. Skips pictures with a logo
 * stamped on them (The Guardian's "overlay" share cards).
 */
export function shareImageOf(html: string): string | undefined {
  const head = html.slice(0, 400_000);
  for (const name of ['og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'twitter:image:src']) {
    for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
      if ((attr(tag, 'property') ?? attr(tag, 'name'))?.toLowerCase() !== name) continue;
      const url = attr(tag, 'content')?.trim();
      if (url && /^https:\/\//.test(url) && url.length <= 1000 && !/[?&]overlay-/i.test(url) && !/\.svg(\?|$)/i.test(url)) return largerImage(url);
    }
  }
  return undefined;
}

/** Fetches a story's page and returns its share picture, or undefined (blocked, slow, none). */
export async function fetchShareImage(articleUrl: string, options: { fetch?: Fetch; timeoutMs?: number } = {}): Promise<string | undefined> {
  const doFetch: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 8000);
  try {
    const res = await doFetch(articleUrl, { headers: { 'User-Agent': NEWS_USER_AGENT, Accept: 'text/html' }, signal: abort.signal });
    return res.ok ? shareImageOf(await res.text()) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** "tech" / "technology" / "science" … → a topic; anything else is a search word. */
export function topicOf(raw: string): NewsTopic | null {
  const t = raw.toLowerCase();
  if (/\b(tech|technology|computers?|ai|gadgets?|internet|software)\b/.test(t)) return 'tech';
  if (/\b(science|space|nasa|research|health)\b/.test(t)) return 'science';
  if (/\b(japan|japanese|tokyo)\b/.test(t)) return 'japan';
  if (/\b(world|international|global|politics)\b/.test(t)) return 'world';
  return null;
}

const STOP = new Set(['the', 'a', 'an', 'news', 'about', 'on', 'in', 'of', 'any', 'latest', 'today', 'headlines', 'what', 'is', 'happening', 'with']);

/** Does `h` mention every word of `query` ("climate summit" → both words, any order)? */
export function matches(h: Headline, query: string): boolean {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !STOP.has(w));
  if (!words.length) return true;
  const hay = `${h.title} ${h.summary}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/**
 * Today's headlines from `feeds`: newest first, the same story once (by title), at most `limit`.
 * Topics take turns, and within a topic the freshest feeds go first, so a short list still draws
 * on every topic and no feed is stuck behind the ones listed before it.
 * `topic`: a topic ("tech") narrows to its feeds;
 * other words filter the headlines. Feeds that fail are left out and named in `failed`.
 */
export async function headlines(feeds: NewsFeed[], options: { topic?: string; limit?: number; fetch?: Fetch; now?: number; maxAgeMs?: number } = {}): Promise<{ items: Headline[]; failed: string[] }> {
  const query = (options.topic ?? '').trim();
  const topic = query ? topicOf(query) : null;
  let sources = feeds;
  if (topic) {
    sources = feeds.filter((f) => f.topic === topic);
    if (!sources.length) sources = NEWS_FEEDS.filter((f) => f.topic === topic);
  }
  const results = await Promise.allSettled(sources.map((f) => fetchFeed(f, { fetch: options.fetch })));
  const failed = sources.filter((_, i) => results[i].status === 'rejected').map((f) => f.name);
  const now = options.now ?? Date.now();
  const maxAge = options.maxAgeMs ?? 2 * 86_400_000;
  const seen = new Set<string>();
  const perFeed = results.map((r) => (r.status === 'fulfilled' ? r.value : [])
    .filter((h) => !h.at || now - h.at < maxAge)
    .filter((h) => topic || !query || matches(h, query)));
  // Feeds by topic, freshest first, then one from each topic in turn.
  const byTopic = new Map<NewsTopic, Headline[][]>();
  sources.forEach((f, i) => { if (perFeed[i].length) byTopic.set(f.topic, [...(byTopic.get(f.topic) ?? []), perFeed[i]]); });
  const groups = [...byTopic.values()].map((lists) => lists.sort((a, b) => b[0].at - a[0].at));
  const order: Headline[][] = [];
  for (let i = 0; groups.some((g) => i < g.length); i++) for (const g of groups) if (g[i]) order.push(g[i]);
  // Round-robin across feeds, so one busy feed doesn't fill the list.
  const merged: Headline[] = [];
  for (let i = 0; order.some((list) => i < list.length); i++) for (const list of order) if (list[i]) merged.push(list[i]);
  const items: Headline[] = [];
  for (const h of merged) {
    const key = h.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(h);
    if (items.length >= (options.limit ?? 5)) break;
  }
  return { items, failed };
}
