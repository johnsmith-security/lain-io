// Plugins: MCP servers (Model Context Protocol), docs/PLAN-desktop.md §5. Each plugin is either a
// local program (stdio) or a remote server (HTTP), and its tools become Lain tools named
// `<plugin>_<tool>`. Every tool has a permission: "ask" (Lain asks you first), "allow", or "off".
// New plugins start with every tool on "ask". Config: <data>/plugins.json (mode 600).
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { DATA_DIR, log } from './config';

export type Permission = 'ask' | 'allow' | 'off';
export type PluginConfig = {
  id: string;
  name: string;
  enabled: boolean;
  /** Local program (stdio). */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Remote server (streamable HTTP, or SSE for older servers). */
  url?: string;
  headers?: Record<string, string>;
  permissions?: Record<string, Permission>;
};
export type PluginTool = { name: string; plugin: string; tool: string; description: string; inputSchema: unknown; permission: Permission };

const FILE = path.join(DATA_DIR, 'plugins.json');
const running = new Map<string, { client: Client; tools: PluginTool[]; error?: string }>();
const errors = new Map<string, string>();

export function readPlugins(): PluginConfig[] {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; }
}
function writePlugins(list: PluginConfig[]) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24);

async function connect(p: PluginConfig): Promise<void> {
  const client = new Client({ name: 'lain-io-desktop', version: '1.0.0' });
  if (p.url) {
    const url = new URL(p.url);
    try {
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: p.headers ?? {} } }));
    } catch {
      await client.connect(new SSEClientTransport(url, { requestInit: { headers: p.headers ?? {} } }));
    }
  } else if (p.command) {
    await client.connect(new StdioClientTransport({ command: p.command, args: p.args ?? [], env: { ...process.env as Record<string, string>, ...(p.env ?? {}) }, stderr: 'ignore' }));
  } else throw new Error('a plugin needs a command or a url');
  const listed = await client.listTools();
  const tools: PluginTool[] = listed.tools.map((t) => ({
    name: `${slug(p.id)}_${slug(t.name)}`.slice(0, 40),
    plugin: p.id,
    tool: t.name,
    description: (t.description ?? '').replace(/\s+/g, ' ').slice(0, 300),
    inputSchema: t.inputSchema,
    permission: p.permissions?.[t.name] ?? 'ask',
  }));
  running.set(p.id, { client, tools });
  log(`plugin ${p.name}: ${tools.length} tools`);
}

async function disconnect(id: string) {
  const r = running.get(id);
  running.delete(id);
  await r?.client.close().catch(() => undefined);
}

/** Connects every enabled plugin (at start, and after changes). */
export async function startPlugins() {
  for (const p of readPlugins()) {
    if (!p.enabled || running.has(p.id)) continue;
    try { await connect(p); errors.delete(p.id); } catch (e) { errors.set(p.id, (e as Error).message); log(`plugin ${p.name} failed:`, (e as Error).message); }
  }
}

export function listPlugins() {
  return readPlugins().map((p) => ({
    ...p,
    headers: p.headers ? Object.fromEntries(Object.keys(p.headers).map((k) => [k, '•••'])) : undefined,
    env: p.env ? Object.fromEntries(Object.keys(p.env).map((k) => [k, '•••'])) : undefined,
    connected: running.has(p.id),
    error: errors.get(p.id),
    tools: running.get(p.id)?.tools ?? [],
  }));
}

/** Adds or updates a plugin, then (re)connects it. Masked secrets ("•••") keep their old value. */
export async function savePlugin(input: PluginConfig) {
  const id = slug(input.id || input.name);
  if (!id) throw new Error('a plugin needs a name');
  const list = readPlugins();
  const old = list.find((p) => p.id === id);
  const keep = (next?: Record<string, string>, prev?: Record<string, string>) =>
    next ? Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v === '•••' ? prev?.[k] ?? '' : v])) : prev;
  const merged: PluginConfig = { ...old, ...input, id, headers: keep(input.headers, old?.headers), env: keep(input.env, old?.env), permissions: { ...old?.permissions, ...input.permissions } };
  writePlugins([...list.filter((p) => p.id !== id), merged]);
  await disconnect(id);
  if (merged.enabled) { try { await connect(merged); errors.delete(id); } catch (e) { errors.set(id, (e as Error).message); } }
  return listPlugins().find((p) => p.id === id);
}

export async function removePlugin(id: string) {
  await disconnect(id);
  errors.delete(id);
  writePlugins(readPlugins().filter((p) => p.id !== id));
}

/** Every tool Lain may use (not "off"). */
export function pluginTools(): PluginTool[] {
  return [...running.values()].flatMap((r) => r.tools).filter((t) => t.permission !== 'off');
}

/** Runs a plugin tool. "ask" tools must come with the user's approval. */
export async function callTool(name: string, args: Record<string, unknown>, approved: boolean): Promise<unknown> {
  const tool = pluginTools().find((t) => t.name === name);
  if (!tool) throw new Error(`no plugin tool called ${name}`);
  if (tool.permission === 'ask' && !approved) throw new Error('this plugin tool needs the user\'s approval');
  const r = running.get(tool.plugin);
  if (!r) throw new Error('the plugin is not connected');
  const out = await r.client.callTool({ name: tool.tool, arguments: args });
  const content = (out.content as Array<{ type: string; text?: string }> | undefined) ?? [];
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').slice(0, 4000);
  return out.isError ? { error: text || 'the plugin reported an error' } : { result: text || content };
}

export async function stopPlugins() {
  for (const id of [...running.keys()]) await disconnect(id);
}
