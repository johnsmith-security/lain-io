// Lain's brain, outside React: one user message through the model, her tools, memory and
// approvals. Shared by the Lain tab (LainProvider) and Lain outside the app (headless.ts: the
// assistant panel, docs/PLAN-3d-widget.md §2), so both talk to the same conversation, the same
// pending approval, and take turns (one generation at a time).
import { LainAi } from '../../../modules/lain-ai/src';
import type { LainDb, Settings } from '../../db/native';
import { resolvePending, runTurn, type Pending, type Turn } from './assistant/agent';
import { buildBrief, composeSystemPrompt, memoryFacts, wantsBrief } from './assistant/context';
import { readApproval } from './assistant/protocol';
import { TOOLS, type ToolEnv } from './assistant/tools';
import { nowLine } from './assistant/when';
import { buildDigest, markCaughtUp, wantsCatchUp } from './digest';

/** Lain has one continuous conversation per account. */
export const CHAT_ID = 'main';

type Listener = () => void;

class Brain {
  /** An action Lain asked to do (post, message), waiting for a yes or no. */
  pending: Pending | null = null;
  /** Which memory the loaded conversation started with ('' = not known yet, so no reset). */
  promptKey = '';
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

/** The system prompt for a fresh conversation, and a key that changes when its memory part does. */
export function systemPromptFor(db: LainDb | null, settings: Settings | null, base: string, recent: Array<{ role: 'you' | 'lain'; text: string }>) {
  const facts = db ? memoryFacts(db, settings?.lainMemory !== false) : [];
  const username = db?.session?.username;
  return {
    prompt: composeSystemPrompt(base, { facts, recent, username }),
    key: JSON.stringify([username ?? '', facts]),
  };
}

export type Context = {
  env: ToolEnv;
  /** Built only when the memory may have changed (see promptKey). */
  systemPrompt: () => { prompt: string; key: string };
};

const generate = (prompt: string) => LainAi!.generate(prompt);
const QUIET = 'The Wired was quiet while you were away. No new signals… just the hum.';

/** One user message, start to finish. Throws when the model fails. */
export function converse(text: string, { env, systemPrompt }: Context): Promise<Turn> {
  return brain.serial(async () => {
    if (!LainAi) throw new Error('Lain needs the Android app.');
    // Waiting on "Post this?": a yes or no answers it; anything else drops it.
    const waiting = brain.pending;
    let note = '';
    if (waiting) {
      const approved = readApproval(text);
      if (approved !== null) {
        brain.setPending(null);
        const turn = await resolvePending(generate, waiting, approved, env, TOOLS);
        brain.setPending(turn.pending ?? null);
        return turn;
      }
      brain.setPending(null);
      note = `(The user didn't answer your question, so ${waiting.call.tool} did not run.)\n`;
    } else if (brain.promptKey) {
      // Memory changed since this conversation started: start a fresh one that includes it
      // (and the last few exchanges, so nothing feels forgotten).
      const next = systemPrompt();
      if (next.key !== brain.promptKey && LainAi.resetConversation) {
        await LainAi.resetConversation(next.prompt);
        brain.promptKey = next.key;
      }
    }

    const asksBrief = wantsBrief(text) && Boolean(env.db.session);
    const asksCatchUp = !asksBrief && wantsCatchUp(text);
    if ((asksBrief || asksCatchUp) && env.locked) return { answer: 'Unlock your phone first, then ask me again.', ran: [] };

    let modelPrompt = `${nowLine()}\n${note}${text}`;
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
        return { answer: QUIET, ran: [] };
      }
      modelPrompt = `${nowLine()}\n${digest.prompt}`;
    }
    const turn = await runTurn(generate, modelPrompt, env, TOOLS);
    if (!turn.answer) throw new Error('Lain returned an empty response. Try a shorter message.');
    if (caughtUpAt) markCaughtUp(env.db, caughtUpAt);
    brain.setPending(turn.pending ?? null);
    return turn;
  });
}
