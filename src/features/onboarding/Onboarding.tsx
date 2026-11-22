// First run after sign-up (Settings.onboarded === false; "Getting started" in Settings replays it):
// what Lain IO is, Lain's one-time download, message notifications, and following someone.
// Every step can be skipped; nothing here is required to use the app.
import React, { useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useNavigation } from '../../app/navigation';
import { useFollowing, useSession, useSettings } from '../../db/hooks';
import { getDb, normalizeUsername } from '../../db/native';
import { errorMessage, showError } from '../../lib/alerts';
import { C } from '../../theme/colors';
import { themedStyles } from '../../theme/themedStyles';
import { Brand } from '../../ui/Brand';
import { allowNotifications } from '../lain/assistant/tools';
import { useLain } from '../lain/LainProvider';

const STEPS = ['welcome', 'lain', 'notify', 'people'] as const;
type Step = (typeof STEPS)[number];

export function Onboarding() {
  const [step, setStep] = useState<Step>('welcome');
  const [, update] = useSettings();
  const nav = useNavigation();
  const index = STEPS.indexOf(step);
  const finish = (page: 'home' | 'friends' | 'lain' = 'home') => {
    update({ onboarded: true }).catch(showError('Settings', 'Could not save.'));
    nav.go(page);
  };
  const next = () => (index < STEPS.length - 1 ? setStep(STEPS[index + 1]) : finish());
  return (
    <View style={styles.overlay}>
      <View style={styles.top}>
        <Brand />
        <Pressable onPress={() => finish()} hitSlop={12} accessibilityRole="button"><Text style={styles.skip}>Skip</Text></Pressable>
      </View>
      <View style={styles.dots}>{STEPS.map((s, i) => <View key={s} style={[styles.dot, i <= index && styles.dotOn]} />)}</View>
      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        {step === 'welcome' ? <Welcome onNext={next} />
          : step === 'lain' ? <MeetLain onNext={next} />
          : step === 'notify' ? <Notify onNext={next} />
          : <People onDone={(followed) => finish(followed ? 'friends' : 'home')} />}
      </ScrollView>
    </View>
  );
}

function Welcome({ onNext }: { onNext: () => void }) {
  const session = useSession();
  return (
    <>
      <Text style={styles.eyebrow}>CONNECTED</Text>
      <Text style={styles.title}>Welcome to the Wired{session ? `, @${session.username}` : ''}.</Text>
      <Point glyph="◈" title="Your account is a key" text="It lives on your devices, not on our servers. Keep your password and recovery code safe: nobody can reset them for you." />
      <Point glyph="✉" title="Messages are end to end" text="Only you and the people you write to can read them. Relays just pass sealed envelopes along." />
      <Point glyph="⌛" title="Posts fade" text="Posts expire after a month. The most liked and reposted ones are kept for good." />
      <Primary title="Next" onPress={onNext} />
    </>
  );
}

function MeetLain({ onNext }: { onNext: () => void }) {
  const lain = useLain();
  const size = `${(lain.model.bytes / 1e9).toFixed(1)} GB`;
  const started = lain.status === 'downloading' || lain.status === 'loading';
  const ready = !['missing', 'error', 'downloading', 'loading'].includes(lain.status);
  const download = () => {
    void lain.prepare({ quiet: true });
    if (lain.voice === 'missing') void lain.downloadVoice();
    onNext();
  };
  return (
    <>
      <Text style={styles.eyebrow}>LOCAL INTELLIGENCE</Text>
      <Text style={styles.title}>Lain lives on your phone.</Text>
      <Text style={styles.text}>She’s an AI character who runs entirely on this device: what you tell her stays here, and she works offline. She can also help with reminders, your agenda and what you missed in the Wired.</Text>
      <View style={styles.card}>
        <Text style={styles.cardTitle}>{lain.model.name}</Text>
        <Text style={styles.cardText}>{ready ? 'Already on this phone.' : started ? `Downloading… ${lain.progress}%` : `One-time download of ${size}, plus her voice (about 100 MB). Use Wi-Fi if you can; it keeps going while you look around.`}</Text>
      </View>
      {ready || started ? <Primary title="Next" onPress={onNext} /> : (
        <>
          <Primary title={`Download Lain · ${size}`} onPress={download} />
          <Secondary title="Later" onPress={onNext} />
        </>
      )}
    </>
  );
}

function Notify({ onNext }: { onNext: () => void }) {
  const [, update] = useSettings();
  const choose = async (on: boolean) => {
    if (on && !(await allowNotifications())) {
      Alert.alert('Notifications are off', 'You can allow them later in Android settings, then turn on Message notifications in Settings.');
      on = false;
    }
    update({ messageNotifications: on }).catch(showError('Settings', 'Could not save.'));
    onNext();
  };
  return (
    <>
      <Text style={styles.eyebrow}>SIGNALS</Text>
      <Text style={styles.title}>Know when someone writes.</Text>
      <Text style={styles.text}>Lain IO has no push server reading your mail. Instead your phone checks your encrypted inbox about every 15 minutes and tells you who wrote. The message itself only shows if you turn that on in Settings.</Text>
      <Primary title="Turn on notifications" onPress={() => void choose(true)} />
      <Secondary title="Not now" onPress={() => void choose(false)} />
    </>
  );
}

function People({ onDone }: { onDone: (followed: boolean) => void }) {
  const following = useFollowing();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState<string[]>([]);
  const follow = async () => {
    const username = normalizeUsername(name);
    if (!username || busy) return;
    setBusy(true);
    try {
      const db = getDb();
      const pub = await db.usernames.resolve(username, { fresh: true });
      if (!pub) { Alert.alert('Not found', `No one is called @${username} yet.`); return; }
      if (pub === db.session?.pub) { Alert.alert('That’s you', 'Try someone else’s username.'); return; }
      await db.social.follow(pub);
      setAdded((list) => [...list, username]);
      setName('');
    } catch (failure) {
      Alert.alert('Follow failed', errorMessage(failure, 'Try again.'));
    } finally { setBusy(false); }
  };
  return (
    <>
      <Text style={styles.eyebrow}>CONNECTIONS</Text>
      <Text style={styles.title}>Find your people.</Text>
      <Text style={styles.text}>Follow friends by username to see their posts and message them. There’s no contact upload and no suggestions engine: you choose who’s in your Wired.</Text>
      <View style={styles.search}>
        <Text style={styles.at}>@</Text>
        <TextInput value={name} onChangeText={setName} onSubmitEditing={() => void follow()} placeholder="username" placeholderTextColor={C.muted} autoCapitalize="none" autoCorrect={false} returnKeyType="go" style={styles.input} accessibilityLabel="Username to follow" />
        <Pressable onPress={() => void follow()} style={styles.follow} accessibilityRole="button"><Text style={styles.followText}>{busy ? '…' : 'Follow'}</Text></Pressable>
      </View>
      {added.map((u) => <Text key={u} style={styles.added}>✓ Following @{u}</Text>)}
      <Primary title={added.length || following.items.length ? 'Enter the Wired' : 'Skip for now'} onPress={() => onDone(added.length > 0)} />
    </>
  );
}

function Point({ glyph, title, text }: { glyph: string; title: string; text: string }) {
  return (
    <View style={styles.point}>
      <Text style={styles.pointGlyph}>{glyph}</Text>
      <View style={{ flex: 1 }}>
        <Text style={styles.pointTitle}>{title}</Text>
        <Text style={styles.pointText}>{text}</Text>
      </View>
    </View>
  );
}

const Primary = ({ title, onPress }: { title: string; onPress: () => void }) => (
  <Pressable onPress={onPress} style={styles.primary} accessibilityRole="button"><Text style={styles.primaryText}>{title}</Text></Pressable>
);
const Secondary = ({ title, onPress }: { title: string; onPress: () => void }) => (
  <Pressable onPress={onPress} style={styles.secondary} accessibilityRole="button"><Text style={styles.secondaryText}>{title}</Text></Pressable>
);

const styles = themedStyles(() => StyleSheet.create({
  overlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: C.bg, paddingTop: 54, zIndex: 50, elevation: 50 },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 22 },
  skip: { color: C.muted, fontSize: 12, fontWeight: '700' },
  dots: { flexDirection: 'row', gap: 6, paddingHorizontal: 22, marginTop: 22 },
  dot: { flex: 1, height: 3, borderRadius: 2, backgroundColor: C.line },
  dotOn: { backgroundColor: C.pink },
  body: { padding: 22, paddingBottom: 40 },
  eyebrow: { color: C.cyan, fontSize: 8, letterSpacing: 1.6, fontWeight: '800', marginTop: 12 },
  title: { color: C.ink, fontSize: 26, fontWeight: '800', lineHeight: 32, marginTop: 8, marginBottom: 14 },
  text: { color: C.muted, fontSize: 13, lineHeight: 20, marginBottom: 18 },
  point: { flexDirection: 'row', gap: 13, padding: 13, borderRadius: 13, backgroundColor: C.panel, borderWidth: 1, borderColor: C.line, marginBottom: 10 },
  pointGlyph: { color: C.pink, fontSize: 18, width: 22, textAlign: 'center' },
  pointTitle: { color: C.ink, fontSize: 13, fontWeight: '700' },
  pointText: { color: C.muted, fontSize: 11, lineHeight: 16, marginTop: 4 },
  card: { padding: 15, borderRadius: 14, backgroundColor: C.panelDeep, borderWidth: 1, borderColor: C.pink, marginBottom: 18 },
  cardTitle: { color: C.ink, fontSize: 15, fontWeight: '800' },
  cardText: { color: C.muted, fontSize: 11, lineHeight: 16, marginTop: 6 },
  primary: { height: 52, borderRadius: 13, backgroundColor: C.pink, alignItems: 'center', justifyContent: 'center', marginTop: 10 },
  primaryText: { color: C.inverseInk, fontSize: 14, fontWeight: '800' },
  secondary: { height: 48, borderRadius: 13, borderWidth: 1, borderColor: C.lineStrong, backgroundColor: C.panelRaised, alignItems: 'center', justifyContent: 'center', marginTop: 10 },
  secondaryText: { color: C.ink, fontSize: 13, fontWeight: '700' },
  search: { flexDirection: 'row', alignItems: 'center', height: 48, borderRadius: 12, backgroundColor: C.panel, borderWidth: 1, borderColor: C.lineStrong, paddingLeft: 13, marginBottom: 10 },
  at: { color: C.muted, fontSize: 14, marginRight: 4 },
  input: { flex: 1, color: C.ink, fontSize: 14 },
  follow: { height: 48, paddingHorizontal: 16, justifyContent: 'center', borderLeftWidth: 1, borderLeftColor: C.lineStrong },
  followText: { color: C.cyan, fontWeight: '800', fontSize: 12 },
  added: { color: C.green, fontSize: 12, marginBottom: 6 },
}));
