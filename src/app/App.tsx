import { themedStyles } from '../theme/themedStyles';
// Root component: waits for the database, then shows sign-in or the app.
//
//   NavigationProvider   current tab / open chat
//   KeyboardProvider     compact layouts while typing
//   LainProvider         on-device model + Lain chat (kept across tabs and sign-out)
//     AuthScreen | AppShell
import React, { useEffect } from 'react';
import { ActivityIndicator, AppState, KeyboardAvoidingView, Platform, SafeAreaView, StatusBar, StyleSheet, Text, View } from 'react-native';
import { useLainDb, useSession } from '../db/hooks';
import { getDb } from '../db/native';
import { AuthScreen } from '../features/auth/AuthScreen';
import { LainProvider } from '../features/lain/LainProvider';
import { C } from '../theme/colors';
import { common } from '../theme/common';
import { ThemeProvider } from '../theme/ThemeProvider';
import { PopupHost } from '../ui/Popup';
import { LainAi } from '../../modules/lain-ai/src';
import { AppShell } from './AppShell';
import { clearDrafts } from './drafts';
import { KeyboardProvider } from './keyboard';
import { NavigationProvider, useNavigation } from './navigation';

export default function App() {
  const { ready, error } = useLainDb();

  // Back from the background: relay sockets often die while the app is suspended.
  // wake() replaces dead ones, refetches what we missed and resends the outbox.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') { try { getDb().wake(); } catch { /* database not ready yet */ } }
    });
    return () => sub.remove();
  }, []);

  if (!ready) {
    return (
      <SafeAreaView style={[styles.safe, styles.centered, { backgroundColor: C.bg }]}>
        <StatusBar barStyle="light-content" />
        <TitleBar />
        {error ? <Text style={[common.errorText, { paddingHorizontal: 26 }]}>{error.message}</Text> : <ActivityIndicator color={C.cyan} />}
      </SafeAreaView>
    );
  }
  return (
    <NavigationProvider>
      <KeyboardProvider>
        <LainProvider>
          <ThemeProvider>
            <SafeAreaView style={styles.safe}>
              <TitleBar />
              {/* Android runs edge-to-edge (gradle.properties), so adjustResize no longer shrinks
                  the window for the keyboard; pad the content ourselves on both platforms. */}
              <KeyboardAvoidingView behavior="padding" style={styles.fill}>
                <SessionGate />
              </KeyboardAvoidingView>
            </SafeAreaView>
            <PopupHost top={statusBarInset()} />
          </ThemeProvider>
        </LainProvider>
      </KeyboardProvider>
    </NavigationProvider>
  );
}

function SessionGate() {
  const session = useSession();
  const { go } = useNavigation();
  // Every sign-in starts on the feed with empty drafts.
  // Signed out: no more message checks for this phone (AppShell turns them on after sign-in).
  useEffect(() => { go('home'); if (!session) { clearDrafts(); LainAi?.setMessageChecks?.(false); } }, [session?.pub]); // eslint-disable-line react-hooks/exhaustive-deps
  return session ? <AppShell /> : <AuthScreen />;
}

/**
 * The desktop app on macOS draws under its title bar (Tauri's overlay style), next to the
 * close/minimise/zoom buttons. This much room keeps the app clear of them.
 */
const MAC_TITLE_BAR = 28;
const macDesktop = Platform.OS === 'web' && Boolean((LainAi as unknown as { desktop?: boolean } | null)?.desktop)
  && typeof navigator !== 'undefined' && /Mac/.test(navigator.userAgent);

/**
 * The strip above the app on the macOS desktop: dragging it moves the window, and a double click
 * zooms it, as with a normal title bar (Tauri's data-tauri-drag-region).
 */
function TitleBar() {
  if (!macDesktop) return null;
  return <View style={styles.titleBar} {...({ dataSet: { tauriDragRegion: 'true' } } as object)} />;
}

/**
 * Room for Android's status bar. StatusBar.currentHeight is 0 when the JS runtime started before
 * any screen (the assistant panel or widget woke the app), so ask Android directly then.
 */
function statusBarInset(): number {
  if (macDesktop) return MAC_TITLE_BAR;
  if (Platform.OS !== 'android') return 0;
  if (StatusBar.currentHeight) return StatusBar.currentHeight;
  try { return LainAi?.statusBarHeight?.() ?? 24; } catch { return 24; }
}

const styles = themedStyles(() => StyleSheet.create({
  safe: { flex: 1, paddingTop: statusBarInset() },
  centered: { alignItems: 'center', justifyContent: 'center' },
  fill: { flex: 1 },
  titleBar: { position: 'absolute', top: 0, left: 0, right: 0, height: MAC_TITLE_BAR, zIndex: 1000 },
}));
