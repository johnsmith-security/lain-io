// The Account rows' detail panels: your username, sync (relays), and blocked connections.
// Each opens as a bottom sheet over Settings (the app has no router).
import React, { useEffect, useState } from 'react';
import { Alert, Modal, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';
import { useProfile, useSafety, useSession, useSettings } from '../../db/hooks';
import { getDb, shortFingerprint } from '../../db/native';
import { showError } from '../../lib/alerts';
import { C } from '../../theme/colors';
import { themedStyles } from '../../theme/themedStyles';
import { AvatarFace } from '../../ui/AvatarFace';

export type AccountSheet = 'username' | 'sync' | 'blocked' | null;

export function AccountSheets({ open, onClose }: { open: AccountSheet; onClose: () => void }) {
  return (
    <Modal visible={open !== null} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Close" />
      <View style={styles.sheet}>
        <View style={styles.grip} />
        {open === 'username' ? <UsernameSheet /> : open === 'sync' ? <SyncSheet /> : open === 'blocked' ? <BlockedSheet /> : null}
        <Pressable style={styles.done} onPress={onClose} accessibilityRole="button"><Text style={styles.doneText}>Done</Text></Pressable>
      </View>
    </Modal>
  );
}

function UsernameSheet() {
  const session = useSession();
  if (!session) return null;
  const handle = `@${session.username}`;
  return (
    <>
      <Text style={styles.title}>Your username</Text>
      <Text style={styles.big}>{handle}</Text>
      <Text style={styles.detail}>People find you by this name. It can’t be changed; to use another one, create a new account.</Text>
      <Text style={styles.label}>KEY FINGERPRINT</Text>
      <Text style={styles.mono}>{shortFingerprint(session.pub)}</Text>
      <Text style={styles.detail}>Your account is a key pair that lives on your devices. Compare this fingerprint with a friend’s copy to be sure it’s really you.</Text>
      <Pressable style={styles.action} onPress={() => void Share.share({ message: `Find me on Lain IO: ${handle}` })} accessibilityRole="button">
        <Text style={styles.actionText}>Share my username</Text>
      </Pressable>
    </>
  );
}

function SyncSheet() {
  const [settings, update] = useSettings();
  const [peers, setPeers] = useState(() => getDb().peerStatus());
  const [draft, setDraft] = useState('');
  useEffect(() => {
    const timer = setInterval(() => setPeers(getDb().peerStatus()), 2000);
    return () => clearInterval(timer);
  }, []);
  const custom = settings?.relays ?? [];
  const add = () => {
    const url = draft.trim();
    if (!/^wss?:\/\/[^\s/]+/.test(url)) { Alert.alert('Not a relay address', 'A relay address starts with wss://, for example wss://relay.example.org/gun'); return; }
    if (custom.includes(url)) { setDraft(''); return; }
    update({ relays: [...custom, url] }).then(() => { setDraft(''); setPeers(getDb().peerStatus()); }).catch(showError('Relay', 'Could not save.'));
  };
  const remove = (url: string) => Alert.alert('Remove this relay?', `${url}\n\nIt stops being used the next time Lain IO starts.`, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Remove', style: 'destructive', onPress: () => { update({ relays: custom.filter((r) => r !== url) }).catch(showError('Relay', 'Could not save.')); } },
  ]);
  return (
    <ScrollView style={{ maxHeight: 460 }} keyboardShouldPersistTaps="handled">
      <Text style={styles.title}>Sync & storage</Text>
      <Text style={styles.detail}>Your posts, settings and messages are stored on this phone and synced through GunDB relays. Messages and settings are end-to-end encrypted: relays only see sealed data.</Text>
      <Text style={styles.label}>RELAYS</Text>
      {peers.map((peer) => (
        <View key={peer.url} style={styles.row}>
          <View style={[styles.dot, { backgroundColor: peer.connected ? C.green : C.muted }]} />
          <View style={{ flex: 1 }}>
            <Text style={styles.rowText} numberOfLines={1}>{peer.url.replace(/^wss?:\/\//, '').replace(/\/gun$/, '')}</Text>
            <Text style={styles.rowSub}>{peer.connected ? 'CONNECTED' : 'CONNECTING…'}{peer.builtIn ? ' · BUILT IN' : ''}</Text>
          </View>
          {!peer.builtIn && custom.includes(peer.url) && (
            <Pressable onPress={() => remove(peer.url)} style={styles.small} accessibilityRole="button" accessibilityLabel={`Remove ${peer.url}`}><Text style={styles.smallText}>Remove</Text></Pressable>
          )}
        </View>
      ))}
      {custom.filter((url) => !peers.some((p) => p.url === url)).map((url) => (
        <View key={url} style={styles.row}>
          <View style={[styles.dot, { backgroundColor: C.muted }]} />
          <Text style={[styles.rowText, { flex: 1 }]} numberOfLines={1}>{url}</Text>
          <Pressable onPress={() => remove(url)} style={styles.small}><Text style={styles.smallText}>Remove</Text></Pressable>
        </View>
      ))}
      <Text style={styles.label}>ADD A COMMUNITY RELAY</Text>
      <View style={styles.addRow}>
        <TextInput value={draft} onChangeText={setDraft} onSubmitEditing={add} placeholder="wss://relay.example.org/gun" placeholderTextColor={C.muted} autoCapitalize="none" autoCorrect={false} keyboardType="url" style={styles.input} accessibilityLabel="Relay address" />
        <Pressable onPress={add} style={styles.small} accessibilityRole="button"><Text style={styles.smallText}>Add</Text></Pressable>
      </View>
      <Text style={styles.detail}>More relays make your data harder to lose and the network harder to shut down. Only add relays you trust to stay online.</Text>
    </ScrollView>
  );
}

function BlockedSheet() {
  const safety = useSafety();
  const blocked = Object.entries(safety?.blocked ?? {}).sort((a, b) => b[1] - a[1]);
  return (
    <ScrollView style={{ maxHeight: 460 }}>
      <Text style={styles.title}>Blocked connections</Text>
      <Text style={styles.detail}>You don’t see their posts or messages, and they can’t message you. They aren’t told.</Text>
      {blocked.length === 0 && <Text style={[styles.detail, { marginTop: 14 }]}>You haven’t blocked anyone.</Text>}
      {blocked.map(([pub, at]) => <BlockedRow key={pub} pub={pub} at={at} />)}
    </ScrollView>
  );
}

function BlockedRow({ pub, at }: { pub: string; at: number }) {
  const profile = useProfile(pub);
  const name = profile?.name ?? (profile?.username ? `@${profile.username}` : shortFingerprint(pub));
  const unblock = () => Alert.alert(`Unblock ${name}?`, 'You’ll see their posts again, and they can message you.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Unblock', onPress: () => { getDb().safety.unblock(pub).catch(showError('Unblock', 'Could not save.')); } },
  ]);
  return (
    <View style={styles.row}>
      <View style={[styles.avatar, { backgroundColor: profile?.accent ?? C.violet }]}><AvatarFace avatar={profile?.avatar} name={name} textStyle={styles.avatarLetter} /></View>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowText} numberOfLines={1}>{name}</Text>
        <Text style={styles.rowSub}>BLOCKED {new Date(at).toLocaleDateString()}</Text>
      </View>
      <Pressable onPress={unblock} style={styles.small} accessibilityRole="button" accessibilityLabel={`Unblock ${name}`}><Text style={styles.smallText}>Unblock</Text></Pressable>
    </View>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)' },
  sheet: { backgroundColor: C.panelDeep, borderTopLeftRadius: 20, borderTopRightRadius: 20, borderWidth: 1, borderColor: C.lineStrong, paddingHorizontal: 20, paddingTop: 10, paddingBottom: 26 },
  grip: { alignSelf: 'center', width: 38, height: 4, borderRadius: 2, backgroundColor: C.lineStrong, marginBottom: 14 },
  title: { fontSize: 16, fontWeight: '800', color: C.ink, marginBottom: 8 },
  big: { fontSize: 22, fontWeight: '800', color: C.pink, marginBottom: 8 },
  detail: { fontSize: 11, lineHeight: 16, color: C.muted, marginBottom: 6 },
  label: { fontSize: 8, letterSpacing: 1.4, fontWeight: '800', color: C.cyan, marginTop: 14, marginBottom: 6 },
  mono: { fontSize: 13, color: C.ink, fontFamily: 'monospace', marginBottom: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: C.line },
  rowText: { fontSize: 12, color: C.ink, fontWeight: '600' },
  rowSub: { fontSize: 7.5, letterSpacing: 1, color: C.muted, marginTop: 3 },
  dot: { width: 9, height: 9, borderRadius: 5 },
  avatar: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  avatarLetter: { color: C.inverseInk, fontWeight: '800' },
  small: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 9, borderWidth: 1, borderColor: C.lineStrong, backgroundColor: C.panel },
  smallText: { fontSize: 10, color: C.ink, fontWeight: '700' },
  addRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 },
  input: { flex: 1, height: 40, borderRadius: 10, borderWidth: 1, borderColor: C.lineStrong, backgroundColor: C.panel, color: C.ink, paddingHorizontal: 11, fontSize: 12 },
  action: { marginTop: 14, height: 46, borderRadius: 12, backgroundColor: C.pink, alignItems: 'center', justifyContent: 'center' },
  actionText: { color: C.inverseInk, fontWeight: '800', fontSize: 13 },
  done: { alignSelf: 'flex-end', marginTop: 14, paddingHorizontal: 16, paddingVertical: 9 },
  doneText: { color: C.cyan, fontWeight: '800', fontSize: 12 },
}));
