// Lain's brain, outside React: one user message through the model, her tools, memory and
// approvals. Shared by the Lain tab (LainProvider) and Lain outside the app (headless.ts: the
// assistant panel, docs/PLAN-3d-widget.md §2), so both talk to the same conversation, the same
// pending approval, and take turns (one generation at a time).
import { LainAi } from '../../../modules/lain-ai/src';
import type { LainDb, Settings } from '../../db/native';
import { resolvePending, runTurn, type Pending, type Turn } from './assistant/agent';
import { buildBrief, composeSystemPrompt, memoryFacts, wantsBrief } from './assistant/context';
import { readApproval } from './assistant/protocol';
import { quickAnswer, quickCall } from './assistant/quick';
import { pickTools } from './assistant/router';
import { TOOLS, toolAvailable, toolsLine, type ToolEnv } from './assistant/tools';
import { nowLine } from './assistant/when';
import { buildDigest, markCaughtUp, wantsCatchUp } from './digest';
import { desktopLink, LinkLostError, type LainEngine } from './desktopLink';

/** Lain has one continuous conversation per account. */
export const CHAT_ID = 'main';

type Listener = () => void;

class Brain {
  /** An action Lain asked to do (post, message), waiting for a yes or no. */
  pending: Pending | null = null;
  /**
   * Which system prompt the loaded conversation started with. 'unknown' (a fresh JS runtime, or a
   * model loaded earlier) makes the first message start a fresh conversation with the current one.
   */
  promptKey = 'unknown';
  /** Where the last turn ran: the phone's model, or your computer's (desktopLink.ts). */
  engine: 'phone' | 'desktop' = 'phone';
  /** Like promptKey, for the computer's conversation (with the link session it was started in). */
  remoteKey = '';
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<Listener>();

  setPending(next: Pending | null) {
    this.pending = next;
    this.listeners.forEach((l) => l());
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Runs `work` after everything queued before it: the model handles one conversation turn at a time. */
  serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

export const brain = new Brain();

/** Bump when TOOLS_PROMPT or the persona's framing changes. */
const PROMPT_VERSION = 2;

/** The system prompt for a fresh conversation, and a key that changes when its memory part does. */
export function systemPromptFor(db: LainDb | null, settings: Settings | null, base: string, recent: Array<{ role: 'you' | 'lain'; text: string }>) {
  const facts = db ? memoryFacts(db, settings?.lainMemory !== false) : [];
  const username = db?.session?.username;
  return {
    prompt: composeSystemPrompt(base, { facts, recent, username }),
    // PROMPT_VERSION: a new system prompt in an app update restarts the conversation once.
    key: JSON.stringify([PROMPT_VERSION, username ?? '', facts]),
  };
}

export type Context = {
  env: ToolEnv;
  /** Speak the reply as it's written (false: the caller speaks it, or nobody does). */
  speak?: boolean;
  /** Built only when the memory may have changed (see promptKey). */
  systemPrompt: () => { prompt: string; key: string };
  /** Photos shown with this message (local URIs). Only the phone's model sees them for now. */
  images?: string[];
};

/** A turn, plus whether its answer was already spoken while the model wrote it (streaming). */
export type Reply = Turn & { spoken: boolean };

/** Where a turn runs. `fallback`: Automatic, so a lost link finishes the turn on the phone. */
type Route = { engine: 'phone' | 'desktop'; fallback: boolean; systemPrompt: Context['systemPrompt'] };

/**
 * Your computer's model when Settings allow it and it's reachable (docs/PLAN-desktop.md §6),
 * otherwise the phone's. The desktop build is the computer: always its own model.
 */
async function chooseRoute(settings: Settings | null | undefined, systemPrompt: Context['systemPrompt']): Promise<Route> {
  const pref: LainEngine = settings?.lainEngine ?? 'auto';
  if ((LainAi as unknown as { desktop?: boolean } | null)?.desktop || pref === 'phone') return { engine: 'phone', fallback: false, systemPrompt };
  // Also started here for requests from outside the app (headless.ts), where no screen did it.
  desktopLink.configure(true);
  if (await desktopLink.whenReady(pref === 'desktop' ? 4000 : 1500)) return { engine: 'desktop', fallback: pref === 'auto', systemPrompt };
  if (pref === 'desktop') {
    const why = desktopLink.snapshot.error;
    throw new Error(`I can't reach your computer${why ? ` (${why})` : ''}. Open Lain IO on it, on the same Wi-Fi as this phone, or choose Automatic in Settings.`);
  }
  return { engine: 'phone', fallback: false, systemPrompt };
}

/** Starts the phone's conversation again: it missed what was said on the computer. */
async function resetPhone(systemPrompt: Context['systemPrompt']) {
  const next = systemPrompt();
  if (LainAi?.resetConversation) await LainAi.resetConversation(next.prompt);
  brain.promptKey = next.key;
}

/**
 * The model, streaming: a plain-talk reply is spoken sentence by sentence as it's written (tool
 * calls stay silent). `spokeLast` tells whether the latest reply was spoken that way.
 * On your computer, the reply streams over the link and is spoken by the caller once it's done.
 */
function streamingGenerate(speak: boolean, route: Route, images: string[] = []) {
  // silentNext: the next reply isn't spoken as it's written (it may claim an action that a tool
  // call should do instead; see firstReply). Replies after a RESULT stream normally.
  const state = { spokeLast: false, silentNext: false };
  const generate = async (prompt: string) => {
    if (route.engine === 'desktop') {
      try {
        state.spokeLast = false;
        state.silentNext = false;
        return await desktopLink.generate(prompt);
      } catch (e) {
        if (!(e instanceof LinkLostError) || !route.fallback) throw e;
        console.warn('[Lain] lost the computer, finishing on the phone:', e.message);
        route.engine = 'phone';
        brain.engine = 'phone';
        brain.remoteKey = '';
        await resetPhone(route.systemPrompt);
      }
    }
    if (LainAi?.generateStream) {
      const silent = state.silentNext;
      state.silentNext = false;
      // The photo goes with the first call only (the message); calls after a RESULT don't need it again.
      const shown = images.splice(0);
      const result = await LainAi.generateStream(prompt, speak && !silent, shown.length ? shown : null);
      state.spokeLast = result.spoken;
      return result.text;
    }
    state.spokeLast = false;
    return LainAi!.generate(prompt);
  };
  return { generate, state };
}
const QUIET = 'The Wired was quiet while you were away. No new signals… just the hum.';

/** One user message, start to finish. Throws when the model fails. */
export function converse(text: string, { env, systemPrompt, speak = true, images = [] }: Context): Promise<Reply> {
  return brain.serial(async () => {
    if (!LainAi) throw new Error('Lain needs the Android app.');
    // A message with a photo runs on the phone: the link to the computer carries text only so far.
    const route = images.length ? { engine: 'phone' as const, fallback: false, systemPrompt } : await chooseRoute(env.settings, systemPrompt);
    const { generate, state } = streamingGenerate(speak, route, [...images]);
    const done = (turn: Turn): Reply => ({ ...turn, spoken: state.spokeLast && !turn.pending });
    if (route.engine === 'desktop') {
      // A new link session (or new memory) starts the computer's conversation with the current prompt.
      const next = systemPrompt();
      const key = `${desktopLink.session}|${next.key}`;
      if (brain.remoteKey !== key) {
        await desktopLink.reset(next.prompt);
        brain.remoteKey = key;
      }
    } else if (brain.engine === 'desktop') {
      brain.promptKey = 'unknown';
    }
    brain.engine = route.engine;
    // Waiting on "Post this?": a yes or no answers it; anything else drops it.
    const waiting = brain.pending;
    let note = '';
    if (waiting) {
      const approved = readApproval(text);
      if (approved !== null) {
        brain.setPending(null);
        const turn = await resolvePending(generate, waiting, approved, env, TOOLS);
        brain.setPending(turn.pending ?? null);
        return done(turn);
      }
      brain.setPending(null);
      note = `(The user didn't answer your question, so ${waiting.call.tool} did not run.)\n`;
    } else if (route.engine === 'phone' && brain.promptKey) {
      // Memory changed since this conversation started: start a fresh one that includes it
      // (and the last few exchanges, so nothing feels forgotten).
      const next = systemPrompt();
      if (next.key !== brain.promptKey && LainAi.resetConversation) {
        await LainAi.resetConversation(next.prompt);
        brain.promptKey = next.key;
      }
    }

    // The fast path (assistant/quick.ts): a clear command ("timer 5 minutes", "torch on") runs its tool
    // now and gets a short line, with no model call. On an error she explains it through the model.
    const quick = images.length ? null : quickCall(text, toolAvailable);
    if (quick) {
      try {
        const value = await TOOLS.get(quick.tool)!.run(quick.args, env);
        const answer = quickAnswer(quick, value as Record<string, unknown>);
        if (answer) return { answer, ran: [quick.tool], spoken: false };
      } catch (error) {
        console.info('[Lain] fast path fell back to the model:', (error as Error).message);
      }
    }

    const asksBrief = wantsBrief(text) && Boolean(env.db.session);
    const asksCatchUp = !asksBrief && wantsCatchUp(text);
    if ((asksBrief || asksCatchUp) && env.locked) return { answer: 'Unlock your phone first, then ask me again.', ran: [], spoken: false };

    // Only the tools this message points to (router.ts): a 2B model picks well from a few.
    const offered = pickTools(text, undefined, toolAvailable);
    let modelPrompt = `${toolsLine(offered)}\n${note}${text}`;
    let caughtUpAt = 0;
    if (asksBrief) {
      caughtUpAt = Date.now();
      modelPrompt = `${nowLine()}\n${await buildBrief(env)}`;
    } else if (asksCatchUp) {
      // She reads the Wired first; the model gets the posts, the chat shows only the question.
      caughtUpAt = Date.now();
      const digest = await buildDigest();
      if (!digest.prompt) {
        markCaughtUp(env.db, caughtUpAt);
        return { answer: QUIET, ran: [], spoken: false };
      }
      modelPrompt = `${nowLine()}\n${digest.prompt}`;
    }
    // With tools on offer, the first reply isn't spoken until it's known not to be a claimed action.
    state.silentNext = offered.length > 0 && !asksBrief && !asksCatchUp;
    const turn = await runTurn(generate, modelPrompt, env, TOOLS, asksBrief || asksCatchUp ? [] : offered);
    if (!turn.answer) throw new Error('Lain returned an empty response. Try a shorter message.');
    if (caughtUpAt) markCaughtUp(env.db, caughtUpAt);
    brain.setPending(turn.pending ?? null);
    return done(turn);
  });
}
