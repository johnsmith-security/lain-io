// Signed-in layout: header, the active screen, tab bar.
// Each screen renders its own <ScreenScroll> and, if it has one, its docked composer.
import React, { useEffect } from 'react';
import { Linking, View } from 'react-native';
import { LainAi } from '../../modules/lain-ai/src';
import { useConversations, useSettings } from '../db/hooks';
import { Onboarding } from '../features/onboarding/Onboarding';
import { ChatScreen } from '../features/messages/ChatScreen';
import { FeedScreen } from '../features/feed/FeedScreen';
import { FriendsScreen } from '../features/friends/FriendsScreen';
import { LainScreen } from '../features/lain/LainScreen';
import { SettingsScreen } from '../features/settings/SettingsScreen';
import { Header } from '../ui/Header';
import { TabBar } from '../ui/TabBar';
import { useAppTheme } from '../theme/ThemeProvider';
import { useKeyboard } from './keyboard';
import { useNavigation } from './navigation';

export function AppShell() {
  const { theme } = useAppTheme();
  const { page, go, openChat } = useNavigation();
  const [settings] = useSettings();
  const keyboard = useKeyboard();
  const conversations = useConversations();
  const unread = conversations.reduce((sum, c) => sum + (c.unread || 0), 0);
  // Direct-message notifications: the phone checks the inbox about every 15 minutes (messages/inbox.ts).
  // Signing out stops them (App.tsx).
  const notify = settings ? settings.messageNotifications !== false : null;
  useEffect(() => {
    if (notify === null) return;
    LainAi?.setMessageChecks?.(notify);
  }, [notify]);
  // lainio://chat/<conversation id>: a message notification was tapped.
  useEffect(() => {
    const handle = (url: string | null | undefined) => {
      const match = url?.match(/^lainio:\/\/chat\/(.+)$/);
      if (match) openChat(decodeURIComponent(match[1]));
    };
    void Linking.getInitialURL().then(handle);
    const sub = Linking.addEventListener('url', ({ url }) => handle(url));
    return () => sub.remove();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // While typing to Lain or in a chat, give the screen the whole height.
  const compact = keyboard.visible && (page === 'lain' || page === 'dm');
  return (
    <View style={{ flex: 1, backgroundColor: theme.palette.bg }}>
      {!(compact && page === 'lain') && <Header />}
      {page === 'home' ? <FeedScreen />
        : page === 'lain' ? <LainScreen />
        : page === 'friends' ? <FriendsScreen />
        : page === 'dm' ? <ChatScreen />
        : <SettingsScreen />}
      <TabBar page={page === 'dm' ? 'friends' : page} onSelect={go} badges={{ friends: unread }} hidden={compact} />
      {settings?.onboarded === false && <Onboarding />}
    </View>
  );
}
