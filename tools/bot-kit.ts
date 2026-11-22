// What the bot accounts that live on the developer's computer share (tools/wired-bot.ts "bob",
// tools/breaking-bot.ts "Breaking"): the app's .env, a Platform that keeps keys and sessions in a
// local JSON file (gitignored), and the relay connection.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { LainDb } from '../src/db';
import type { LocalKV, Platform, SecureKV } from '../src/db/platform';

export const log = (...args: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...args);

export function loadEnv(): Record<string, string> {
  const file = path.join(__dirname, '..', '.env');
  const out: Record<string, string> = {};
  for (const line of fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : []) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return { ...out, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('EXPO_PUBLIC_')) as Array<[string, string]>) };
}

/** Keys, Signal sessions and the bot's own memory, in `stateFile` (JSON). */
export function filePlatform(stateFile: string): Platform {
  const state: { kv: Record<string, Record<string, string>>; secure: Record<string, string> } =
    fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { kv: {}, secure: {} };
  let timer: NodeJS.Timeout | null = null;
  const save = () => { if (!timer) timer = setTimeout(() => { timer = null; fs.writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 }); }, 200); };
  const bucket = (ns: string) => (state.kv[ns] ??= {});
  const kv: LocalKV = {
    get: (ns, k) => bucket(ns)[k] ?? null,
    set: (ns, k, v) => { bucket(ns)[k] = v; save(); },
    del: (ns, k) => { delete bucket(ns)[k]; save(); },
    list: (ns, prefix = '') => Object.keys(bucket(ns)).filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key, value: bucket(ns)[key] })),
    clear: (ns) => { delete state.kv[ns]; save(); },
    clearPrefix: (p) => { for (const ns of Object.keys(state.kv)) if (ns.startsWith(p)) delete state.kv[ns]; save(); },
  };
  const secure: SecureKV = {
    get: async (k) => state.secure[k] ?? null,
    set: async (k, v) => { state.secure[k] = v; save(); },
    del: async (k) => { delete state.secure[k]; save(); },
  };
  return { kv, secure, persistGun: false, fetch: globalThis.fetch.bind(globalThis) };
}

/** A LainDb on the relay named in .env (EXPO_PUBLIC_GUN_PEERS), with state in `stateFile`. */
export async function connect(stateFile: string): Promise<{ db: LainDb; peers: string[] }> {
  const env = loadEnv();
  const peers = (env.EXPO_PUBLIC_GUN_PEERS ?? 'http://localhost:8765/gun').split(',').map((s) => s.trim()).filter(Boolean);
  const db = await LainDb.create({
    platform: filePlatform(stateFile),
    config: {
      peers,
      serviceUrl: env.EXPO_PUBLIC_LAIN_SERVICE_URL ?? 'http://localhost:8765',
      registrarPub: env.EXPO_PUBLIC_LAIN_REGISTRAR_PUB ?? '',
      moderationPub: env.EXPO_PUBLIC_LAIN_MODERATION_PUB ?? '',
      moderationEpub: env.EXPO_PUBLIC_LAIN_MODERATION_EPUB ?? '',
      releasePub: env.EXPO_PUBLIC_LAIN_RELEASE_PUB ?? '',
    },
  });
  return { db, peers };
}

/** Old device records from earlier runs would make senders encrypt to dead devices. */
export async function revokeStaleDevices(db: LainDb) {
  for (const d of await db.messages.myDevices()) {
    if (!d.current && !d.revoked) { await db.messages.revokeDevice(d.deviceId); log(`revoked stale device ${d.deviceId}`); }
  }
}

type Rgb = [number, number, number];

/** A gradient PNG with a faint grid, made without image libraries (top-left → bottom-right colours). */
export function gradientPng(seed: number, size: { width?: number; height?: number; from?: Rgb; to?: Rgb } = {}): Uint8Array {
  const width = size.width ?? 320; const height = size.height ?? 200;
  const from = size.from ?? [40, 10, 255]; const to = size.to ?? [255, 70, 120];
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const o = y * (width * 3 + 1) + 1 + x * 3;
      const grid = (x + seed) % 32 === 0 || y % 25 === 0 ? 60 : 0;
      const t = (x / width + y / height) / 2;
      for (let c = 0; c < 3; c++) raw[o + c] = Math.min(255, Math.round(from[c] + (to[c] - from[c]) * t) + grid);
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}
