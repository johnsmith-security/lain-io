// The tool loop (docs/PLAN-assistant.md §1): the model answers, or asks for a tool; the app runs
// it and hands back a RESULT; the model answers from that. A tool that acts as the user stops the
// loop and waits for the user's yes (see resolvePending).
import { directCall } from './direct';
import { parseToolCall, stripToolSyntax, type ToolCall } from './protocol';
import type { Tool, ToolEnv } from './tools';

/** The tools by name (tools.ts TOOLS; tests pass their own). */
export type Toolbox = Map<string, Tool>;

/** Tool rounds per message. A 2B model sometimes loops; this bounds it. */
const MAX_STEPS = 4;

export type Generate = (prompt: string) => Promise<string>;
/** An action waiting for the user's OK. */
export type Pending = { call: ToolCall; question: string };
/** What the user sees and hears, plus the tools that ran (for the chat log). */
export type Turn = { answer: string; pending?: Pending; ran: string[] };

/**
 * What a tool returned, for the model. A small model tends to narrate it ("the result indicates…")
 * or retell facts loosely ("eighteen seventy and eighty-eighty-nine" for 1887 to 1889), so the
 * line after it says how to use it.
 */
export const ANSWER_FROM_IT = '[Answer the user from this now, in your own words and in one to three short sentences. Never mention the result, the tool, the lookup or the search. Copy names, numbers and years exactly, as digits.]';
const result = (name: string, value: unknown) => `RESULT ${name}: ${JSON.stringify(value).slice(0, 2400)}\n${ANSWER_FROM_IT}`;
const failure = (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) });

/** "I am starting a timer…", "I have muted…": an action claimed without a tool call. */
const CLAIMS = /\b(i'?m|i am|i have|i'?ve|i will|i'?ll|i'?m going to|let me|okay,? i)\b.{0,30}\b(set|setting|start|starting|started|turn|turning|turned|switch|switching|call|calling|called|initiat\w*|play|playing|mut\w*|remind\w*|remember\w*|forg[eo]t\w*|open\w*|add\w*|snooz\w*|skip\w*|dial\w*|text\w*|send\w*|post\w*|creat\w*|schedul\w*|launch\w*|navigat\w*)\b/i;
export const NUDGE = '[You did not call a tool. If the user asked you to do one of the listed things, reply now with ONLY the CALL line. Otherwise give your answer again.]';

/**
 * The model's first reply to a message. When tools were offered and it claims an action instead of
 * calling one ("I am starting a timer"), it is asked once more for the CALL line. Shared with eval.ts.
 */
export async function firstReply(generate: Generate, input: string, offered: string[], known: Set<string>): Promise<string> {
  const reply = await generate(input);
  if (!offered.length || parseToolCall(reply, known)) return reply;
  const said = input.split('\n').pop()!.trim().toLowerCase();
  const echoed = reply.trim().toLowerCase().startsWith(said.slice(0, Math.max(4, said.length - 2)));
  const readContext = /^\s*\[?\s*context\b/i.test(reply);
  // A plain question (agenda, weather, notifications, a topic, a sum) the model answered without
  // looking: the app looks it up instead, and she answers from the RESULT.
  const direct = directCall(said, offered);
  const asCall = (c: ToolCall) => `CALL ${JSON.stringify(c)}`;
  if (!CLAIMS.test(reply) && !echoed && !readContext && !/\bRESULT\b/.test(reply)) return direct ? asCall(direct) : reply;
  const second = await generate(NUDGE);
  if (parseToolCall(second, known) || !direct) return second;
  return asCall(direct);
}

async function follow(generate: Generate, first: string, env: ToolEnv, tools: Toolbox, ran: string[]): Promise<Turn> {
  const names = new Set(tools.keys());
  let reply = first;
  for (let step = 0; step < MAX_STEPS; step++) {
    const call = parseToolCall(reply, names);
    if (!call) break;
    const tool = tools.get(call.tool);
    if (!tool) { reply = await generate(result(call.tool, { error: `there is no tool called ${call.tool}; answer without it` })); continue; }
    if (tool.confirm) {
      try {
        const question = await tool.confirm(call.args, env);
        return { answer: question, pending: { call, question }, ran };
      } catch (error) {
        reply = await generate(result(call.tool, failure(error)));
        continue;
      }
    }
    let value: unknown;
    try { value = await tool.run(call.args, env); ran.push(call.tool); } catch (error) { value = failure(error); }
    reply = await generate(result(call.tool, value));
  }
  const answer = stripToolSyntax(reply);
  return { answer: answer || (ran.length ? 'Done.' : '…'), ran };
}

/** One user message through the model and any tools it asks for. `offered`: the tools listed with it. */
export async function runTurn(generate: Generate, input: string, env: ToolEnv, tools: Toolbox, offered: string[] = []): Promise<Turn> {
  return follow(generate, await firstReply(generate, input, offered, new Set(tools.keys())), env, tools, []);
}

/** The user answered the question in `pending`: run the action (or don't) and let the model reply. */
export async function resolvePending(generate: Generate, pending: Pending, approved: boolean, env: ToolEnv, tools: Toolbox): Promise<Turn> {
  const tool = tools.get(pending.call.tool);
  if (!tool) return { answer: '…', ran: [] };
  if (!approved) return follow(generate, await generate(result(tool.name, { done: false, reason: 'the user said no; acknowledge in a few words' })), env, tools, []);
  const ran: string[] = [];
  let value: unknown;
  try { value = await tool.run(pending.call.args, env); ran.push(tool.name); } catch (error) { value = failure(error); }
  return follow(generate, await generate(result(tool.name, value)), env, tools, ran);
}
