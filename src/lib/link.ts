// The phone ↔ desktop link (docs/PLAN-desktop.md §6): the encrypted frames both sides exchange.
// Plain WebCrypto, so the same code runs on the phone (react-native-quick-crypto), in the desktop's
// webview and in lain-server (Node/Bun).
//
// Trust: the link key comes from the account's own keys (src/db/linkKey.ts), which only your
// devices hold. Each connection gets its own session key from the link key and a random nonce
// from each side; every frame is AES-GCM with a fresh IV, says which side sent it and carries a
// counter, so frames can't be replayed, reordered or reflected back.
import { fromByteArray, toByteArray } from 'base64-js';

/** lain-server's link, on the home network (ws://<computer>:LINK_PORT/link). */
export const LINK_PORT = 52464;
export const LINK_VERSION = 1;

/**
 * The relay that connects a phone to its desktop from any network (lain-relay's LinkRoom). Built
 * in, so nobody sets anything up; EXPO_PUBLIC_LAIN_LINK_RELAY overrides it (development, a
 * self-hosted relay). Empty turns it off.
 */
export const DEFAULT_LINK_RELAY = 'wss://relay.lain.xn--tckwe/link';

/** The account's room on that relay: a hash of the link key, so only its devices can name it. */
export async function linkRoom(linkKey: string): Promise<string> {
  return b64(await sha256(utf8(`lain-link-room|${linkKey}`))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** What the desktop writes (encrypted) to ~pub/private/desktop so your phones can find it. */
export type DesktopRecord = { id: string; name: string; addresses: string[]; port: number; at: number };

const subtle = () => {
  const s = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (!s) throw new Error('WebCrypto is missing');
  return s;
};
const utf8 = (s: string) => new TextEncoder().encode(s);
/** WebCrypto's input type (TypeScript is stricter than every runtime here). */
const buf = (b: Uint8Array) => b as unknown as BufferSource;

export const b64 = (bytes: Uint8Array) => fromByteArray(bytes);
export const unb64 = (s: string) => toByteArray(s);

export function randomB64(n = 16): string {
  const bytes = new Uint8Array(n);
  globalThis.crypto.getRandomValues(bytes);
  return b64(bytes);
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().digest('SHA-256', buf(bytes)));
}

/** The link key from the account's ECDH secret with itself (computed by linkKey.ts). */
export async function linkKeyFromSecret(secret: string): Promise<string> {
  return b64(await sha256(utf8(`lain-link-v1|${secret}`)));
}

type Side = 'phone' | 'desktop';

/** A connection's cipher: `seal` what this side sends, `open` what the other side sent. */
export async function sessionCipher(linkKey: string, phoneNonce: string, desktopNonce: string, me: Side) {
  const raw = await sha256(utf8(`lain-link-session|${linkKey}|${phoneNonce}|${desktopNonce}`));
  const key = await subtle().importKey('raw', buf(raw), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const them: Side = me === 'phone' ? 'desktop' : 'phone';
  let sent = 0;
  let received = 0;
  return {
    async seal(message: unknown): Promise<string> {
      const iv = new Uint8Array(12);
      globalThis.crypto.getRandomValues(iv);
      const plain = utf8(JSON.stringify({ s: me, n: ++sent, m: message }));
      const sealed = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: buf(iv) }, key, buf(plain)));
      const out = new Uint8Array(iv.length + sealed.length);
      out.set(iv);
      out.set(sealed, iv.length);
      return b64(out);
    },
    /** Throws on a frame that wasn't sealed with this session's key, or arrives out of order. */
    async open<T = any>(frame: string): Promise<T> {
      const bytes = unb64(frame);
      const plain = await subtle().decrypt({ name: 'AES-GCM', iv: buf(bytes.slice(0, 12)) }, key, buf(bytes.slice(12)));
      const { s, n, m } = JSON.parse(new TextDecoder().decode(plain)) as { s: Side; n: number; m: T };
      if (s !== them || n !== received + 1) throw new Error('link frame out of order');
      received = n;
      return m;
    },
  };
}

/** Requests the phone makes (inside the sealed frames). */
export type LinkRequest =
  | { id: number; method: 'status' }
  | { id: number; method: 'reset'; params: { system: string } }
  | { id: number; method: 'generate'; params: { prompt: string } };

/** Replies: `delta` pieces while a reply is written, then `result` or `error`. */
export type LinkReply = { id: number; delta?: string; result?: unknown; error?: string };

/** The desktop's model, as the phone shows it. */
export type LinkModel = { name: string; state: string; backend?: string };
