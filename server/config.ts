// lain-server settings (docs/PLAN-desktop.md §4). The desktop app starts this process and passes
// LAIN_TOKEN (a per-launch secret) and LAIN_DATA (the app's data folder). The network settings the
// app is built with (relays, moderation) come from LAIN_ENV_FILE / the repo's .env during
// development, and are baked into the build for releases (scripts/desktop-build.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_LINK_RELAY } from '../src/lib/link';

/** The local API (this computer only). */
export const API_PORT = 52460;
/** Your own Gun relay, reachable from your phones on the home network. */
export const RELAY_PORT = 52461;
/** llama-server, this computer only, reached through the API. */
export const MODEL_PORT = 52462;

export const TOKEN = process.env.LAIN_TOKEN || 'dev';
export const DATA_DIR = process.env.LAIN_DATA || path.join(os.homedir(), 'Library', 'Application Support', 'com.lainio.desktop');
export const MODELS_DIR = path.join(DATA_DIR, 'models');

function readEnvFile(file: string): Record<string, string> {
  try {
    return Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n')
      .map((l) => /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l))
      .filter((m): m is RegExpExecArray => Boolean(m))
      .map((m) => [m[1], m[2].replace(/^["']|["']$/g, '')]));
  } catch { return {}; }
}

/** Baked in by the release build; empty in development. */
declare const __LAIN_BUILD_ENV__: Record<string, string> | undefined;
const baked = typeof __LAIN_BUILD_ENV__ !== 'undefined' ? __LAIN_BUILD_ENV__ : {};
const fileEnv = readEnvFile(process.env.LAIN_ENV_FILE || path.join(__dirname, '..', '.env'));
const env = (name: string) => process.env[name] || baked[name] || fileEnv[name] || '';

export const NETWORK = {
  peers: env('EXPO_PUBLIC_GUN_PEERS').split(',').map((p: string) => p.trim()).filter(Boolean),
  moderationPub: env('EXPO_PUBLIC_LAIN_MODERATION_PUB'),
  moderationUrl: env('EXPO_PUBLIC_LAIN_MODERATION_URL'),
  archivistPub: env('EXPO_PUBLIC_LAIN_ARCHIVIST_PUB'),
  /** Phones reach this computer from anywhere through this relay (server/link.ts). '' turns it off. */
  linkRelay: process.env.LAIN_LINK_RELAY ?? (baked.EXPO_PUBLIC_LAIN_LINK_RELAY || fileEnv.EXPO_PUBLIC_LAIN_LINK_RELAY || DEFAULT_LINK_RELAY),
};

/** Also written to <data>/lain-server.log (kept under 2 MB), since the app's output isn't visible. */
const LOG_FILE = path.join(DATA_DIR, 'lain-server.log');
export function log(...args: unknown[]) {
  const line = `${new Date().toISOString()} ${args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ')}`;
  console.log(line);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2_000_000) fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    fs.appendFileSync(LOG_FILE, `${line}\n`);
  } catch { /* logging must never break the server */ }
}
