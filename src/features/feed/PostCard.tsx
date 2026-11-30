import { themedStyles } from '../../theme/themedStyles';
// A post in the feed: author, text, media, link, repost, and like / relay actions.
import React, { useState } from 'react';
import { Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { useLikes, usePost, useProfile, useReposts } from '../../db/hooks';
import { getDb, shortFingerprint, type Post, type Report } from '../../db/native';
import { showError } from '../../lib/alerts';
import { timeAgo } from '../../lib/time';
import { C } from '../../theme/colors';
import { common } from '../../theme/common';
import { AvatarFace } from '../../ui/AvatarFace';
import { popup, toast } from '../../ui/Popup';
import { ReportPanel } from '../../ui/ReportPanel';
import { DecayFrame, DecayText, LifeMeter, decayOf, usePostLife } from './Decay';
import { LinkCard } from './LinkCard';
import { MediaGrid } from './MediaGrid';

function PostContent({ post, showSensitive, decay = 0 }: { post: Post; showSensitive: boolean; decay?: number }) {
  return (
    <>
      {post.body ? <DecayText text={post.body} decay={decay} style={common.body} /> : null}
      {post.media ? <MediaGrid media={post.media} showSensitive={showSensitive} /> : null}
      {post.link ? <LinkCard link={post.link} /> : null}
    </>
  );
}

/** The original post inside a repost. */
function RepostedPost({ postRef, showSensitive }: { postRef: string; showSensitive: boolean }) {
  const original = usePost(postRef);
  const author = useProfile(original?.author ?? null);
  if (!original) return <View style={styles.repostBox}><Text style={common.emptyText}>This post is no longer available.</Text></View>;
  return (
    <View style={styles.repostBox}>
      <Text style={styles.repostAuthor}>{author?.name ?? '…'}  <Text style={styles.handle}>@{author?.username ?? shortFingerprint(original.author)}  ·  {timeAgo(original.createdAt)}</Text></Text>
      <PostContent post={original} showSensitive={showSensitive} />
    </View>
  );
}

export function PostCard({ post, showSensitive, me }: { post: Post; showSensitive: boolean; me: string }) {
  const author = useProfile(post.author);
  // A bare repost (no own text/media) is liked and relayed as the original.
  const target = post.repostOf && !post.body && !post.media && !post.link ? post.repostOf : post.ref;
  const likes = useLikes(target);
  const reposts = useReposts(target);
  const ownTarget = target.startsWith(`${me}/`);
  const accent = author?.accent ?? C.violet;
  const name = author?.name ?? author?.username ?? '…';
  const handle = author ? `@${author.username}${author.verified === false ? ' · unverified' : ''}` : `@${shortFingerprint(post.author)}`;
  const like = () => { likes.toggle().catch(showError('Like failed')); };
  const relay = () => { if (!ownTarget) reposts.toggle().catch(showError('Relay failed')); };
  const mine = post.author === me;
  // Retention: a bare repost lives and dies with the original, so it shows the original's life.
  const life = usePostLife(target === post.ref ? post : { ...post, ref: target });
  const decay = decayOf(life);
  const [reporting, setReporting] = useState(false);
  const [sending, setSending] = useState(false);
  // ··· menu: report / block for other people's posts, delete for your own (Play & App Store UGC rules).
  const who = author ? `@${author.username}` : 'the author';
  const text = post.body?.trim();
  const share = text ? [{ icon: '↗', label: 'Share text', hint: 'Send it to another app', onPress: () => { void Share.share({ message: `${text}\n\n— ${name} (${who}) on Lain IO` }).catch(() => undefined); } }] : [];
  const menu = () => {
    const subtitle = `${handle}  ·  ${timeAgo(post.createdAt)}`;
    if (mine) {
      popup.menu({ title: 'Your post', subtitle, items: [
        ...share,
        { icon: '✕', label: 'Delete post', hint: 'Removes it from the Wired for everyone', destructive: true, onPress: () => {
          void popup.confirm({ title: 'Delete this post?', message: 'It disappears from every feed and the relays. This can’t be undone.', confirm: 'Delete', destructive: true })
            .then((ok) => { if (ok) getDb().social.deletePost(post.id).then(() => toast.show({ title: 'Post deleted', tone: 'success' })).catch(showError('Couldn’t delete')); });
        } },
      ] });
      return;
    }
    popup.menu({ title: name, subtitle, items: [
      ...share,
      { icon: '⚑', label: 'Report post', hint: 'Moderators review it within 24 hours', onPress: () => setReporting(true) },
      { icon: '⊘', label: `Block ${who}`, hint: 'Hide their posts and stop their messages', destructive: true, onPress: () => {
        void popup.confirm({ title: `Block ${who}?`, message: 'You won’t see their posts and they can’t message you. You can unblock them in Settings.', confirm: 'Block', destructive: true })
          .then((ok) => { if (ok) getDb().safety.block(post.author).then(() => toast.show({ title: `${who} blocked`, tone: 'success' })).catch(showError('Couldn’t block')); });
      } },
    ] });
  };
  const report = (reason: Report['reason']) => {
    setSending(true);
    getDb().moderation.report({ kind: 'post', target: post.ref, reason })
      .then(() => { setReporting(false); toast.show({ title: 'Reported', detail: 'Thanks. Moderators review reports within 24 hours. You can also block this person from the ··· menu.', tone: 'success', ms: 5000 }); })
      .catch(showError('Report failed'))
      .finally(() => setSending(false));
  };

  return (
    <DecayFrame life={life} style={[common.card, styles.card]}>
      <View style={styles.head}>
        <View style={[styles.avatar, { borderColor: accent }]}><AvatarFace avatar={author?.avatar} name={name} textStyle={[styles.avatarText, { color: accent }]} /></View>
        <View style={{ flex: 1 }}>
          <Text style={styles.author}>{name}</Text>
          <Text style={styles.handle}>{handle}  ·  {timeAgo(post.createdAt)}{post.editedAt ? ' · edited' : ''}</Text>
        </View>
        <Pressable onPress={menu} hitSlop={12} accessibilityRole="button" accessibilityLabel="Post options"><Text style={styles.more}>···</Text></Pressable>
      </View>
      {post.repostOf ? <Text style={styles.repostLabel}>↗  RELAYED</Text> : null}
      <PostContent post={post} showSensitive={showSensitive} decay={decay} />
      {post.repostOf ? <RepostedPost postRef={post.repostOf} showSensitive={showSensitive} /> : null}
      {reporting ? <ReportPanel title="Why are you reporting this post?" busy={sending} onPick={report} onCancel={() => setReporting(false)} /> : null}
      <View style={styles.actions}>
        <Pressable onPress={like} hitSlop={10} accessibilityLabel={likes.likedByMe ? 'Unlike' : 'Like'}><Text style={[styles.action, likes.likedByMe && { color: C.pink }]}>{likes.likedByMe ? '♥' : '♡'}  {likes.count}</Text></Pressable>
        <Text style={styles.action}>◌</Text>
        <Pressable onPress={relay} disabled={ownTarget} hitSlop={10} accessibilityLabel="Relay (repost)"><Text style={[styles.action, reposts.repostedByMe && { color: C.cyan }, ownTarget && { opacity: 0.45 }]}>↗  Relay{reposts.count ? `  ${reposts.count}` : ''}</Text></Pressable>
        <Text style={styles.action}>⌁</Text>
      </View>
      <LifeMeter life={life} score={likes.count + 2 * reposts.count} />
    </DecayFrame>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  card: { overflow: 'hidden' },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  avatar: { width: 37, height: 37, borderRadius: 13, borderWidth: 1, backgroundColor: C.panelRaised, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  avatarText: { fontSize: 15, fontWeight: '800' },
  author: { color: C.ink, fontSize: 12, fontWeight: '700' },
  handle: { fontSize: 9, color: C.muted, marginTop: 3 },
  more: { color: C.violet, fontSize: 19, marginTop: -8 },
  actions: { borderTopWidth: 1, borderColor: C.line, marginTop: 15, paddingTop: 12, flexDirection: 'row', justifyContent: 'space-between' },
  action: { fontSize: 10, color: C.muted },
  repostLabel: { color: C.cyan, fontSize: 8, letterSpacing: 1.6, fontWeight: '800', marginTop: 10 },
  repostBox: { marginTop: 10, borderRadius: 12, borderWidth: 1, borderColor: C.line, padding: 11 },
  repostAuthor: { color: C.ink, fontSize: 12, fontWeight: '700' },
}));
