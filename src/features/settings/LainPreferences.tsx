import { themedStyles } from '../../theme/themedStyles';
// Settings sections for Lain: which model, where she thinks, and her news sources.
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { C } from '../../theme/colors';
import { Eyebrow } from '../../ui/Eyebrow';

import { isInstalled, isUsable, resolveModel, type LainModelId } from '../../../modules/lain-ai/src';
import { useModels } from '../lain/modelCatalog';
import { useDesktopLink, type LainEngine } from '../lain/desktopLink';
import { DEFAULT_NEWS_FEEDS, NEWS_FEEDS, type NewsTopic } from '../../lib/news';

export type ModelId = LainModelId;

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

export function ModelChoice({ value, testBuilds, onChange }: { value: ModelId; testBuilds: boolean; onChange: (value: ModelId) => void }) {
  const models = useModels();
  const options = { isInstalled, models, testBuilds };
  const current = resolveModel(value, options).id;
  return (
    <>
      <Eyebrow>LAIN'S MIND</Eyebrow>
      <Text style={styles.hint}>Her mind: the model Lain runs on.</Text>
      <View style={styles.models}>
        {Object.values(models).map((model) => {
          const selected = current === model.id;
          const usable = isUsable(model, options);
          return (
            <Pressable key={model.id} accessibilityRole="radio" accessibilityState={{ selected, disabled: !usable }} disabled={!usable} onPress={() => onChange(model.id)} style={[styles.model, selected && styles.modelSelected, !usable && styles.modelUnavailable]}>
              <View style={styles.modelTop}>
                <Text style={styles.modelName}>{model.name}</Text>
                <View style={[styles.radio, selected && styles.radioSelected]}>{selected && <View style={styles.radioInner} />}</View>
              </View>
              <Text style={styles.modelTag}>{model.available ? `${model.tag} · ${gb(model.bytes)}` : usable ? `TEST BUILD${model.version ? ` V${model.version}` : ''} · ${gb(model.bytes)} · NOT RELEASED` : 'COMING SOON'}</Text>
              <Text style={styles.modelDetail}>{model.detail}</Text>
            </Pressable>
          );
        })}
      </View>
      <View style={styles.note}>
        <Text style={styles.noteGlyph}>✳</Text>
        <Text style={styles.noteText}>Lain is an AI character. Her model is downloaded once and runs only on this device.</Text>
      </View>
    </>
  );
}

const ENGINES: Array<{ id: LainEngine; name: string; sub: string; detail: string }> = [
  { id: 'auto', name: 'Automatic', sub: 'COMPUTER WHEN REACHABLE · ELSE PHONE', detail: "Your computer's bigger model when it's reachable (at home or through the relay), this phone's model when it isn't." },
  { id: 'desktop', name: 'My computer', sub: 'LAIN I/O DESKTOP', detail: "Only your computer. She can't answer when it's off or there's no connection." },
  { id: 'phone', name: 'This phone', sub: 'ON-DEVICE · OFFLINE', detail: 'Only the model on this phone. Nothing leaves it.' },
];

/** Phone: whether Lain thinks with this phone's model or your computer's (docs/PLAN-desktop.md §6). */
export function EngineChoice({ value, onChange }: { value: LainEngine; onChange: (value: LainEngine) => void }) {
  const link = useDesktopLink();
  const name = link.desktop?.name ?? 'your computer';
  const line = value === 'phone' ? '' : {
    off: '',
    searching: 'Looking for your computer. Open Lain IO on it, signed in to this account.',
    connecting: `Connecting to ${name}…`,
    connected: `● Connected to ${name}${link.via === 'relay' ? ' through the relay' : ' on this Wi-Fi'}${link.model ? ` · ${link.model.name}${link.model.backend ? ` on the ${link.model.backend}` : ''}` : ''}`,
    unreachable: `${name} isn't reachable${link.error ? `: ${link.error}` : ''}. It has to be on, with Lain IO open.`,
  }[link.state];
  return (
    <>
      <Eyebrow>WHERE LAIN THINKS</Eyebrow>
      <Text style={styles.hint}>Use the model on your computer (Lain I/O Desktop) from this phone. Her memory, tools and approvals stay here.</Text>
      <View style={styles.models}>
        {ENGINES.map((engine) => {
          const selected = value === engine.id;
          return (
            <Pressable key={engine.id} accessibilityRole="radio" accessibilityState={{ selected }} onPress={() => onChange(engine.id)} style={[styles.model, selected && styles.modelSelected]}>
              <View style={styles.modelTop}>
                <Text style={styles.modelName}>{engine.name}</Text>
                <View style={[styles.radio, selected && styles.radioSelected]}>{selected && <View style={styles.radioInner} />}</View>
              </View>
              <Text style={styles.modelTag}>{engine.sub}</Text>
              <Text style={styles.modelDetail}>{engine.detail}</Text>
            </Pressable>
          );
        })}
      </View>
      {line ? (
        <View style={styles.note}>
          <Text style={styles.noteGlyph}>{link.state === 'connected' ? '◉' : '○'}</Text>
          <Text style={styles.noteText}>{line}</Text>
        </View>
      ) : null}
    </>
  );
}

const TOPICS: Array<[NewsTopic, string]> = [['world', 'WORLD'], ['tech', 'TECH'], ['science', 'SCIENCE'], ['japan', 'JAPAN']];

/** Which RSS feeds Lain reads when you ask for the news. Each feed only sees the download request. */
export function NewsChoice({ value, onChange }: { value: string[] | undefined; onChange: (value: string[]) => void }) {
  const picked = value?.length ? value : DEFAULT_NEWS_FEEDS;
  const toggle = (id: string) => {
    const next = picked.includes(id) ? picked.filter((f) => f !== id) : [...picked, id];
    if (next.length) onChange(next);
  };
  return (
    <>
      <Eyebrow>LAIN'S NEWS SOURCES</Eyebrow>
      <Text style={styles.hint}>Ask Lain “what’s the news?”. She reads these feeds directly: nobody sees what you ask about.</Text>
      {TOPICS.map(([topic, label]) => (
        <View key={topic} style={styles.newsGroup}>
          <Text style={styles.newsTopic}>{label}</Text>
          <View style={styles.chips}>
            {NEWS_FEEDS.filter((f) => f.topic === topic).map((feed) => {
              const on = picked.includes(feed.id);
              return (
                <Pressable key={feed.id} accessibilityRole="checkbox" accessibilityState={{ checked: on }} onPress={() => toggle(feed.id)} style={[styles.chip, on && styles.chipOn]}>
                  <Text style={[styles.chipText, on && styles.chipTextOn]}>{on ? '✓ ' : ''}{feed.name}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ))}
      <View style={{ height: 18 }} />
    </>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  newsGroup: { marginBottom: 10 },
  newsTopic: { fontSize: 7, color: C.cyan, letterSpacing: 1.3, fontWeight: '800', marginBottom: 6 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  chip: { paddingHorizontal: 11, paddingVertical: 7, borderRadius: 16, borderWidth: 1, borderColor: C.line, backgroundColor: C.panel },
  chipOn: { borderColor: C.pink, backgroundColor: C.panelSelected },
  chipText: { fontSize: 10, color: C.muted, fontWeight: '600' },
  chipTextOn: { color: C.ink, fontWeight: '700' },
  hint: { fontSize: 10, color: C.muted, marginTop: 6, marginBottom: 10 },
  models: { gap: 9, marginBottom: 14 },
  model: { padding: 13, borderRadius: 13, backgroundColor: C.panel, borderWidth: 1, borderColor: C.line },
  modelUnavailable: { opacity: 0.5 },
  modelSelected: { borderColor: C.pink, backgroundColor: C.panelSelected },
  modelTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  modelName: { fontSize: 13, color: C.ink, fontWeight: '700' },
  modelTag: { fontSize: 7, color: C.cyan, letterSpacing: 1.3, fontWeight: '800', marginTop: 5 },
  modelDetail: { fontSize: 9, lineHeight: 14, color: C.muted, marginTop: 6, paddingRight: 20 },
  radio: { height: 18, width: 18, borderRadius: 9, borderWidth: 1.5, borderColor: C.muted, alignItems: 'center', justifyContent: 'center' },
  radioSelected: { borderColor: C.pink },
  radioInner: { height: 8, width: 8, borderRadius: 4, backgroundColor: C.pink },
  note: { flexDirection: 'row', alignItems: 'flex-start', gap: 9, padding: 12, marginBottom: 24, borderRadius: 12, backgroundColor: C.panelDeep, borderWidth: 1, borderColor: C.lineStrong },
  noteGlyph: { fontSize: 15, color: C.cyan },
  noteText: { flex: 1, fontSize: 9, lineHeight: 14, color: C.muted },
}));
