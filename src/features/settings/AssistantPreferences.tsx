import { themedStyles } from '../../theme/themedStyles';
// Settings for Lain as an assistant (docs/PLAN-assistant.md): the phone's assistant button, the
// morning brief, and her memory: what she knows about you and the reminders she holds. Both
// lists are shown here, inline, and each item can be deleted.
import React, { useEffect, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { LainAi, type SurfaceStatus } from '../../../modules/lain-ai/src';
import { useLainListItems, useLainMemory, useLainReminders } from '../../db/hooks';
import { getDb, type Settings } from '../../db/native';
import { showError } from '../../lib/alerts';
import { C } from '../../theme/colors';
import { Eyebrow } from '../../ui/Eyebrow';
import { allowNotifications } from '../lain/assistant/tools';
import { reminderNext } from '../lain/assistant/notices';
import { repeatLabel, spokenWhen } from '../lain/assistant/when';
import { SettingGroup, SettingLink, SettingRow, rows } from './SettingRows';

/** Tapping "Morning brief" steps through these. */
const BRIEF_TIMES = ['', '07:00', '07:30', '08:00', '09:00'];
/** "Keep Lain loaded": minutes after the last use; 0 = always. */
const KEEP_WARM = [0, 60, 10];
const keepWarmLabel = (m: number) => (m === 0 ? 'ALWAYS' : m >= 60 ? `${m / 60} H` : `${m} MIN`);

/** Lain outside the app (docs/PLAN-3d-widget.md): the widget, refreshed on return from Android's screens. */
function useSurfaceStatus(): [SurfaceStatus | null, () => void] {
  const read = () => { try { return LainAi?.getSurfaceStatus?.() ?? null; } catch { return null; } };
  const [status, setStatus] = useState(read);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => { if (state === 'active') setStatus(read()); });
    return () => sub.remove();
  }, []);
  return [status, () => setStatus(read())];
}

function useAssistantStatus() {
  const read = () => { try { return LainAi?.getAssistantStatus?.() ?? null; } catch { return null; } };
  const [status, setStatus] = useState(read);
  // The user picks the assistant in Android's settings and comes back: look again.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => { if (state === 'active') setStatus(read()); });
    return () => sub.remove();
  }, []);
  return status;
}

export function AssistantChoice({ settings, save }: { settings: Settings | null; save: (patch: Partial<Omit<Settings, 'updatedAt'>>) => void }) {
  const status = useAssistantStatus();
  const memory = useLainMemory();
  const reminders = useLainReminders().map((r) => ({ ...r, next: reminderNext(r) })).filter((r) => r.next > Date.now()).sort((a, b) => a.next - b.next);
  const [open, setOpen] = useState<'memory' | 'reminders' | 'lists' | null>(null);
  const items = useLainListItems();
  const memoryOn = settings?.lainMemory !== false;
  const [surfaces, refreshSurfaces] = useSurfaceStatus();
  const [keepWarm, setKeepWarm] = useState(() => { try { return LainAi?.getKeepWarm?.() ?? 0; } catch { return 0; } });
  const [widgetHint, setWidgetHint] = useState(false);
  const notifyOn = (() => { try { return Boolean(LainAi?.notificationAccess?.()); } catch { return false; } })();
  const brief = settings?.morningBrief ?? '';

  const nextBrief = async () => {
    const next = BRIEF_TIMES[(BRIEF_TIMES.indexOf(brief) + 1) % BRIEF_TIMES.length];
    if (next) await allowNotifications();
    save({ morningBrief: next });
  };

  return (
    <>
      <Eyebrow>LAIN AS ASSISTANT</Eyebrow>
      <Text style={styles.hint}>She can set timers, alarms and reminders, add events and send things for you. Anything she sends or posts waits for your yes.</Text>
      <SettingGroup>
        {LainAi?.openAssistantSettings ? (
          <SettingLink
            label="Phone assistant"
            value={status?.isDefault ? 'LAIN · ON' : 'SET UP'}
            onPress={() => { LainAi?.openAssistantSettings?.().catch(showError('Phone assistant', 'Could not open Android settings.')); }}
          />
        ) : null}
        {!status?.isDefault && LainAi?.openAssistantSettings ? (
          <Text style={styles.inline}>Choose Lain IO under “Digital assistant app”. Then long-press the power button to talk to Lain from anywhere.</Text>
        ) : null}
 {surfaces ? (
          <>
            <SettingLink
              label="Widget"
              value={surfaces.widgets ? `${surfaces.widgets} ON HOME SCREEN` : 'ADD'}
              onPress={() => {
                if (!surfaces.canPinWidget) { setWidgetHint(true); return; }
                LainAi?.pinWidget?.().then((ok) => { if (!ok) setWidgetHint(true); }).catch(() => setWidgetHint(true));
              }}
            />
            {widgetHint || (!surfaces.widgets && !surfaces.canPinWidget) ? (
              <Text style={styles.inline}>Long-press your home screen → Widgets → Lain IO.</Text>
            ) : null}
            <SettingLink
              label="Notifications"
              value={notifyOn ? 'LAIN CAN READ THEM' : 'ALLOW'}
              onPress={() => { LainAi?.openNotificationAccess?.().catch(showError('Notifications', 'Could not open Android settings.')); }}
            />
            {!notifyOn ? <Text style={styles.inline}>Lets her read your notifications aloud, say which matter, and reply in WhatsApp, Signal or Messages after you say yes. Nothing leaves the phone.</Text> : null}
            <SettingLink
              label="3D in the app"
              value={settings?.lainRenderer === 'three' ? 'THREE.JS' : 'NATIVE'}
              onPress={() => save({ lainRenderer: settings?.lainRenderer === 'three' ? 'native' : 'three' })}
            />
            <SettingLink
              label="Keep Lain loaded"
              value={keepWarmLabel(keepWarm)}
              onPress={() => {
                const next = KEEP_WARM[(KEEP_WARM.indexOf(keepWarm) + 1) % KEEP_WARM.length];
                LainAi?.setKeepWarm?.(next);
                setKeepWarm(next);
              }}
            />
            {keepWarm ? <Text style={styles.inline}>The model (2.6 GB) leaves memory after {keepWarmLabel(keepWarm).toLowerCase()} unused. The next request loads it again, which takes a few seconds.</Text> : null}
          </>
        ) : null}
        <SettingLink label="Morning brief" value={brief ? `DAILY · ${brief}` : 'OFF'} onPress={() => void nextBrief()} />
        <SettingRow
          label="Memory"
          detail="Lain uses what she knows about you, and saves what you ask her to remember. Encrypted, on your devices"
          value={memoryOn}
          onChange={(lainMemory) => save({ lainMemory })}
        />
        <SettingLink label="What Lain knows" value={String(memory.length)} onPress={() => setOpen(open === 'memory' ? null : 'memory')} />
        {open === 'memory' ? (
          <ItemList
            empty="Nothing yet. Tell her “remember that…”."
            items={memory.map((f) => ({ id: f.id, text: f.text }))}
            onDelete={(id) => { getDb().lain.deleteMemory(id).catch(showError('Memory', 'Could not delete.')); }}
          />
        ) : null}
        <SettingLink label="Reminders" value={String(reminders.length)} onPress={() => setOpen(open === 'reminders' ? null : 'reminders')} />
        {open === 'reminders' ? (
          <ItemList
            empty="None. Ask her “remind me to… at 6”."
            items={reminders.map((r) => ({ id: r.id, text: r.text, meta: `${spokenWhen(r.next)}${r.repeat ? ` · ${repeatLabel(r.repeat, r.at)}` : ''}`.toUpperCase() }))}
            onDelete={(id) => { getDb().lain.deleteReminder(id).catch(showError('Reminders', 'Could not delete.')); }}
          />
        ) : null}
        <SettingLink label="Lists" value={String(items.length)} onPress={() => setOpen(open === 'lists' ? null : 'lists')} />
        {open === 'lists' ? (
          <ItemList
            empty="Empty. Ask her “add milk to my shopping list”."
            items={items.map((i) => ({ id: i.id, text: i.text, meta: i.list.toUpperCase() }))}
            onDelete={(id) => { getDb().lain.removeListItem(id).catch(showError('Lists', 'Could not delete.')); }}
          />
        ) : null}
      </SettingGroup>
    </>
  );
}

function ItemList({ items, empty, onDelete }: { items: Array<{ id: string; text: string; meta?: string }>; empty: string; onDelete: (id: string) => void }) {
  if (!items.length) return <Text style={styles.inline}>{empty}</Text>;
  return (
    <View>
      {items.map((item) => (
        <View key={item.id} style={styles.item}>
          <View style={{ flex: 1 }}>
            {item.meta ? <Text style={styles.meta}>{item.meta}</Text> : null}
            <Text style={rows.detail}>{item.text}</Text>
          </View>
          <Pressable onPress={() => onDelete(item.id)} hitSlop={10} accessibilityRole="button" accessibilityLabel={`Delete: ${item.text}`}>
            <Text style={styles.delete}>×</Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  hint: { color: C.muted, fontSize: 10, lineHeight: 15, marginTop: 6 },
  inline: { color: C.muted, fontSize: 9, lineHeight: 14, paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1, borderColor: C.line },
  item: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 9, borderBottomWidth: 1, borderColor: C.line, backgroundColor: C.panelDeep },
  meta: { color: C.cyan, fontSize: 7, letterSpacing: 1.2, fontWeight: '800', marginBottom: 3 },
  delete: { color: C.danger, fontSize: 18, paddingHorizontal: 4 },
}));
