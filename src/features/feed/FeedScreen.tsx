import { themedStyles } from '../../theme/themedStyles';
// "The Wired": composer + discovery feed, or the archive (posts kept forever), and how many of
// your connections are in the Wired right now.
import React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useDraft } from '../../app/drafts';
import { useArchiveFeed, useDiscoveryFeed, useFollowing, useOnlineCount, useSession, useSettings } from '../../db/hooks';
import { longDate } from '../../lib/time';
import { C } from '../../theme/colors';
import { common } from '../../theme/common';
import { ScreenScroll } from '../../ui/ScreenScroll';
import { ScreenTitle } from '../../ui/ScreenTitle';
import { Composer } from './Composer';
import { PostCard } from './PostCard';

type FeedView = 'recent' | 'archive';

export function FeedScreen() {
  const session = useSession();
  const [view, setView] = useDraft<FeedView>('feed:view', 'recent');
  const discovery = useDiscoveryFeed();
  const archive = useArchiveFeed(view === 'archive');
  const following = useFollowing();
  const online = useOnlineCount(following.items);
  const [settings] = useSettings();
  const showSensitive = settings?.showSensitiveMedia ?? false;
  if (!session) return null;
  const feed = view === 'archive' ? archive : discovery;
  const empty = view === 'archive'
    ? 'Nothing archived yet. Each month the most liked and relayed signals are kept here forever.'
    : 'No signals yet. Transmit the first one.';
  return (
    <ScreenScroll>
      <ScreenTitle eyebrow={longDate()} title={<>The Wired<Text style={{ color: C.pink }}>.</Text></>} subtitle="A place to exist together." />
      {view === 'recent' ? <Composer /> : <Text style={styles.archiveNote}>Signals fade after a month. These were kept: the most liked and relayed of their month, archived forever.</Text>}
      <View style={styles.sectionHead}>
        <View style={styles.tabs} accessibilityRole="tablist">
          <Tab label="RECENT SIGNALS" active={view === 'recent'} onPress={() => setView('recent')} />
          <Tab label="∞ ARCHIVE" active={view === 'archive'} onPress={() => setView('archive')} />
        </View>
        {online > 0 ? <Text style={common.liveCount} accessibilityLabel={`${online} of your connections online`}>◉ {online} IN THE WIRED</Text> : null}
      </View>
      {feed.items.map((post) => <PostCard key={post.ref} post={post} showSensitive={showSensitive} me={session.pub} />)}
      {feed.items.length === 0 && (
        <View style={common.card}>{feed.loading ? <ActivityIndicator color={C.cyan} /> : <Text style={common.emptyText}>{empty}</Text>}</View>
      )}
    </ScreenScroll>
  );
}

function Tab({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} hitSlop={8} accessibilityRole="tab" accessibilityState={{ selected: active }}>
      <Text style={[styles.tab, active && styles.tabActive]}>{label}</Text>
    </Pressable>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  sectionHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  tabs: { flexDirection: 'row', gap: 14 },
  tab: { fontSize: 9, letterSpacing: 1.8, fontWeight: '800', color: C.muted, paddingBottom: 3 },
  tabActive: { color: C.pink, borderBottomWidth: 1, borderColor: C.pink },
  archiveNote: { color: C.muted, fontSize: 10, lineHeight: 15, marginBottom: 14 },
}));
