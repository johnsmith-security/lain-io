// How Lain asks for a tool: one line, `CALL {"tool": name, "args": {...}}`. A small model drifts
// from any format now and then, so the parser also accepts what Gemma tends to write instead:
// a fenced JSON block, {"name", "arguments"}, or a Python-style call `set_timer(minutes=10)`.

export type ToolCall = { tool: string; args: Record<string, unknown> };

/** The first balanced {...} starting at or after `from`, or null. Respects strings. */
function balanced(text: string, from: number): string | null {
  const start = text.indexOf('{', from);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

function parseJson(raw: string): unknown {
  const fixed = raw.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/,\s*([}\]])/g, '$1');
  try { return JSON.parse(fixed); } catch { return null; }
}

/** `{"tool": "x", "args": {"a": 1` → closes what was left open (a small model stops early). */
function closeJson(text: string, from: number): string | null {
  const start = text.indexOf('{', from);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) { if (c === '\\') i++; else if (c === '"') inString = false; }
    else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}') depth--;
  }
  if (depth <= 0) return null;
  return text.slice(start).trimEnd() + (inString ? '"' : '') + '}'.repeat(depth);
}

function asCall(value: unknown, known: Set<string>): ToolCall | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  const tool = typeof o.tool === 'string' ? o.tool : typeof o.name === 'string' ? o.name : typeof o.function === 'string' ? o.function : null;
  if (!tool) return null;
  const rawArgs = o.args ?? o.arguments ?? o.parameters ?? {};
  const args = typeof rawArgs === 'string' ? parseJson(rawArgs) : rawArgs;
  const name = tool.trim().toLowerCase();
  if (!known.has(name) && !/^[a-z_]{2,30}$/.test(name)) return null;
  return { tool: name, args: args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {} };
}

/** `set_timer(minutes=10, label="tea")` → args. Only for known tool names, so prose isn't misread. */
function pythonCall(text: string, known: Set<string>): ToolCall | null {
  const m = /\b([a-z_]{2,30})\s*\(([^()]*)\)/.exec(text);
  if (!m || !known.has(m[1])) return null;
  const args: Record<string, unknown> = {};
  const re = /([a-z_]+)\s*=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[-\d.]+|true|false)/gi;
  let a: RegExpExecArray | null;
  while ((a = re.exec(m[2]))) {
    const v = a[2];
    args[a[1]] = /^["']/.test(v) ? v.slice(1, -1) : v === 'true' ? true : v === 'false' ? false : Number(v);
  }
  return { tool: m[1], args };
}

/** The tool call in a model reply, or null when it's an ordinary answer. */
export function parseToolCall(reply: string, known: Set<string>): ToolCall | null {
  // A small model sometimes invents the RESULT that should come back; ignore everything from there.
  const text = reply.replace(/\bRESULT\b[\s\S]*$/, '').trim();
  const marker = /\bCALL\b\s*:?/i.exec(text);
  if (marker) {
    const json = balanced(text, marker.index) ?? closeJson(text, marker.index);
    const call = json ? asCall(parseJson(json), known) : null;
    if (call) return call;
    const py = pythonCall(text.slice(marker.index), known);
    if (py) return py;
  }
  // `remind_me {"text": …}`: a known tool's name, then its arguments.
  const named = /^\W*([a-z_]{2,30})\s*:?\s*(\{[\s\S]*)$/.exec(text);
  if (named && known.has(named[1])) {
    const json = balanced(named[2], 0) ?? closeJson(named[2], 0);
    const args = json ? parseJson(json) : null;
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      const o = args as Record<string, unknown>;
      // Either the bare arguments, or a full {"tool", "args"} object after the name.
      return asCall('args' in o || 'tool' in o ? o : { tool: named[1], args: o }, known);
    }
  }
  // A reply that is only JSON (often fenced) and names a tool.
  const bare = text.replace(/^```[a-z_]*\s*/i, '').replace(/```\s*$/, '').trim();
  if (bare.startsWith('{')) {
    const json = balanced(bare, 0);
    const call = json ? asCall(parseJson(json), known) : null;
    if (call) return call;
  }
  if (/^```(tool_code|python)?/i.test(text) || /^print\(/.test(bare)) return pythonCall(bare, known);
  // Gemma's own habit: a bare call to a known tool on a line of its own.
  const line = text.split('\n').map((l) => l.trim()).find((l) => /^[a-z_]{2,30}\s*\(.*\)\s*$/.test(l));
  return line ? pythonCall(line, known) : null;
}

/** Removes any tool syntax left in a reply before it is shown and spoken. */
export function stripToolSyntax(reply: string): string {
  return reply
    // Chat-template tokens a fine-tune sometimes writes out.
    .replace(/<\/?(?:start_of_turn|end_of_turn|eos|bos)>|<\|[^|>]{1,30}\|>/g, '')
    // A repeated [Context …] block (the time and tools she was given) is never shown or spoken.
    .replace(/^\s*\[\s*context\b[^\]]*\]?\s*/i, '')
    .replace(/```[\s\S]*?```/g, '')
    // The instruction that follows a RESULT (agent.ts), if she repeats it.
    .replace(/\[\s*Answer the user from this[^\]]*\]?/gi, '')
    .replace(/\bCALL\b\s*:?\s*\{[\s\S]*\}/gi, '')
    // A RESULT she repeats or invents, inline or on its own line.
    .replace(/\bRESULT\s+[a-z_]+\s*:\s*(?:\{[\s\S]*?\}|\[[\s\S]*?\])/g, '')
    .replace(/^\s*RESULT\b.*$/gim, '')
    // Tool calls in function form: wikipedia(topic="Alan Turing").
    .replace(/\b[a-z][a-z_]{1,30}\(\s*[a-z_]+\s*=\s*(?:"[^"]*"|'[^']*'|[\w.]+)[^)]*\)/g, '')
    // A JSON object (a copied tool result): {"title": "…", "summary": "…"}.
    .replace(/\{\s*"[\w ]{1,40}"\s*:[\s\S]*?\}(?=\s|$)/g, '')
    // Her replies are spoken: no markdown, citation marks or bullets.
    .replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, '$1$2')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,!?]|$)/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')
    .replace(/\s*\[(?:\d+|citation needed|note \d+)\]/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const YES = /^\s*(yes|yeah|yep|yup|sure|ok(ay)?|do it|go( ahead)?|send( it)?|post( it)?|confirm|please do|correct|right)\b/i;
const NO = /^\s*(no|nope|nah|cancel|stop|don'?t|wait|never ?mind|not now)\b/i;
/** Reads a spoken or typed reply to "Post this?": true, false, or null (something else entirely). */
export function readApproval(text: string): boolean | null {
  if (NO.test(text)) return false;
  if (YES.test(text)) return true;
  return null;
}

