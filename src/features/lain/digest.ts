// "What did I miss?": Lain reads the Wired's recent posts and tells you what happened while you
// were away. Everything stays on the device: the posts come from Gun (already public), the
// summary comes from the on-device model, and "last caught up" is a local timestamp.
import { getDb, type LainDb, type Post } from '../../db/native';
import { timeAgo } from '../../lib/time';

/** Posts given to the model at most: E2B's context is small, and the reply must stay quick. */
const MAX_POSTS = 15;
const MAX_POST_CHARS = 220;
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

/** The new posts since `since` as short lines for the model (at most MAX_POSTS). */
export async function newSignals(db: LainDb, since: number): Promise<{ lines: string; count: number }> {
  const posts = await collectSince(db, since);
  if (!posts.length) return { lines: '', count: 0 };
  const shown = posts.slice(0, MAX_POSTS);
  const lines = await Promise.all(shown.map(async (post) => {
    const author = await db.profiles.get(post.author).catch(() => null);
    const who = author ? `@${author.username}` : 'someone';
    const parts = [post.body.replace(/\s+/g, ' ').trim().slice(0, MAX_POST_CHARS)];
    if (post.media?.length) parts.push(post.media.some((m) => m.mime?.startsWith('video/')) ? '[video]' : `[${post.media.length} photo${post.media.length > 1 ? 's' : ''}]`);
    if (post.link) parts.push(`[link: ${post.link.title || post.link.url}]`);
    if (post.repostOf && !post.body) parts.push('[relayed a post]');
    return `- ${who}, ${timeAgo(post.createdAt)}: ${parts.filter(Boolean).join(' ')}`;
  }));
  const more = posts.length > shown.length ? `\n(and ${posts.length - shown.length} older ones not listed)` : '';
  return { lines: lines.join('\n') + more, count: posts.length };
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
    `[The Wired since ${timeAgo(since)}: ${count} new signal${count > 1 ? 's' : ''}, newest first]`,
    lines,
    '',
    'I was away. In your own voice, tell me what happened in the Wired: the main threads and anything I should look at. '
      + 'Mention people by their @name. Only talk about the posts above; don’t invent any. Keep it under 100 words.',
  ].join('\n');
  return { prompt, count, since };
}
