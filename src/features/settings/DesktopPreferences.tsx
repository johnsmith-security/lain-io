import { themedStyles } from '../../theme/themedStyles';
// Lain I/O Desktop's own settings (docs/PLAN-desktop.md): this computer's model, your relay (and the
// address your phones can use), web search, and plugins (MCP servers) with a permission per tool.
// Only shown in the desktop build (LainAi.desktop).
import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { LainAi } from '../../../modules/lain-ai/src';
import { syncPluginTools } from '../../desktop/plugins';
import { showError } from '../../lib/alerts';
import { C, MONO } from '../../theme/colors';
import { Eyebrow } from '../../ui/Eyebrow';
import { SettingGroup, SettingLink, rows } from './SettingRows';

type Permission = 'ask' | 'allow' | 'off';
type Tool = { name: string; tool: string; description: string; permission: Permission };
type Plugin = { id: string; name: string; enabled: boolean; command?: string; args?: string[]; url?: string; headers?: Record<string, string>; permissions?: Record<string, Permission>; connected?: boolean; error?: string; tools?: Tool[] };
type Status = {
  model: { id: string; name: string; state: string; error: string; backend?: string; download: { got: number; total: number } | null; ramGb: number; catalog: Array<{ id: string; name: string; sizeGb: number; downloaded: boolean; fits: boolean }> };
  relay: { port: number; peers: string[]; addresses: string[] };
  link?: Link;
};
type Link = { name: string; enabled: boolean; ready: boolean; relay?: { enabled: boolean; available: boolean; state: string; host: string }; devices: Array<{ id: string; name: string; lastSeen: number; blocked?: boolean; connected: boolean; via?: string }> };
type Desktop = {
  desktop?: boolean;
  desktopStatus: () => Promise<Status>;
  downloadDesktopModel: (id?: string) => Promise<unknown>;
  setLink: (o: { enabled?: boolean; relay?: boolean; device?: string; blocked?: boolean; forget?: boolean }) => Promise<unknown>;
  plugins: () => Promise<Plugin[]>;
  savePlugin: (p: Partial<Plugin>) => Promise<Plugin>;
  removePlugin: (id: string) => Promise<Plugin[]>;
};
const desktop = LainAi as unknown as Desktop | null;
export const isDesktop = Boolean(desktop?.desktop);

const RELAY_LABEL: Record<string, string> = { connected: 'ON', connecting: 'CONNECTING…', error: 'NO CONNECTION', off: 'OFF' };

function ago(at: number): string {
  const m = Math.round((Date.now() - at) / 60_000);
  if (m < 1) return 'JUST NOW';
  if (m < 60) return `${m} MIN AGO`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} H AGO` : `${Math.round(h / 24)} DAYS AGO`;
}

const NEXT: Record<Permission, Permission> = { ask: 'allow', allow: 'off', off: 'ask' };
const PERMISSION_LABEL: Record<Permission, string> = { ask: 'ASKS FIRST', allow: 'ALLOWED', off: 'OFF' };
const STATE_LABEL: Record<string, string> = { ready: 'READY', loading: 'LOADING…', stopped: 'STOPPED', missing: 'NOT DOWNLOADED', downloading: 'DOWNLOADING…', error: 'ERROR' };

/** Ready-made plugins: the fields to fill in. */
const PRESETS: Array<{ name: string; hint: string; make: (value: string, token: string) => Partial<Plugin> }> = [
  {
    name: 'Home Assistant',
    hint: 'Its address, e.g. http://homeassistant.local:8123, and a long-lived token (Profile → Security). Turn on the "Model Context Protocol Server" integration in Home Assistant first.',
    make: (value, token) => ({ name: 'Home Assistant', url: `${value.replace(/\/+$/, '')}/mcp_server/sse`, headers: { Authorization: `Bearer ${token}` } }),
  },
  {
    name: 'Files',
    hint: 'A folder Lain may read and write, e.g. ~/Documents/Lain',
    make: (value) => ({ name: 'Files', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', value.replace(/^~/, '$HOME')] }),
  },
  {
    name: 'Custom',
    hint: 'A command (npx … / uvx … / a program) or an http(s) URL of an MCP server. Optional: a token.',
    make: (value, token) => (/^https?:\/\//.test(value)
      ? { name: 'Plugin', url: value, ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) }
      : { name: value.split(/\s+/).find((w) => /[a-z]/.test(w) && !w.startsWith('-') && w !== 'npx' && w !== 'uvx')?.replace(/^@[^/]+\//, '').slice(0, 24) ?? 'Plugin', command: value.split(/\s+/)[0], args: value.split(/\s+/).slice(1) }),
  },
];

export function DesktopChoice() {
  const [status, setStatus] = useState<Status | null>(null);
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState<number | null>(null);
  const [value, setValue] = useState('');
  const [token, setToken] = useState('');

  const refresh = useCallback(async () => {
    if (!desktop) return;
    try { setStatus(await desktop.desktopStatus()); setPlugins(await desktop.plugins()); } catch { /* lain-server is starting */ }
  }, []);
  useEffect(() => { void refresh(); const t = setInterval(() => void refresh(), 3000); return () => clearInterval(t); }, [refresh]);
  if (!desktop?.desktop) return null;

  const save = async (p: Partial<Plugin>) => {
    try { await desktop.savePlugin(p); await refresh(); await syncPluginTools(); } catch (e) { showError('Plugins', 'Could not save the plugin.')(e); }
  };
  const m = status?.model;
  const progress = m?.download ? ` ${Math.floor((m.download.got / Math.max(1, m.download.total)) * 100)}%` : '';

  return (
    <>
      <Eyebrow>THIS COMPUTER</Eyebrow>
      <Text style={styles.hint}>Lain runs here with a bigger model, serves your phones, and uses your plugins. Nothing goes to a cloud AI.</Text>
      <SettingGroup>
        <SettingLink
          label={m ? m.name : 'Model'}
          value={m ? `${STATE_LABEL[m.state] ?? m.state.toUpperCase()}${progress}${m.state === 'ready' && m.backend ? ` · ${m.backend}` : ''}` : 'STARTING…'}
          onPress={m && m.state === 'missing' ? () => { void desktop.downloadDesktopModel(m.id).then(refresh); } : undefined}
        />
        {m?.state === 'missing' ? <Text style={styles.inline}>Tap to download it ({m.catalog.find((c) => c.id === m.id)?.sizeGb ?? '?'} GB). It stays on this computer.</Text> : null}
        {m?.state === 'error' ? <Text style={[styles.inline, { color: C.danger }]}>{m.error.slice(0, 240)}</Text> : null}
        {m?.backend === 'CPU' && m.state === 'ready' ? <Text style={styles.inline}>Running on the CPU because the GPU couldn't start, so replies are slow.</Text> : null}
        <SettingLink label="Your relay" value={status ? 'ON' : '…'} />
        {status ? (
          <Text style={styles.inline}>
            Your posts and messages sync through this computer too. Phones on this Wi-Fi can use it as their relay:{'\n'}
            <Text style={styles.mono}>{status.relay.addresses[0] ?? `ws://<this computer>:${status.relay.port}/gun`}</Text>
          </Text>
        ) : null}
        <SettingLink label="Web search" value="DUCKDUCKGO" />
      </SettingGroup>

      <Eyebrow>YOUR PHONES</Eyebrow>
      <Text style={styles.hint}>Phones signed in to your account use this computer's model: directly on the same Wi-Fi, and from anywhere else through the relay (Settings → Where Lain thinks on the phone). Everything between them is encrypted with your account's keys; the relay only passes it along.</Text>
      <SettingGroup>
        <SettingLink
          label="Serve my phones"
          value={!status?.link ? '…' : !status.link.enabled ? 'OFF' : status.link.ready ? 'ON' : 'SIGN IN FIRST'}
          onPress={status?.link ? () => { void desktop.setLink({ enabled: !status.link!.enabled }).then(refresh); } : undefined}
        />
        {status?.link?.relay?.available ? (
          <SettingLink
            label="From anywhere"
            value={!status.link.relay.enabled ? 'OFF' : !status.link.ready ? '—' : RELAY_LABEL[status.link.relay.state] ?? status.link.relay.state.toUpperCase()}
            onPress={() => { void desktop.setLink({ relay: !status.link!.relay!.enabled }).then(refresh); }}
          />
        ) : null}
        {(status?.link?.devices ?? []).map((d) => (
          <View key={d.id}>
            <SettingLink
              label={d.name}
              value={d.blocked ? 'BLOCKED' : d.connected ? (d.via === 'relay' ? 'CONNECTED · RELAY' : 'CONNECTED · WI-FI') : `SEEN ${ago(d.lastSeen)}`}
              onPress={() => setOpen(open === `phone:${d.id}` ? null : `phone:${d.id}`)}
            />
            {open === `phone:${d.id}` ? (
              <View style={[styles.panel, styles.actions]}>
                <Pressable onPress={() => { void desktop.setLink({ device: d.id, blocked: !d.blocked }).then(refresh); }}><Text style={styles.action}>{d.blocked ? 'UNBLOCK' : 'BLOCK'}</Text></Pressable>
                <Pressable onPress={() => { void desktop.setLink({ device: d.id, forget: true }).then(refresh); }}><Text style={[styles.action, { color: C.danger }]}>FORGET</Text></Pressable>
              </View>
            ) : null}
          </View>
        ))}
        {status?.link && !status.link.devices.length ? <Text style={styles.inline}>No phone has connected yet. On your phone, open Settings → Where Lain thinks and choose Automatic or My computer.</Text> : null}
      </SettingGroup>

      <Eyebrow>PLUGINS</Eyebrow>
      <Text style={styles.hint}>MCP servers give Lain new tools: your smart home, files, and more. Tools that act ask you first unless you allow them.</Text>
      <SettingGroup>
        {plugins.map((p) => (
          <View key={p.id}>
            <SettingLink
              label={p.name}
              value={!p.enabled ? 'OFF' : p.connected ? `${p.tools?.length ?? 0} TOOLS` : p.error ? 'ERROR' : 'CONNECTING…'}
              onPress={() => setOpen(open === p.id ? null : p.id)}
            />
            {open === p.id ? (
              <View style={styles.panel}>
                {p.error ? <Text style={[styles.small, { color: C.danger }]}>{p.error.slice(0, 240)}</Text> : null}
                <Text style={styles.small}>{p.url ?? [p.command, ...(p.args ?? [])].join(' ')}</Text>
                {(p.tools ?? []).map((t) => (
                  <Pressable key={t.name} style={styles.tool} onPress={() => void save({ id: p.id, permissions: { [t.tool]: NEXT[t.permission] } })}>
                    <View style={{ flex: 1 }}>
                      <Text style={rows.label}>{t.tool}</Text>
                      {t.description ? <Text style={rows.detail} numberOfLines={2}>{t.description}</Text> : null}
                    </View>
                    <Text style={[styles.badge, t.permission === 'off' && { color: C.muted }, t.permission === 'allow' && { color: C.green }]}>{PERMISSION_LABEL[t.permission]}</Text>
                  </Pressable>
                ))}
                <View style={styles.actions}>
                  <Pressable onPress={() => void save({ id: p.id, enabled: !p.enabled })}><Text style={styles.action}>{p.enabled ? 'TURN OFF' : 'TURN ON'}</Text></Pressable>
                  <Pressable onPress={() => { void desktop.removePlugin(p.id).then(async () => { await refresh(); await syncPluginTools(); }); }}><Text style={[styles.action, { color: C.danger }]}>REMOVE</Text></Pressable>
                </View>
              </View>
            ) : null}
          </View>
        ))}
        {adding === null ? (
          <SettingLink label="Add a plugin" value={plugins.length ? '' : 'NONE YET'} onPress={() => { setAdding(0); setValue(''); setToken(''); }} />
        ) : (
          <View style={styles.panel}>
            <View style={styles.presets}>
              {PRESETS.map((preset, i) => (
                <Pressable key={preset.name} onPress={() => setAdding(i)} style={[styles.preset, adding === i && styles.presetOn]}>
                  <Text style={[styles.presetText, adding === i && { color: C.inverseInk }]}>{preset.name.toUpperCase()}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={styles.small}>{PRESETS[adding].hint}</Text>
            <TextInput style={styles.input} value={value} onChangeText={setValue} placeholder={adding === 0 ? 'http://homeassistant.local:8123' : adding === 1 ? '~/Documents/Lain' : 'npx -y @scope/server  or  https://…'} placeholderTextColor={C.muted} autoCapitalize="none" autoCorrect={false} />
            {adding !== 1 ? <TextInput style={styles.input} value={token} onChangeText={setToken} placeholder="token (optional)" placeholderTextColor={C.muted} secureTextEntry autoCapitalize="none" /> : null}
            <View style={styles.actions}>
              <Pressable onPress={() => setAdding(null)}><Text style={styles.action}>CANCEL</Text></Pressable>
              <Pressable onPress={() => { if (!value.trim()) return; void save({ enabled: true, ...PRESETS[adding].make(value.trim(), token.trim()) }).then(() => setAdding(null)); }}>
                <Text style={[styles.action, { color: C.cyan }]}>ADD</Text>
              </Pressable>
            </View>
          </View>
        )}
      </SettingGroup>
    </>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  hint: { color: C.muted, fontSize: 10, lineHeight: 15, marginTop: 6 },
  inline: { color: C.muted, fontSize: 9, lineHeight: 14, paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1, borderColor: C.line },
  mono: { fontFamily: MONO, color: C.cyan },
  panel: { paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1, borderColor: C.line, backgroundColor: C.panelDeep, gap: 8 },
  small: { color: C.muted, fontSize: 9, lineHeight: 13, fontFamily: MONO },
  tool: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 },
  badge: { color: C.cyan, fontSize: 8, fontWeight: '800', letterSpacing: 1 },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 18, marginTop: 4 },
  action: { color: C.muted, fontSize: 9, fontWeight: '800', letterSpacing: 1.2 },
  presets: { flexDirection: 'row', gap: 8 },
  preset: { borderWidth: 1, borderColor: C.lineStrong, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 5 },
  presetOn: { backgroundColor: C.cyan, borderColor: C.cyan },
  presetText: { color: C.ink, fontSize: 8, fontWeight: '800', letterSpacing: 1 },
  input: { borderWidth: 1, borderColor: C.lineStrong, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, color: C.ink, fontSize: 11, fontFamily: MONO },
}));
