// The model list with each published model's current version applied. Its manifest
// (models.lain.コム/<id>.json: url, sha256, size, system prompt, public) is fetched once
// per launch and cached on the device, so a new version (lain-000-v2, ...) reaches the
// app without a release, and the right file is still found offline.
import { useEffect, useSyncExternalStore } from 'react';
import { MODELS, withManifest, type LainModel, type LainModelId } from '../../../modules/lain-ai/src';
import { getDb } from '../../db/native';

type Models = Record<LainModelId, LainModel>;

const NS = 'lain-models';
const PUBLISHED = (Object.keys(MODELS) as LainModelId[]).filter((id) => MODELS[id].manifestUrl);

let models: Models = MODELS;
let cacheRead = false;
let fetched = false;
const listeners = new Set<() => void>();

function kv() {
  try { return getDb().ctx.platform.kv; } catch { return null; }
}

function apply(id: LainModelId, raw: unknown): boolean {
  const next = withManifest(MODELS[id], raw);
  if (next === MODELS[id]) return false;
  models = { ...models, [id]: next };
  return true;
}

/** Last manifest seen, so the app knows the current file before (or without) the network. */
function readCache() {
  const store = kv();
  if (cacheRead || !store) return;
  cacheRead = true;
  for (const id of PUBLISHED) {
    try { const raw = store.get(NS, id); if (raw) apply(id, JSON.parse(raw)); } catch { /* bad cache: ignore */ }
  }
}

export async function refreshModels(): Promise<void> {
  readCache();
  let changed = false;
  await Promise.all(PUBLISHED.map(async (id) => {
    try {
      const response = await fetch(MODELS[id].manifestUrl as string, { cache: 'no-store' });
      if (!response.ok) return;          // not published yet (404) or offline: keep what we have
      const manifest = await response.json();
      if (withManifest(MODELS[id], manifest) === MODELS[id]) return;
      kv()?.set(NS, id, JSON.stringify(manifest));
      changed = apply(id, manifest) || changed;
    } catch (failure) {
      console.warn(`[Lain AI] could not read the ${id} manifest`, failure);
    }
  }));
  if (changed) listeners.forEach((cb) => cb());
}

const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
const snapshot = () => models;

/** Every model Lain can run on, with published versions applied. */
export function useModels(): Models {
  readCache();
  useEffect(() => {
    if (fetched) return;
    fetched = true;
    void refreshModels();
  }, []);
  return useSyncExternalStore(subscribe, snapshot);
}
