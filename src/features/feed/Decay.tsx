import { themedStyles } from '../../theme/themedStyles';
// Posts last a month unless they're among the top of their month (plan §2b). This makes that
// visible: a post slowly decays as it ages (it fades, scanlines and colour fringing creep in,
// and in its last days it flickers), and a small meter shows how close it is to being kept.
// Kept posts are archived: they stop decaying and carry an ∞ mark.
import React, { useEffect, useRef } from 'react';
import { Animated, Easing, StyleSheet, Text, View } from 'react-native';
import { useNow } from '../../db/hooks';
import { getDb, type Post } from '../../db/native';
import { C } from '../../theme/colors';

/** Score that makes a post eligible to be kept (the relay's KEEP_MIN_SCORE). */
export const KEEP_MIN_SCORE = 5;
const DAY = 86_400_000;
const SCANLINES = 18;

export type Life = { kept: boolean; fraction: number; expiresAt: number } | null;

/** Where `post` is in its month; re-checked every minute. */
export function usePostLife(post: Post): Life {
  const now = useNow(60_000);
  try { return getDb().moderation.lifespan(post, now); } catch { return null; }
}

/** 0 for a fresh post, rising to 1 at deletion. Eased so the first week barely changes. */
export const decayOf = (life: Life) => (life && !life.kept ? life.fraction ** 1.6 : 0);

/** Fades the whole card with age, and flickers it now and then in its final days. */
export function DecayFrame({ life, style, children }: { life: Life; style?: any; children: React.ReactNode }) {
  const decay = decayOf(life);
  const flicker = useRef(new Animated.Value(1)).current;
  const dying = decay > 0.6;
  useEffect(() => {
    if (!dying) { flicker.setValue(1); return; }
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const glitch = () => {
      if (!alive) return;
      Animated.sequence([
        Animated.timing(flicker, { toValue: 0.55, duration: 40, easing: Easing.linear, useNativeDriver: true }),
        Animated.timing(flicker, { toValue: 0.9, duration: 50, useNativeDriver: true }),
        Animated.timing(flicker, { toValue: 0.6, duration: 30, useNativeDriver: true }),
        Animated.timing(flicker, { toValue: 1, duration: 90, useNativeDriver: true }),
      ]).start(() => { timer = setTimeout(glitch, 2500 + Math.random() * 6000); });
    };
    timer = setTimeout(glitch, Math.random() * 4000);
    return () => { alive = false; clearTimeout(timer); flicker.stopAnimation(); };
  }, [dying, flicker]);
  return (
    <Animated.View style={[style, { opacity: Animated.multiply(flicker, 1 - 0.4 * decay) }]}>
      {children}
      {decay > 0.15 ? <Scanlines strength={decay} /> : null}
    </Animated.View>
  );
}

function Scanlines({ strength }: { strength: number }) {
  return (
    <View pointerEvents="none" style={styles.scanlines}>
      {Array.from({ length: SCANLINES }, (_, i) => <View key={i} style={[styles.scanline, { opacity: 0.08 + 0.3 * strength * (i % 3 === 0 ? 1 : 0.5) }]} />)}
    </View>
  );
}

/** Post text with a pink/cyan colour fringe that grows as the post decays. */
export function DecayText({ text, decay, style }: { text: string; decay: number; style: any }) {
  if (decay < 0.3) return <Text style={style}>{text}</Text>;
  const shift = 0.6 + 1.6 * decay;
  return (
    <View>
      <Text style={[style, styles.ghost, { color: C.pink, opacity: 0.45 * decay, left: shift }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">{text}</Text>
      <Text style={[style, styles.ghost, { color: C.cyan, opacity: 0.45 * decay, left: -shift }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">{text}</Text>
      <Text style={style}>{text}</Text>
    </View>
  );
}

/** "Fades in 12d" and a keep meter (score toward KEEP_MIN_SCORE), or the archived mark. */
export function LifeMeter({ life, score }: { life: Life; score: number }) {
  const now = useNow(60_000);
  if (!life) return null;
  if (life.kept) {
    return (
      <View style={styles.meter} accessibilityLabel="Archived. This post is kept forever.">
        <Text style={[styles.label, { color: C.cyan }]}>∞  ARCHIVED · KEPT FOREVER</Text>
      </View>
    );
  }
  const left = Math.max(0, life.expiresAt - now);
  const days = Math.floor(left / DAY);
  const when = days >= 1 ? `${days}D` : `${Math.max(1, Math.ceil(left / 3_600_000))}H`;
  const filled = Math.min(KEEP_MIN_SCORE, Math.max(0, Math.floor(score)));
  const eligible = score >= KEEP_MIN_SCORE;
  return (
    <View style={styles.meter} accessibilityLabel={`Fades in ${when.toLowerCase()}. Keep score ${score}; posts need ${KEEP_MIN_SCORE} and a place in the top 1% of their month to be kept.`}>
      <Text style={[styles.label, life.fraction > 0.8 && { color: C.danger }]}>◌  FADES IN {when}</Text>
      <View style={styles.keep}>
        <Text style={[styles.label, eligible && { color: C.cyan }]}>{eligible ? 'IN THE RUNNING' : 'KEEP'}</Text>
        <View style={styles.pips}>
          {Array.from({ length: KEEP_MIN_SCORE }, (_, i) => <View key={i} style={[styles.pip, i < filled && styles.pipOn, eligible && styles.pipEligible]} />)}
        </View>
        <Text style={styles.label}>{score}</Text>
      </View>
    </View>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  scanlines: { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, justifyContent: 'space-evenly' },
  scanline: { height: 1, backgroundColor: C.panelDeep },
  ghost: { position: 'absolute', top: 0, right: 0 },
  meter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 12 },
  label: { fontSize: 8, letterSpacing: 1.4, color: C.muted, fontWeight: '700' },
  keep: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pips: { flexDirection: 'row', gap: 2 },
  pip: { width: 7, height: 4, borderRadius: 1, backgroundColor: C.line },
  pipOn: { backgroundColor: C.pink },
  pipEligible: { backgroundColor: C.cyan },
}));
