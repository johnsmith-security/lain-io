// The desktop app's bridges (docs/PLAN-desktop.md): the Tauri core (keychain, voice, window) and
// lain-server (own relay, model, web search, plugins) running next to it on this computer.
// Only imported by *.web.ts files, so the phone build never sees it.

/** lain-server listens here, on this computer only. Its Gun relay is at /gun. */
export const SERVER_PORT = 52460;
export const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}`;

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
const tauri = (globalThis as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__;

/** True inside the desktop app (false in a plain browser during development). */
export const inDesktop = Boolean(tauri);

/** Calls a command of the Tauri core (src-tauri/src/lib.rs). */
export function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!tauri) return Promise.reject(new Error(`desktop only: ${cmd}`));
  return tauri.invoke<T>(cmd, args);
}

/** The per-launch secret lain-server expects on every request (from the Tauri core). */
let token: Promise<string> | null = null;
export function serverToken(): Promise<string> {
  if (!token) token = inDesktop ? invoke<string>('server_token') : Promise.resolve('dev');
  return token;
}

/** JSON request to lain-server. */
export async function server<T>(path: string, body?: unknown, init?: RequestInit): Promise<T> {
  const res = await fetch(`${SERVER_URL}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${await serverToken()}` },
    body: body === undefined ? undefined : JSON.stringify(body),
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `lain-server answered ${res.status}`);
  return data as T;
}
