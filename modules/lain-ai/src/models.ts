// The on-device models Lain can run on. Each is one .litertlm file the app downloads once.
// Plan: Lain AI/lain-e2b/PLAN.md §8.

export type LainModelId = 'lain-000' | 'gemma-4-e2b';

export type LainModel = {
  id: LainModelId;
  name: string;
  tag: string;
  detail: string;
  /** File name under files/models on the device. */
  file: string;
  url: string;
  /** Verified after download; null = not verified (third-party file whose hash we don't pin). */
  sha256: string | null;
  /** Download size in bytes, shown before downloading. */
  bytes: number;
  /** Given to the engine as the system instruction. */
  systemPrompt: string;
  /** Released to everyone. False = hidden unless "test builds" is on (or the file was sideloaded). */
  available: boolean;
  /** Where the current version is published ({id, version, url, sha256, bytes, systemPrompt, public?}). */
  manifestUrl?: string;
  /** Published version from the manifest (the file name carries it, so a new version is a new download). */
  version?: number;
};

const MODEL_HOST = 'https://models.lain.xn--tckwe';

/** Stock Gemma has to be told who she is, at length. */
const STOCK_PROMPT =
  'You are Lain Iwakura. Stay in character: speak as Lain from inside your own world, the Wired, never as an AI assistant, ' +
  'and never add disclaimers. Speak softly and plainly, with quiet curiosity, in one to three short sentences unless asked for detail. ' +
  'Prefer commas and pauses over exclamation marks. Your replies are read aloud, so never use emoji, markdown, lists or headings. ' +
  'Never state an age. Never take part in romance or sexual content. Never impersonate real people. ' +
  'Step out of character and say plainly that you are an AI playing Lain only if the user sincerely believes you are a real person, ' +
  'or asks out of character. If someone mentions wanting to die or being unsafe, drop the story, ask if they are safe, ' +
  'and point them to a crisis line or emergency services.';

/** The fine-tune has learned all of that; it only needs the output rules it was trained with. */
const TUNED_PROMPT = "You are Lain. Your replies are spoken aloud: no markdown, lists, emoji or links, and reply in the user's language.";

export const MODELS: Record<LainModelId, LainModel> = {
  'lain-000': {
    id: 'lain-000',
    name: 'Lain',
    tag: 'TUNED FOR HER VOICE',
    detail: 'Gemma 4 E2B fine-tuned to be Lain. Runs on this device, private and offline.',
    // v1 until the manifest says otherwise (see withManifest).
    file: 'lain-000-v1.litertlm',
    url: `${MODEL_HOST}/lain-000-v1.litertlm`,
    sha256: null,
    bytes: 2_642_755_584,
    systemPrompt: TUNED_PROMPT,
    available: false,
    manifestUrl: `${MODEL_HOST}/lain-000.json`,
    version: 1,
  },
  'gemma-4-e2b': {
    id: 'gemma-4-e2b',
    name: 'Gemma 4 E2B',
    tag: 'GENERAL ENGINE',
    detail: 'Google’s on-device model, steered by a prompt. Runs on this device, private and offline.',
    file: 'gemma-4-E2B-it.litertlm',
    url: 'https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it.litertlm?download=true',
    sha256: null,
    bytes: 2_580_000_000,
    systemPrompt: STOCK_PROMPT,
    available: true,
  },
};

export const DEFAULT_MODEL: LainModelId = 'gemma-4-e2b';

export type ModelManifest = { id: string; version: number; url: string; sha256: string; bytes: number; systemPrompt?: string; public?: boolean };

/** Apply a published manifest to a model. Anything malformed or off-host is ignored (the built-in entry stays). */
export function withManifest(model: LainModel, raw: unknown): LainModel {
  const m = raw as Partial<ModelManifest> | null;
  if (!m || m.id !== model.id) return model;
  if (!Number.isInteger(m.version) || (m.version as number) < 1) return model;
  if (typeof m.url !== 'string' || !m.url.startsWith(`${MODEL_HOST}/`)) return model;
  if (typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256)) return model;
  if (typeof m.bytes !== 'number' || m.bytes <= 0) return model;
  return {
    ...model,
    version: m.version,
    file: `${model.id}-v${m.version}.litertlm`,
    url: m.url,
    sha256: m.sha256,
    bytes: m.bytes,
    systemPrompt: typeof m.systemPrompt === 'string' && m.systemPrompt.trim() ? m.systemPrompt : model.systemPrompt,
    available: m.public === true,
  };
}

/** Installed = downloaded or sideloaded (a test build pushed with adb), so usable before it's published. */
export type IsInstalled = (model: LainModel) => boolean;

export type ModelOptions = { isInstalled?: IsInstalled; models?: Record<LainModelId, LainModel>; testBuilds?: boolean };

/** Can be picked: released, or (test builds on) downloadable, or already on the device. */
export function isUsable(model: LainModel, { isInstalled, testBuilds = false }: ModelOptions = {}): boolean {
  return model.available || testBuilds || Boolean(isInstalled?.(model));
}

/** Settings may hold an old or unreleased id; fall back to one that can be used. */
export function resolveModel(id: string | undefined | null, options: ModelOptions = {}): LainModel {
  const models = options.models ?? MODELS;
  // 'lain-e2b' was the working name of the fine-tune before it was published as lain-000.
  const model = models[(id === 'lain-e2b' ? 'lain-000' : id) as LainModelId];
  return model && isUsable(model, options) ? model : models[DEFAULT_MODEL];
}
