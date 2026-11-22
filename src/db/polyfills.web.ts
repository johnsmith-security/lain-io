// Desktop (web build): the webview already has WebCrypto, TextEncoder and TextDecoder, which Gun
// SEA and libsignal need. Only Buffer is added, for code shared with the phone.
import { Buffer } from 'buffer';

const g = globalThis as any;
if (typeof g.Buffer === 'undefined') g.Buffer = Buffer;
if (!g.crypto?.subtle) console.error('[lain] WebCrypto is missing: this page must be served from a secure origin.');

// Inside the desktop app, requests to other sites go through Tauri's native HTTP client: the
// webview's cross-origin rules would block the relay's services, the model list and the like.
// Requests to this computer (lain-server) stay in the webview.
import { fetch as nativeFetch } from '@tauri-apps/plugin-http';

if ((globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
  const webFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return /^https:\/\//.test(url) ? nativeFetch(input, init) : webFetch(input, init);
  }) as typeof fetch;
}

// The desktop window has no console you can see: send its errors to the Tauri core's output.
const tauriInternals = (globalThis as { __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
if (tauriInternals) {
  const send = (level: string, parts: unknown[]) => {
    const message = parts.map((p) => (p instanceof Error ? `${p.message}\n${p.stack ?? ''}` : typeof p === 'string' ? p : (() => { try { return JSON.stringify(p); } catch { return String(p); } })())).join(' ');
    void tauriInternals.invoke('app_log', { level, message }).catch(() => undefined);
  };
  for (const level of ['error', 'warn', 'info'] as const) {
    const original = console[level].bind(console);
    console[level] = (...parts: unknown[]) => { original(...parts); send(level, parts); };
  }
  window.addEventListener('error', (e) => send('error', [e.message, e.error ?? '']));
  window.addEventListener('unhandledrejection', (e) => send('error', ['unhandled rejection', e.reason]));
  send('info', ['desktop app started', location.href, `webcrypto=${Boolean(globalThis.crypto?.subtle)}`]);
  // lain-server takes a few seconds to start with the app: note when it answers.
  const started = Date.now();
  const probe = () => fetch('http://127.0.0.1:52460/lain/health')
    .then((r) => send('info', [`lain-server reachable after ${Date.now() - started} ms: ${r.status}`]))
    .catch((e) => (Date.now() - started < 30_000 ? setTimeout(probe, 1000) : send('error', ['lain-server unreachable from the webview', e])));
  probe();
}
