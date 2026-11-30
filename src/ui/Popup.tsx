// The app's own popups, drawn in the current theme instead of Android's grey system alerts:
//
//   popup.menu({ title, subtitle, items })    bottom sheet of actions (the ··· menus)
//   popup.confirm({ title, message, ... })    → Promise<boolean>, for anything destructive
//   popup.notice(title, message)              a dialog with one OK button
//   toast.show({ id, title, detail, tone, busy, ms })   a card at the top that doesn't block the screen
//
// <PopupHost /> is mounted once at the app root. Before it is mounted (or in a headless JS run),
// menus, confirms and notices fall back to Alert.alert, so a caller never loses its popup.
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Animated, Dimensions, Easing, Modal, Platform, Pressable, StatusBar, StyleSheet, Text, View } from 'react-native';
import { C, MONO } from '../theme/colors';
import { themedStyles } from '../theme/themedStyles';

export type MenuItem = { label: string; hint?: string; icon?: string; destructive?: boolean; onPress: () => void };
type Tone = 'info' | 'success' | 'error';
type Sheet =
  | { kind: 'menu'; title?: string; subtitle?: string; items: MenuItem[] }
  | { kind: 'dialog'; title: string; message?: string; confirm: string; cancel?: string; destructive?: boolean; done: (ok: boolean) => void };
export type Toast = { id?: string; title: string; detail?: string; tone?: Tone; busy?: boolean; ms?: number };

let openSheet: ((sheet: Sheet) => void) | null = null;
let pushToast: ((toast: Toast | null, id?: string) => void) | null = null;

export const popup = {
  menu(opts: { title?: string; subtitle?: string; items: MenuItem[] }) {
    if (openSheet) { openSheet({ kind: 'menu', ...opts }); return; }
    Alert.alert(opts.title ?? '', opts.subtitle, [{ text: 'Cancel', style: 'cancel' }, ...opts.items.map((i) => ({ text: i.label, style: i.destructive ? 'destructive' as const : 'default' as const, onPress: i.onPress }))]);
  },
  confirm(opts: { title: string; message?: string; confirm?: string; cancel?: string; destructive?: boolean }): Promise<boolean> {
    return new Promise((resolve) => {
      const confirm = opts.confirm ?? 'OK';
      if (openSheet) { openSheet({ kind: 'dialog', ...opts, confirm, cancel: opts.cancel ?? 'Cancel', done: resolve }); return; }
      Alert.alert(opts.title, opts.message, [
        { text: opts.cancel ?? 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: confirm, style: opts.destructive ? 'destructive' : 'default', onPress: () => resolve(true) },
      ], { cancelable: true, onDismiss: () => resolve(false) });
    });
  },
  notice(title: string, message?: string) {
    if (openSheet) { openSheet({ kind: 'dialog', title, message, confirm: 'OK', done: () => undefined }); return; }
    Alert.alert(title, message);
  },
};

export const toast = {
  show(t: Toast) { pushToast?.(t); },
  hide(id: string) { pushToast?.(null, id); },
};

/**
 * Room for Android's navigation bar (the back / home / recents buttons). The app runs edge-to-edge,
 * so the sheet would otherwise sit under them. When the window already spans the whole screen the
 * gap can't be measured, so assume the 3-button bar's 48 dp.
 */
function navBarInset(): number {
  if (Platform.OS !== 'android') return 0;
  const gap = Dimensions.get('screen').height - Dimensions.get('window').height - (StatusBar.currentHeight ?? 0);
  return Math.max(48, Math.round(gap));
}

const TONE_ICON: Record<Tone, string> = { info: '◈', success: '◉', error: '⚠' };
const toneColor = (tone: Tone) => (tone === 'success' ? C.green : tone === 'error' ? C.danger : C.cyan);

/** `top`: room for the status bar, so toasts sit below it. */
export function PopupHost({ top = 0 }: { top?: number }) {
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [visible, setVisible] = useState(false);
  const anim = useRef(new Animated.Value(0)).current;
  const after = useRef<(() => void) | null>(null);

  useEffect(() => {
    openSheet = (next) => { after.current = null; setSheet(next); setVisible(true); };
    return () => { openSheet = null; };
  }, []);
  useEffect(() => {
    if (!visible) return;
    anim.setValue(0);
    Animated.timing(anim, { toValue: 1, duration: 200, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
  }, [visible, sheet, anim]);

  /** Slide out, then run `then` (an action may open the next popup, e.g. a confirm). */
  const close = (then?: () => void) => {
    after.current = then ?? null;
    Animated.timing(anim, { toValue: 0, duration: 150, easing: Easing.in(Easing.cubic), useNativeDriver: true }).start(() => {
      setVisible(false);
      setSheet(null);
      const run = after.current;
      after.current = null;
      run?.();
    });
  };
  const dismiss = () => close(sheet?.kind === 'dialog' ? () => sheet.done(false) : undefined);

  const backdrop = { opacity: anim };
  const isMenu = sheet?.kind === 'menu';
  const slide = isMenu
    ? { transform: [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [320, 0] }) }] }
    : { opacity: anim, transform: [{ scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) }] };

  return (
    <>
      <Modal transparent visible={visible} animationType="none" statusBarTranslucent onRequestClose={dismiss}>
        <Animated.View style={[styles.backdrop, backdrop]}><Pressable style={StyleSheet.absoluteFill} onPress={dismiss} accessibilityLabel="Close" /></Animated.View>
        <View style={[styles.layer, isMenu ? styles.bottom : styles.center]} pointerEvents="box-none">
          {sheet?.kind === 'menu' && (
            <Animated.View style={[styles.sheet, slide]}>
              <View style={styles.grip} />
              {sheet.title ? <Text style={styles.sheetTitle} numberOfLines={1}>{sheet.title}</Text> : null}
              {sheet.subtitle ? <Text style={styles.sheetSubtitle} numberOfLines={1}>{sheet.subtitle}</Text> : null}
              <View style={styles.items}>
                {sheet.items.map((item) => (
                  <Pressable key={item.label} onPress={() => close(item.onPress)} accessibilityRole="button"
                    style={({ pressed }) => [styles.item, pressed && styles.pressed]}>
                    <Text style={[styles.itemIcon, item.destructive && { color: C.danger }]}>{item.icon ?? '›'}</Text>
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.itemLabel, item.destructive && { color: C.danger }]}>{item.label}</Text>
                      {item.hint ? <Text style={styles.itemHint}>{item.hint}</Text> : null}
                    </View>
                  </Pressable>
                ))}
              </View>
              <Pressable onPress={() => close()} style={({ pressed }) => [styles.cancel, pressed && styles.pressed]} accessibilityRole="button">
                <Text style={styles.cancelText}>CANCEL</Text>
              </Pressable>
            </Animated.View>
          )}
          {sheet?.kind === 'dialog' && (
            <Animated.View style={[styles.dialog, slide]} accessibilityViewIsModal>
              <View style={[styles.dialogBar, { backgroundColor: sheet.destructive ? C.danger : C.cyan }]} />
              <Text style={styles.dialogTitle}>{sheet.title}</Text>
              {sheet.message ? <Text style={styles.dialogMessage}>{sheet.message}</Text> : null}
              <View style={styles.dialogRow}>
                {sheet.cancel ? (
                  <Pressable onPress={() => close(() => sheet.done(false))} style={({ pressed }) => [styles.button, styles.buttonGhost, pressed && styles.pressed]} accessibilityRole="button">
                    <Text style={styles.buttonGhostText}>{sheet.cancel.toUpperCase()}</Text>
                  </Pressable>
                ) : null}
                <Pressable onPress={() => close(() => sheet.done(true))} accessibilityRole="button"
                  style={({ pressed }) => [styles.button, { backgroundColor: sheet.destructive ? C.danger : C.cyan, borderColor: sheet.destructive ? C.danger : C.cyan }, pressed && styles.pressed]}>
                  <Text style={styles.buttonText}>{sheet.confirm.toUpperCase()}</Text>
                </Pressable>
              </View>
            </Animated.View>
          )}
        </View>
      </Modal>
      <ToastHost top={top} />
    </>
  );
}

/** One toast at a time; a new one (or an update with the same id) replaces it. */
function ToastHost({ top }: { top: number }) {
  const [current, setCurrent] = useState<Toast | null>(null);
  const anim = useRef(new Animated.Value(0)).current;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shown = useRef<Toast | null>(null);

  useEffect(() => {
    const hide = () => {
      Animated.timing(anim, { toValue: 0, duration: 180, useNativeDriver: true }).start(({ finished }) => { if (finished) { shown.current = null; setCurrent(null); } });
    };
    pushToast = (next, id) => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      if (!next) { if (!id || shown.current?.id === id) hide(); return; }
      const fresh = !shown.current;
      shown.current = next;
      setCurrent(next);
      if (fresh) { anim.setValue(0); }
      Animated.timing(anim, { toValue: 1, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
      // A busy toast stays until it's updated or hidden; the others go by themselves.
      if (!next.busy) timer.current = setTimeout(hide, next.ms ?? (next.tone === 'error' ? 6000 : 3500));
    };
    return () => { pushToast = null; if (timer.current) clearTimeout(timer.current); };
  }, [anim]);

  if (!current) return null;
  const tone = current.tone ?? 'info';
  const color = toneColor(tone);
  return (
    <View style={[styles.toastLayer, { top: top + 10 }]} pointerEvents="box-none">
      <Animated.View accessibilityLiveRegion="polite"
        style={[styles.toast, { borderColor: color, opacity: anim, transform: [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [-24, 0] }) }] }]}>
        <Pressable onPress={() => { if (!current.busy) pushToast?.(null); }} style={styles.toastRow}>
          {current.busy ? <ActivityIndicator size="small" color={color} /> : <Text style={[styles.toastIcon, { color }]}>{TONE_ICON[tone]}</Text>}
          <View style={{ flex: 1 }}>
            <Text style={styles.toastTitle}>{current.title}</Text>
            {current.detail ? <Text style={styles.toastDetail}>{current.detail}</Text> : null}
          </View>
        </Pressable>
      </Animated.View>
    </View>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  backdrop: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' },
  layer: { flex: 1, paddingHorizontal: 16 },
  bottom: { justifyContent: 'flex-end', paddingHorizontal: 0 },
  center: { justifyContent: 'center', alignItems: 'center' },
  sheet: { backgroundColor: C.panel, borderTopLeftRadius: 22, borderTopRightRadius: 22, borderWidth: 1, borderBottomWidth: 0, borderColor: C.lineStrong, paddingHorizontal: 16, paddingTop: 8, paddingBottom: 26 + navBarInset() },
  grip: { alignSelf: 'center', width: 38, height: 4, borderRadius: 2, backgroundColor: C.lineStrong, marginBottom: 14 },
  sheetTitle: { color: C.ink, fontSize: 14, fontWeight: '800', paddingHorizontal: 6 },
  sheetSubtitle: { color: C.muted, fontSize: 10, fontFamily: MONO, marginTop: 3, paddingHorizontal: 6 },
  items: { marginTop: 12, borderRadius: 14, borderWidth: 1, borderColor: C.line, backgroundColor: C.panelDeep, overflow: 'hidden' },
  item: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: C.line },
  pressed: { backgroundColor: C.panelSelected },
  itemIcon: { width: 20, textAlign: 'center', color: C.cyan, fontSize: 15 },
  itemLabel: { color: C.ink, fontSize: 13, fontWeight: '600' },
  itemHint: { color: C.muted, fontSize: 10, marginTop: 2 },
  cancel: { marginTop: 10, borderRadius: 14, borderWidth: 1, borderColor: C.line, paddingVertical: 13, alignItems: 'center' },
  cancelText: { color: C.muted, fontSize: 11, fontWeight: '800', letterSpacing: 1.6 },
  dialog: { width: '100%', maxWidth: 380, backgroundColor: C.panel, borderRadius: 18, borderWidth: 1, borderColor: C.lineStrong, padding: 20, paddingTop: 22, overflow: 'hidden' },
  dialogBar: { position: 'absolute', top: 0, left: 0, right: 0, height: 3 },
  dialogTitle: { color: C.ink, fontSize: 16, fontWeight: '800' },
  dialogMessage: { color: C.muted, fontSize: 12, lineHeight: 18, marginTop: 8 },
  dialogRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 20 },
  button: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: 11, borderWidth: 1 },
  buttonText: { color: C.inverseInk, fontSize: 11, fontWeight: '800', letterSpacing: 1.4 },
  buttonGhost: { borderColor: C.line },
  buttonGhostText: { color: C.muted, fontSize: 11, fontWeight: '800', letterSpacing: 1.4 },
  toastLayer: { position: 'absolute', top: 10, left: 16, right: 16, alignItems: 'center', zIndex: 2000, elevation: 20 },
  toast: { width: '100%', maxWidth: 420, backgroundColor: C.panelRaised, borderRadius: 14, borderWidth: 1, borderLeftWidth: 3, shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 8 },
  toastRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  toastIcon: { fontSize: 16, width: 20, textAlign: 'center' },
  toastTitle: { color: C.ink, fontSize: 12, fontWeight: '700' },
  toastDetail: { color: C.muted, fontSize: 10, marginTop: 2, lineHeight: 14 },
}));
