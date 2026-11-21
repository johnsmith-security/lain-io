// Measures how well the real model on the phone picks tools (docs/PLAN-assistant.md). Started over
// adb, never by users:
//
//   adb shell am start -n com.lainio.app/expo.modules.lainai.avatar.AvatarPreviewActivity --es eval routed
//   adb logcat -s ReactNativeJS | grep "Lain eval"
//
// Each request runs in a fresh conversation (so earlier ones don't steer it), and only the model's
// first reply is checked: which tool it calls, with which arguments. Nothing is executed.
// `mode`: 'routed' offers each message only its router-picked tools; 'all' lists every tool.
import { LainAi } from '../../../../modules/lain-ai/src';
import type { LainDb, Settings } from '../../../db/native';
import { brain, systemPromptFor } from '../brain';
import { firstReply } from './agent';
import { EVAL_CASES } from './evalCases';
import { parseToolCall } from './protocol';
import { pickTools } from './router';
import { TOOL_NAMES, toolsLine } from './tools';

export async function runEval(db: LainDb, mode: 'routed' | 'all', model = '?') {
  if (!LainAi?.resetConversation) throw new Error('needs a native build with resetConversation');
  const settings = (db.settings.get() ?? {}) as Settings;
  const system = systemPromptFor(db, settings, LainAi.getBasePrompt?.() ?? '', []);
  const all = [...TOOL_NAMES];
  let toolRight = 0;
  let argsRight = 0;
  let totalMs = 0;
  await brain.serial(async () => {
    for (const c of EVAL_CASES) {
      await LainAi!.resetConversation!(system.prompt);
      const tools = mode === 'all' ? all : pickTools(c.say);
      const started = Date.now();
      const reply = await firstReply((p) => LainAi!.generate(p), `${toolsLine(tools)}\n${c.say}`, tools, TOOL_NAMES);
      const ms = Date.now() - started;
      totalMs += ms;
      const call = parseToolCall(reply, TOOL_NAMES);
      const toolOk = (call?.tool ?? null) === c.tool;
      const argsOk = toolOk && Object.entries(c.args ?? {}).every(([k, test]) => test(call?.args[k]));
      if (toolOk) toolRight++;
      if (argsOk) argsRight++;
      const got = call ? `${call.tool} ${JSON.stringify(call.args)}` : `talk: ${reply.replace(/\s+/g, ' ').slice(0, 70)}`;
      console.info(`[Lain eval ${mode}] ${argsOk ? '✓' : toolOk ? '~' : '✗'} "${c.say}" → ${got} (${ms} ms)`);
    }
    // The next real message starts a fresh conversation with the normal prompt and history.
    brain.promptKey = 'unknown';
  });
  const n = EVAL_CASES.length;
  await (LainAi as { endEval?: () => Promise<boolean> }).endEval?.().catch(() => undefined);
  console.info(`[Lain eval ${mode}] RESULT ${model}: tool ${toolRight}/${n} (${Math.round((toolRight / n) * 100)}%), tool+args ${argsRight}/${n} (${Math.round((argsRight / n) * 100)}%), ${Math.round(totalMs / n)} ms per reply`);
}
