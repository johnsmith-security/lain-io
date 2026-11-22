// Lain answering from outside the app (docs/PLAN-3d-widget.md §2): the assistant panel over other
// apps, which the widget opens too. The native side (LainCore.ask) sends each
// request here, starting the JS runtime first if the app isn't running, so it needs no screen:
// it is imported by index.js before the app itself. The conversation is the same as the Lain tab's
// (brain.ts) and is saved to the same chat, so it shows up there.
import { AppRegistry } from 'react-native';
import { LainAi } from '../../../modules/lain-ai/src';
import { getDb, initDb, type LainDb, type Settings } from '../../db/native';
import { errorMessage } from '../../lib/alerts';
import { checkInbox } from '../messages/inbox';
import { runEval } from './assistant/eval';
import { CHAT_ID, converse, systemPromptFor } from './brain';

let started = false;

/** A failure as she would say it (native messages like "Call to function … rejected" stay in the log). */
function spokenError(raw: string): string {
  if (/load the lain model|has not finished downloading/i.test(raw)) return 'My model isn\'t ready. Open Lain IO and load me, then ask again.';
  if (/memory/i.test(raw)) return 'There isn\'t enough free memory for me right now. Close a few apps and try again.';
  if (/timed? ?out/i.test(raw)) return 'That took too long. Try asking again.';
  return 'Something went wrong on my side. Try asking again.';
}

async function database(): Promise<LainDb> {
  try { return getDb(); } catch { return initDb(); }
}

async function handle(id: string, text: string, locked: boolean) {
  const reply = (answer: string, pending: string | null = null, ran: string[] = [], spoken = false) => LainAi?.coreReply?.(id, answer, pending, ran, spoken);
  console.info('[Lain headless] request', id);
  try {
    const db = await database();
    console.info('[Lain headless] db ready, session:', Boolean(db.session));
    if (!db.session) { reply('Open Lain IO and sign in first, then I can help from here.'); return; }
    const settings = (db.settings.get() ?? {}) as Settings;
    const save = (role: 'you' | 'lain', line: string) => db.lain.addChatMessage(CHAT_ID, role, line).catch((e) => console.warn('[Lain] could not save message', e));
    void save('you', text);
    const base = LainAi?.getBasePrompt?.() ?? '';
    const recent = (await db.lain.listChat(CHAT_ID).catch(() => [])).slice(-6);
    console.info('[Lain headless] thinking');
    const turn = await converse(text, {
      env: { db, settings, now: Date.now(), locked },
      systemPrompt: () => systemPromptFor(db, settings, base, recent),
    });
    void save('lain', turn.answer);
    reply(turn.answer, turn.pending?.question ?? null, turn.ran, turn.spoken);
  } catch (failure) {
    // She says something short in her own voice; the details go to the log, never to the speaker.
    console.warn('[Lain headless] request failed', failure);
    reply(spokenError(errorMessage(failure, '')));
  }
}

/** Registers the handler once per JS runtime and tells the native side it can send requests. */
export function startHeadlessBrain() {
  if (started || !LainAi?.coreAttach) return;
  started = true;
  // Each request runs as a headless task: without a screen, React Native pauses JS timers except
  // while a task runs, and the database needs them.
  AppRegistry.registerHeadlessTask('LainAsk', () => async ({ id, text, locked }: { id: string; text: string; locked: boolean }) => {
    await handle(id, text, Boolean(locked));
  });
  // Developer measurement of tool choice (eval.ts), started over adb.
  AppRegistry.registerHeadlessTask('LainEval', () => async ({ mode, model }: { mode: string; model?: string }) => {
    try { await runEval(await database(), mode === 'all' ? 'all' : 'routed', model); } catch (e) { console.warn('[Lain eval] failed', e); }
  });
  // The periodic direct-message check (messages/inbox.ts), started by Android about every 15 minutes.
  AppRegistry.registerHeadlessTask('LainInbox', () => async () => {
    try { console.info('[Lain inbox] posted', await checkInbox(await database())); }
    catch (e) { console.warn('[Lain inbox] check failed', e); }
    finally { LainAi?.inboxDone?.(); }
  });
  LainAi.coreAttach();
}

startHeadlessBrain();
