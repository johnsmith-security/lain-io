// Desktop implementation of the platform adapters (docs/PLAN-desktop.md §3).
//  - LocalKV: the webview's localStorage, which Tauri keeps per app on disk.
//  - SecureKV: the macOS Keychain (Windows Credential Manager, Linux Secret Service) through the
//    Tauri core; in a plain browser during development, localStorage.
//  - Gun keeps no store of its own here: lain-server on this computer is its local peer and keeps
//    the graph on disk (and relays it for your other devices).
import { SERVER_URL, inDesktop, invoke } from '../desktop/bridge';
import type { LainDbConfig } from './config';
import type { LocalKV, Platform, SecureKV } from './platform';

const SEP = '\u0001';
const store = globalThis.localStorage;

function storageKV(): LocalKV {
  const full = (ns: string, key: string) => `kv${SEP}${ns}${SEP}${key}`;
  const keysOf = (ns: string) => {
    const head = `kv${SEP}${ns}${SEP}`;
    const out: string[] = [];
    for (let i = 0; i < store.length; i++) { const k = store.key(i); if (k?.startsWith(head)) out.push(k); }
    return { head, keys: out };
  };
  return {
    get: (ns, key) => store.getItem(full(ns, key)),
    set: (ns, key, value) => { store.setItem(full(ns, key), value); },
    del: (ns, key) => { store.removeItem(full(ns, key)); },
    list: (ns, prefix = '') => {
      const { head, keys } = keysOf(ns);
      return keys.map((k) => k.slice(head.length)).filter((k) => k.startsWith(prefix)).sort()
        .map((key) => ({ key, value: store.getItem(full(ns, key)) ?? '' }));
    },
    clear: (ns) => { for (const k of keysOf(ns).keys) store.removeItem(k); },
    clearPrefix: (nsPrefix) => {
      const head = `kv${SEP}${nsPrefix}`;
      const doomed: string[] = [];
      for (let i = 0; i < store.length; i++) { const k = store.key(i); if (k?.startsWith(head)) doomed.push(k); }
      for (const k of doomed) store.removeItem(k);
    },
  };
}

const keychain: SecureKV = inDesktop
  ? {
    get: (key) => invoke<string | null>('secure_get', { key }),
    set: (key, value) => invoke<void>('secure_set', { key, value }),
    del: (key) => invoke<void>('secure_del', { key }),
  }
  : {
    get: async (key) => store.getItem(`secure${SEP}${key}`),
    set: async (key, value) => { store.setItem(`secure${SEP}${key}`, value); },
    del: async (key) => { store.removeItem(`secure${SEP}${key}`); },
  };

export const expoSecure = keychain;

export async function createExpoPlatform(): Promise<Platform> {
  return { kv: storageKV(), secure: keychain, persistGun: false, fetch: globalThis.fetch.bind(globalThis) };
}

/** lain-server's relay on this computer comes first, so this desktop is your own relay. */
export function platformConfig(base: LainDbConfig): Partial<LainDbConfig> {
  const local = `${SERVER_URL.replace(/^http/, 'ws')}/gun`;
  return { peers: [local, ...base.peers.filter((p) => p !== local)] };
}
