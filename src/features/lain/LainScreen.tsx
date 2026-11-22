import { themedStyles } from '../../theme/themedStyles';
// Lain tab: the 3D avatar, the on-device model card, and a docked composer. The screen stays put;
// only the conversation scrolls (inside the card, newest at the bottom).
// While the keyboard is open it switches to a compact split view: transcript | avatar.
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useKeyboard } from '../../app/keyboard';
import { useSettings } from '../../db/hooks';
import { C } from '../../theme/colors';
import { common } from '../../theme/common';
import { isAtBottom, type ScrollHandle } from '../../ui/ScreenScroll';
import { SendButton } from '../../ui/SendButton';
import { ExternalMedia } from '../../ui/media/ExternalMedia';
import { firstExternalMediaUrl } from '../../ui/media/mediaLinks';
import AvatarScene from './AvatarScene';
import NativeAvatar, { hasNativeAvatar } from './NativeAvatar';
import { ACTIVE_STATUSES, useLain, type LainStatus } from './LainProvider';
import { LainLog } from './LainLog';

const isMorning = () => { const h = new Date().getHours(); return h >= 5 && h < 12; };
const stageLabel = (s: LainStatus) => (s === 'listening' ? 'LISTENING' : s === 'thinking' ? 'THINKING' : s === 'speaking' ? 'SPEAKING' : 'RENDERING');
const statusLabel = (s: LainStatus) => (s === 'listening' ? 'Listening on device' : s === 'processing' ? 'Transcribing locally…' : s === 'thinking' ? 'Lain is thinking…' : s === 'speaking' ? 'Lain is speaking' : 'READY · ON DEVICE');
const statusColor = (s: LainStatus) => (s === 'listening' ? C.pink : s === 'thinking' ? C.violet : s === 'speaking' ? C.cyan : C.green);

export function LainScreen() {
  const keyboard = useKeyboard();
  const [settings] = useSettings();
  const lain = useLain();
  const compact = keyboard.visible;
  // The avatar takes about 40% of the tab (200–340), so she shows at a good size and the conversation
  // below still has room.
  const [stage, setStage] = useState(320);
  const visualStyle = settings?.lainStyle ?? 'vaporwave';
  const voiceEffect = settings?.lainVoice ?? 'wired';
  // The voice runs natively; tell it which effect this account chose.
  useEffect(() => { lain.setVoiceEffect(voiceEffect); }, [lain.setVoiceEffect, voiceEffect]);

  return (
    <>
      <View
        style={[styles.screen, compact && styles.compactContent]}
        onLayout={(event) => { if (compact) return; const next = Math.round(Math.min(340, Math.max(200, event.nativeEvent.layout.height * 0.4))); setStage((current) => (current === next ? current : next)); }}
      >
        <View style={compact ? styles.compactStage : undefined}>
          <LainLog hidden={!compact} />
          <View style={[styles.frame, compact && styles.compactFrame, visualStyle === 'wired' && styles.wiredFrame]}>
            <View style={styles.meta}><Text style={styles.tag} accessibilityLabel="Lain is an AI character">AI CHARACTER · ON DEVICE</Text><Text style={styles.stageStatus}>● {stageLabel(lain.status)}</Text></View>
            {hasNativeAvatar && settings?.lainRenderer !== 'three'
              ? <NativeAvatar fill={compact} stageHeight={stage} />
              : <AvatarScene animationState={lain.status} fill={compact} stageHeight={stage} visualStyle={visualStyle} mouth={lain.mouth} />}
            <View style={styles.caption}><Text style={styles.name}>Lain</Text><Text style={styles.hint}>{compact ? 'SWIPE ↔ TO ROTATE' : 'ROTATE · EXPLORE · CONNECT'}</Text></View>
          </View>
        </View>
        <ModelCard hidden={compact} />
      </View>
      <LainComposer compact={compact} />
    </>
  );
}

/** Download / load the model, mic button, and the last few exchanges. */
function ModelCard({ hidden }: { hidden: boolean }) {
  const lain = useLain();
  const { status } = lain;
  const busy = status === 'downloading' || status === 'loading';
  const needsSetup = status !== 'ready' && !ACTIVE_STATUSES.includes(status);
  const setupTitle = status === 'downloading' ? `Downloading model · ${lain.progress}%`
    : status === 'loading' ? `Loading ${lain.model.name} into memory…`
    : status === 'downloaded' ? 'Load model into memory'
    : status === 'error' ? (!lain.available ? 'Android development build required' : 'Retry local model setup')
    : `Download ${lain.model.name} · ${(lain.model.bytes / 1e9).toFixed(1)} GB`;
  return (
    <View style={[styles.card, hidden && common.hidden]}>
      {needsSetup ? (
        <Pressable onPress={() => void lain.prepare()} disabled={busy} style={styles.prepare}>
          {busy ? <ActivityIndicator color={C.cyan} /> : <Text style={styles.prepareIcon}>↓</Text>}
          <View style={{ flex: 1 }}>
            <Text style={styles.prepareTitle}>{setupTitle}</Text>
            <Text style={styles.prepareDetail}>{status === 'downloading' ? 'About 2.6 GB · downloaded once' : 'Model download once · speech needs offline voices'}</Text>
          </View>
          <Text style={styles.chevron}>›</Text>
        </Pressable>
      ) : (
        <>
          <View style={styles.status}>
            <View style={[styles.statusDot, { backgroundColor: statusColor(status) }]} />
            <Text style={styles.statusText}>{statusLabel(status)}</Text>
            {status === 'ready' && !lain.pending && (
              <Pressable onPress={() => void lain.catchUp()} style={styles.missed} accessibilityRole="button" accessibilityLabel="What did I miss? Lain sums up the Wired's new signals">
                <Text style={styles.missedText}>⟲</Text>
              </Pressable>
            )}
            <Pressable onPress={() => void lain.toggleListening()} accessibilityLabel={status === 'listening' ? 'Stop listening' : status === 'speaking' ? 'Stop Lain speaking' : 'Talk'} style={styles.mic}><Text style={styles.micText}>{status === 'listening' || status === 'speaking' ? '■' : '⌁'}</Text></Pressable>
          </View>
          {lain.pending && (status === 'ready' || status === 'speaking') && (
            <View style={styles.confirm} accessibilityLiveRegion="polite">
              <Text style={styles.confirmEyebrow}>LAIN WANTS TO ACT FOR YOU</Text>
              <Text style={styles.bubbleText}>{lain.pending.question}</Text>
              <View style={styles.confirmRow}>
                <Pressable onPress={() => void lain.answerPending(false)} style={[styles.confirmButton, styles.confirmNo]} accessibilityRole="button"><Text style={styles.confirmNoText}>CANCEL</Text></Pressable>
                <Pressable onPress={() => void lain.answerPending(true)} style={[styles.confirmButton, styles.confirmYes]} accessibilityRole="button"><Text style={styles.confirmYesText}>DO IT</Text></Pressable>
              </View>
              <Text style={styles.prepareDetail}>Or just say “yes” or “no”.</Text>
            </View>
          )}
          {status === 'ready' && !lain.pending && isMorning() && (
            <Pressable onPress={() => void lain.brief()} style={styles.catchUp} accessibilityRole="button" accessibilityLabel="Ask Lain for your morning brief">
              <Text style={[styles.catchUpIcon, { color: C.cyan }]}>☀</Text>
              <View style={{ flex: 1 }}>
                <Text style={styles.prepareTitle}>Morning brief</Text>
                <Text style={styles.prepareDetail}>Today’s calendar and reminders, then the Wired</Text>
              </View>
              <Text style={styles.chevron}>›</Text>
            </Pressable>
          )}
          {lain.voice !== 'ready' && (
            <Pressable onPress={() => void lain.downloadVoice()} disabled={lain.voice === 'downloading'} style={styles.prepare}>
              {lain.voice === 'downloading' ? <ActivityIndicator color={C.pink} /> : <Text style={[styles.prepareIcon, { color: C.pink }]}>◉</Text>}
              <View style={{ flex: 1 }}>
                <Text style={styles.prepareTitle}>{lain.voice === 'downloading' ? `Downloading Lain’s voice · ${lain.voiceProgress}%` : 'Give Lain her voice'}</Text>
                <Text style={styles.prepareDetail}>Neural voice, on device · about 103 MB · downloaded once</Text>
              </View>
              <Text style={styles.chevron}>›</Text>
            </Pressable>
          )}
          <Bubbles />
        </>
      )}
      {lain.error ? <Text style={styles.error}>{lain.error}</Text> : null}
    </View>
  );
}

/** The conversation: the only part of the tab that scrolls. Starts at the newest message and follows
 * new ones, unless you've scrolled up to read. */
const SHOWN = 200;
function Bubbles() {
  const { messages } = useLain();
  const scrollRef = useRef<ScrollHandle>(null);
  const atBottom = useRef(true);
  const placed = useRef(false);
  if (!messages.length) return null;
  return (
    <ScrollView
      ref={scrollRef}
      style={styles.bubbles}
      contentContainerStyle={styles.bubblesContent}
      nestedScrollEnabled
      keyboardShouldPersistTaps="always"
      keyboardDismissMode="none"
      showsVerticalScrollIndicator={false}
      scrollEventThrottle={16}
      // Only your own drags decide whether it keeps following the newest message: its own scrolling
      // (the chat loads in several steps) must not count as "you scrolled up".
      onScrollBeginDrag={() => { atBottom.current = false; }}
      onScrollEndDrag={(event) => { atBottom.current = isAtBottom(event.nativeEvent); }}
      onMomentumScrollEnd={(event) => { atBottom.current = isAtBottom(event.nativeEvent); }}
      onContentSizeChange={() => {
        if (!atBottom.current) return;
        scrollRef.current?.scrollToEnd({ animated: placed.current });
        placed.current = true;
      }}
    >
      {messages.slice(-SHOWN).map((message) => (
        <View key={message.id} style={[styles.bubble, message.role === 'you' ? styles.bubbleYou : styles.bubbleLain]}>
          <Text style={styles.bubbleRole}>{message.role === 'you' ? 'YOU' : 'LAIN'}</Text>
          {firstExternalMediaUrl(message.text) ? <View style={styles.linkMedia}><ExternalMedia url={firstExternalMediaUrl(message.text)!} /></View> : null}
          <Text style={styles.bubbleText}>{message.text}</Text>
        </View>
      ))}
    </ScrollView>
  );
}

function LainComposer({ compact }: { compact: boolean }) {
  const lain = useLain();
  const locked = ['missing', 'downloaded', 'downloading', 'loading'].includes(lain.status);
  const placeholder = !lain.available ? 'Android development build required'
    : lain.status === 'ready' ? 'Message Lain…'
    : ['thinking', 'processing', 'speaking'].includes(lain.status) ? 'Lain is responding…'
    : `Download ${lain.model.name} to start chatting`;
  return (
    <View style={[common.composerDock, compact && styles.compactDock]}>
      <TextInput ref={lain.composerRef} value={lain.draft} onChangeText={lain.setDraft} placeholder={placeholder} placeholderTextColor={C.muted} multiline blurOnSubmit={false} style={[common.dockInput, { maxHeight: 92 }]} editable={lain.available && !locked} onSubmitEditing={() => void lain.send(lain.draft, true)} />
      <SendButton onPress={() => void lain.send(lain.draft, true)} disabled={!lain.draft.trim() || lain.status !== 'ready'} />
    </View>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  // The tab doesn't scroll: the avatar and the card's controls stay put, the bubbles fill the rest.
  screen: { flex: 1, backgroundColor: C.bg, paddingHorizontal: 20, paddingTop: 21, paddingBottom: 10 },
  compactContent: { paddingHorizontal: 0, paddingTop: 0, paddingBottom: 0 },
  compactStage: { flex: 1, minHeight: 0, flexDirection: 'row', alignItems: 'stretch', overflow: 'hidden' },
  frame: { marginBottom: 13, borderRadius: 18, overflow: 'hidden', backgroundColor: C.panelDeep, borderWidth: 1, borderColor: C.lineStrong, shadowColor: C.violet, shadowOpacity: 0.2, shadowRadius: 16 },
  compactFrame: { flex: 1, width: 0, height: '100%', maxHeight: '100%', minHeight: 0, marginBottom: 0, borderRadius: 0, borderWidth: 0 },
  wiredFrame: { backgroundColor: C.panelDeep, borderColor: C.lineStrong },
  meta: { position: 'absolute', zIndex: 2, left: 14, right: 14, top: 14, flexDirection: 'row', justifyContent: 'space-between' },
  tag: { color: C.cyan, fontSize: 8, letterSpacing: 1.4, fontWeight: '700' },
  stageStatus: { color: C.green, fontSize: 8, fontWeight: '700' },
  caption: { position: 'absolute', zIndex: 2, bottom: 12, left: 14, right: 14, flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between' },
  name: { color: '#fff', fontSize: 20, fontWeight: '700', textShadowColor: C.pink, textShadowRadius: 12 },
  hint: { color: C.violet, fontSize: 7, letterSpacing: 1.2 },
  card: { flexShrink: 1, minHeight: 0, backgroundColor: C.panel, borderWidth: 1, borderColor: C.lineStrong, borderRadius: 17, padding: 15, marginBottom: 13, shadowColor: C.violet, shadowOpacity: 0.12, shadowRadius: 12 },
  prepare: { minHeight: 58, backgroundColor: C.panelRaised, borderWidth: 1, borderColor: C.lineStrong, borderRadius: 12, marginTop: 15, paddingHorizontal: 13, flexDirection: 'row', alignItems: 'center', gap: 11 },
  prepareIcon: { color: C.cyan, fontSize: 20, fontWeight: '700' },
  prepareTitle: { color: C.ink, fontSize: 11, fontWeight: '700' },
  prepareDetail: { color: C.muted, fontSize: 8, marginTop: 4 },
  chevron: { color: C.cyan, fontSize: 23 },
  catchUp: { minHeight: 50, backgroundColor: C.panelDeep, borderWidth: 1, borderColor: C.line, borderRadius: 12, marginTop: 10, paddingHorizontal: 13, flexDirection: 'row', alignItems: 'center', gap: 11 },
  catchUpIcon: { color: C.violet, fontSize: 20, fontWeight: '700' },
  confirm: { backgroundColor: C.panelDeep, borderWidth: 1, borderColor: C.pink, borderRadius: 12, marginTop: 10, padding: 12, gap: 8 },
  confirmEyebrow: { color: C.pink, fontSize: 7, letterSpacing: 1.4, fontWeight: '800' },
  confirmRow: { flexDirection: 'row', gap: 8 },
  confirmButton: { flex: 1, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center', borderWidth: 1 },
  confirmNo: { borderColor: C.lineStrong, backgroundColor: C.panelRaised },
  confirmYes: { borderColor: C.pink, backgroundColor: C.panelRaised },
  confirmNoText: { color: C.muted, fontSize: 9, letterSpacing: 1.4, fontWeight: '800' },
  confirmYesText: { color: C.pink, fontSize: 9, letterSpacing: 1.4, fontWeight: '800' },
  status: { height: 32, flexDirection: 'row', alignItems: 'center', gap: 7 },
  statusDot: { width: 7, height: 7, borderRadius: 5 },
  statusText: { color: C.muted, fontSize: 8, fontWeight: '700', letterSpacing: 1, flex: 1 },
  mic: { height: 32, width: 32, borderRadius: 10, backgroundColor: C.panelRaised, borderWidth: 1, borderColor: C.pink, alignItems: 'center', justifyContent: 'center' },
  micText: { color: C.pink, fontSize: 21 },
  // "What did I miss?": a small button beside the mic.
  missed: { height: 32, width: 32, borderRadius: 10, backgroundColor: C.panelRaised, borderWidth: 1, borderColor: C.violet, alignItems: 'center', justifyContent: 'center' },
  missedText: { color: C.violet, fontSize: 18, fontWeight: '700' },
  bubbles: { flexShrink: 1, minHeight: 0, marginTop: 4 },
  bubblesContent: { paddingBottom: 4 },
  bubble: { maxWidth: '92%', padding: 11, borderRadius: 12, marginTop: 9 },
  bubbleYou: { alignSelf: 'flex-end', backgroundColor: C.panelRaised, borderWidth: 1, borderColor: C.lineStrong },
  bubbleLain: { alignSelf: 'flex-start', backgroundColor: C.panelDeep, borderWidth: 1, borderColor: C.lineStrong },
  bubbleRole: { color: C.cyan, fontSize: 7, letterSpacing: 1.2, fontWeight: '800', marginBottom: 5 },
  bubbleText: { color: C.ink, fontSize: 11, lineHeight: 17 },
  linkMedia: { width: '100%', marginTop: 8, borderRadius: 8, overflow: 'hidden' },
  error: { color: C.danger, fontSize: 9, lineHeight: 14, marginTop: 9 },
  compactDock: { marginHorizontal: 8, marginTop: 6, marginBottom: 6, padding: 6 },
}));
