// "What did I miss?": Lain reads the Wired's recent posts and tells you what happened while you
// were away. Everything stays on the device: the posts come from Gun (already public), the
// summary comes from the on-device model, and "last caught up" is a local timestamp.
import { getDb, type LainDb, type Post } from '../../db/native';
import { timeAgo } from '../../lib/time';

/** Posts given to the model at most: E2B's context is small, the reply must stay quick, and fewer,
 * better posts make a summary instead of a list. */
const MAX_POSTS = 8;
const MAX_POST_CHARS = 180;
/** Headlines from news bots (@breaking) shown, as one line. */
const MAX_HEADLINES = 3;
/** With no "last caught up" yet, look back this far. */
const FIRST_LOOKBACK_MS = 24 * 3_600_000;
const COLLECT_MS = 4000;

/** Words that mean "catch me up" when said or typed to Lain. */
const CATCH_UP = /\b(what did i miss|what have i missed|catch me up|what'?s (new|happening|going on) (in|on) the wired|news from the wired)\b/i;
export const wantsCatchUp = (text: string) => CATCH_UP.test(text);

const seenNs = (db: LainDb) => `${db.session!.pub}:lain`;
export function lastCaughtUp(db: LainDb): number {
  return Number(db.ctx.platform.kv.get(seenNs(db), 'caughtUpAt')) || 0;
}
export function markCaughtUp(db: LainDb, at = Date.now()) {
  db.ctx.platform.kv.set(seenNs(db), 'caughtUpAt', String(at));
}

/** New public posts since `since` (not yours), newest first; resolves within COLLECT_MS. */
function collectSince(db: LainDb, since: number): Promise<Post[]> {
  return new Promise((resolve) => {
    let latest: Post[] = [];
    let stop: (() => void) | null = null;
    const finish = () => { clearTimeout(timer); clearTimeout(settle); stop?.(); resolve(latest); };
    const timer = setTimeout(finish, COLLECT_MS);
    let settle: ReturnType<typeof setTimeout> | undefined;
    const days = Math.min(7, Math.max(2, Math.ceil((Date.now() - since) / 86_400_000) + 1));
    stop = db.social.subscribeDiscovery((posts) => {
      latest = posts.filter((p) => p.createdAt > since && p.author !== db.session?.pub);
      // Posts arrive in bursts; wait for a quiet moment rather than the whole timeout.
      clearTimeout(settle);
      settle = setTimeout(finish, 900);
    }, { days });
  });
}

/** Accounts that post automatically: "Bob (bot)", or a bio that says "I'm a bot" (@breaking). */
export const isBot = (profile: { name?: string; bio?: string; username?: string } | null) =>
  Boolean(profile && /\bbots?\b|\(bot\)/i.test(`${profile.name ?? ''} ${profile.bio ?? ''}`));

/** Posts that say nothing on their own: a bare relay, or a few characters with nothing attached. */
const isEmpty = (post: Post) => (!post.body.trim() && (post.repostOf || (!post.media?.length && !post.link))) || (post.body.trim().length < 4 && !post.media?.length && !post.link);

/** Who you follow (pubs), or an empty set if it doesn't answer quickly. */
function followingOf(db: LainDb): Promise<Set<string>> {
  return new Promise((resolve) => {
    let stop: (() => void) | null = null;
    let last: string[] = [];
    const done = () => { clearTimeout(timer); stop?.(); resolve(new Set(last)); };
    const timer = setTimeout(done, 1500);
    stop = db.social.subscribeFollowing((pubs) => { last = pubs; });
  });
}

/**
 * The new posts since `since`, filtered and ranked for a summary: people you follow first, then
 * posts with something to them (text, a photo, a link); bots' posts and empty ones left out, except
 * news bots' headlines, which come as one short line. `count`: the posts worth mentioning.
 */
export async function newSignals(db: LainDb, since: number): Promise<{ lines: string; count: number }> {
  const [posts, following] = await Promise.all([collectSince(db, since), followingOf(db)]);
  if (!posts.length) return { lines: '', count: 0 };
  const profiles = new Map<string, Awaited<ReturnType<typeof db.profiles.get>> | null>();
  for (const pub of new Set(posts.map((p) => p.author))) profiles.set(pub, await db.profiles.get(pub).catch(() => null));
  const people: Post[] = [];
  const headlines: string[] = [];
  for (const post of posts) {
    const author = profiles.get(post.author) ?? null;
    if (isBot(author)) {
      if (post.link?.title && headlines.length < MAX_HEADLINES) headlines.push(post.link.title.slice(0, 110));
      continue;
    }
    if (!isEmpty(post)) people.push(post);
  }
  const weight = (p: Post) => (following.has(p.author) ? 2 : 0) + (p.media?.length || p.link ? 1 : 0) + (p.body.length > 40 ? 1 : 0);
  const shown = people.map((p, i) => ({ p, i })).sort((a, b) => weight(b.p) - weight(a.p) || a.i - b.i).slice(0, MAX_POSTS).map((x) => x.p);
  const lines = shown.map((post) => {
    const author = profiles.get(post.author);
    const who = author ? `@${author.username}${following.has(post.author) ? ' (you follow them)' : ''}` : 'someone';
    const parts = [post.body.replace(/\s+/g, ' ').trim().slice(0, MAX_POST_CHARS)];
    if (post.media?.length) parts.push(post.media.some((m) => m.mime?.startsWith('video/')) ? '[video]' : `[${post.media.length} photo${post.media.length > 1 ? 's' : ''}]`);
    if (post.link) parts.push(`[link: ${post.link.title || post.link.url}]`);
    if (post.replyTo) parts.unshift('(a reply)');
    return `- ${who}, ${timeAgo(post.createdAt)}: ${parts.filter(Boolean).join(' ')}`;
  });
  if (people.length > shown.length) lines.push(`(and ${people.length - shown.length} smaller posts not listed)`);
  if (headlines.length) lines.push(`News relayed by @breaking (a bot): ${headlines.join(' · ')}`);
  return { lines: lines.join('\n'), count: shown.length + (headlines.length ? 1 : 0) };
}

/** Where a catch-up starts: the last one, or a day ago. */
export const catchUpSince = (db: LainDb) => lastCaughtUp(db) || Date.now() - FIRST_LOOKBACK_MS;

/**
 * Builds the model prompt for a catch-up, or null when nothing happened. `count` is how many posts
 * were new (the prompt may hold fewer).
 */
export async function buildDigest(): Promise<{ prompt: string | null; count: number; since: number }> {
  const db = getDb();
  if (!db.session) return { prompt: null, count: 0, since: 0 };
  const since = catchUpSince(db);
  const { lines, count } = await newSignals(db, since);
  if (!count) return { prompt: null, count: 0, since };
  const prompt = [
    `[The Wired since ${timeAgo(since)}: the posts worth knowing about, most important first]`,
    lines,
    '',
    'I was away. Sum up what happened in the Wired in your own voice: two to four short sentences, the way a friend would tell me. '
      + 'Start with what matters most (people I follow, real conversations, anything I should look at), and group similar posts instead of listing them. '
      + 'Skip small talk and greetings. Give the news one short sentence at most. Mention people by their @name. Only talk about the posts above; don’t invent any.',
  ].join('\n');
  return { prompt, count, since };
}
