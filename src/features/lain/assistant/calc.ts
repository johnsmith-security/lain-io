// Arithmetic and unit conversion for Lain: a 2B model gets sums wrong, so she calls these instead
// (tools `calculate` and `convert`). Spoken forms work too: "15 percent of 80", "3 times 7",
// "square root of 2", "10 miles in km".

const WORDS: Array<[RegExp, string]> = [
  [/\bsquare root of\b/gi, ' sqrt '],
  [/\bcube root of\b/gi, ' cbrt '],
  [/\bto the power of\b/gi, ' ^ '],
  [/\bsquared\b/gi, ' ^ 2 '],
  [/\bcubed\b/gi, ' ^ 3 '],
  [/\bmultiplied by\b|\btimes\b/gi, ' * '],
  [/\bdivided by\b|\bover\b/gi, ' / '],
  [/\bplus\b/gi, ' + '],
  [/\bminus\b/gi, ' - '],
  [/\b(percent|per cent)\s+of\b|%\s*of\b/gi, ' % * '],
  [/\bpercent\b|\bper cent\b/gi, ' % '],
  [/\bmod(ulo)?\b/gi, ' mod '],
  [/[×x](?=\s*[\d(])/g, ' * '],
  [/÷/g, ' / '],
  [/\bpi\b|π/gi, ' pi '],
];

const FUNCTIONS: Record<string, (x: number) => number> = {
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil,
  ln: Math.log, log: Math.log10, exp: Math.exp,
  // Degrees, as people say them.
  sin: (d) => Math.sin((d * Math.PI) / 180), cos: (d) => Math.cos((d * Math.PI) / 180), tan: (d) => Math.tan((d * Math.PI) / 180),
};
const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E };

type Token = { kind: 'num'; value: number } | { kind: 'op'; value: string } | { kind: 'fn'; value: string } | { kind: 'paren'; value: '(' | ')' };

function tokenize(input: string): Token[] {
  let s = input.toLowerCase();
  for (const [re, to] of WORDS) s = s.replace(re, to);
  s = s.replace(/(\d),(?=\d{3}\b)/g, '$1'); // 1,000 → 1000
  s = s.replace(/^\s*(what'?s|what is|how much is|calculate|compute|=)\s*/i, '').replace(/[?=]\s*$/, '');
  const tokens: Token[] = [];
  const re = /\s*(\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+|[a-z]+|\*\*|[-+*/^%()])/gy;
  let m: RegExpExecArray | null;
  let at = 0;
  while ((m = re.exec(s))) {
    at = re.lastIndex;
    const t = m[1];
    if (/^[\d.]/.test(t)) tokens.push({ kind: 'num', value: Number(t) });
    else if (t === '(' || t === ')') tokens.push({ kind: 'paren', value: t });
    else if (t in FUNCTIONS) tokens.push({ kind: 'fn', value: t });
    else if (t in CONSTANTS) tokens.push({ kind: 'num', value: CONSTANTS[t] });
    else if (t === 'mod') tokens.push({ kind: 'op', value: 'mod' });
    else if (t === '**') tokens.push({ kind: 'op', value: '^' });
    else if (/^[-+*/^%]$/.test(t)) tokens.push({ kind: 'op', value: t });
    else throw new Error(`I don't know "${t}" in a sum`);
  }
  if (s.slice(at).trim()) throw new Error(`I can't read "${s.slice(at).trim()}"`);
  return tokens;
}

const PRECEDENCE: Record<string, number> = { '+': 1, '-': 1, '*': 2, '/': 2, mod: 2, neg: 3, '^': 4 };

/** Evaluates an arithmetic expression. Throws on anything it can't read. */
export function calculate(expression: string): number {
  const tokens = tokenize(expression);
  const out: Array<number | string> = [];
  const ops: string[] = [];
  let expectValue = true;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'num') {
      out.push(t.value);
      expectValue = false;
      // "15 %" (postfix percent): divide by 100.
      while (tokens[i + 1]?.kind === 'op' && tokens[i + 1].value === '%') { out.push(100, '/'); i++; }
    } else if (t.kind === 'fn') ops.push(t.value);
    else if (t.kind === 'paren' && t.value === '(') { ops.push('('); expectValue = true; }
    else if (t.kind === 'paren') {
      while (ops.length && ops[ops.length - 1] !== '(') out.push(ops.pop()!);
      if (!ops.length) throw new Error('a bracket is not closed');
      ops.pop();
      if (ops.length && ops[ops.length - 1] in FUNCTIONS) out.push(ops.pop()!);
      expectValue = false;
      while (tokens[i + 1]?.kind === 'op' && tokens[i + 1].value === '%') { out.push(100, '/'); i++; }
    } else {
      let op = t.value;
      if (expectValue) {
        if (op === '-') op = 'neg';
        else if (op === '+') continue;
        else throw new Error('an operator is missing a number');
      }
      if (op === '%') throw new Error('an operator is missing a number');
      while (ops.length) {
        const top = ops[ops.length - 1];
        if (top === '(') break;
        const higher = top in FUNCTIONS || PRECEDENCE[top] > PRECEDENCE[op] || (PRECEDENCE[top] === PRECEDENCE[op] && op !== '^' && op !== 'neg');
        if (!higher) break;
        out.push(ops.pop()!);
      }
      ops.push(op);
      expectValue = true;
    }
  }
  while (ops.length) { const op = ops.pop()!; if (op === '(') throw new Error('a bracket is not closed'); out.push(op); }
  const stack: number[] = [];
  for (const item of out) {
    if (typeof item === 'number') { stack.push(item); continue; }
    if (item in FUNCTIONS || item === 'neg') {
      const x = stack.pop();
      if (x === undefined) throw new Error('a number is missing');
      stack.push(item === 'neg' ? -x : FUNCTIONS[item](x));
      continue;
    }
    const b = stack.pop(); const a = stack.pop();
    if (a === undefined || b === undefined) throw new Error('a number is missing');
    stack.push(item === '+' ? a + b : item === '-' ? a - b : item === '*' ? a * b : item === '/' ? a / b : item === 'mod' ? a % b : a ** b);
  }
  if (stack.length !== 1 || !Number.isFinite(stack[0])) throw new Error(stack.length === 1 ? 'the result is not a number (division by zero?)' : 'that is not one sum');
  return stack[0];
}

/** A result as people say it: no float noise, thousands kept plain. */
export function formatNumber(n: number): string {
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  const r = Number(n.toPrecision(10));
  return Math.abs(r) >= 1e15 || (Math.abs(r) < 1e-6 && r !== 0) ? r.toExponential(4) : String(r);
}

// ---------------- units ----------------

type Unit = { kind: string; factor: number };
const UNITS: Record<string, Unit> = {};
function define(kind: string, factor: number, ...names: string[]) { for (const n of names) UNITS[n] = { kind, factor }; }
define('length', 1, 'm', 'meter', 'meters', 'metre', 'metres');
define('length', 1000, 'km', 'kilometer', 'kilometers', 'kilometre', 'kilometres', 'kms');
define('length', 0.01, 'cm', 'centimeter', 'centimeters', 'centimetre', 'centimetres');
define('length', 0.001, 'mm', 'millimeter', 'millimeters', 'millimetre', 'millimetres');
define('length', 1609.344, 'mi', 'mile', 'miles');
define('length', 0.9144, 'yd', 'yard', 'yards');
define('length', 0.3048, 'ft', 'foot', 'feet');
define('length', 0.0254, 'in', 'inch', 'inches');
define('length', 1852, 'nmi', 'nautical mile', 'nautical miles');
define('mass', 1, 'kg', 'kilo', 'kilos', 'kilogram', 'kilograms');
define('mass', 0.001, 'g', 'gram', 'grams');
define('mass', 1e-6, 'mg', 'milligram', 'milligrams');
define('mass', 0.45359237, 'lb', 'lbs', 'pound', 'pounds');
define('mass', 0.028349523125, 'oz', 'ounce', 'ounces');
define('mass', 6.35029318, 'st', 'stone', 'stones');
define('mass', 1000, 't', 'tonne', 'tonnes', 'metric ton', 'metric tons');
define('volume', 1, 'l', 'liter', 'liters', 'litre', 'litres');
define('volume', 0.001, 'ml', 'milliliter', 'milliliters', 'millilitre', 'millilitres');
define('volume', 0.01, 'cl', 'centiliter', 'centiliters', 'centilitre', 'centilitres');
define('volume', 0.1, 'dl', 'deciliter', 'deciliters', 'decilitre', 'decilitres');
define('volume', 3.785411784, 'gal', 'gallon', 'gallons');
define('volume', 0.946352946, 'qt', 'quart', 'quarts');
define('volume', 0.473176473, 'pt', 'pint', 'pints');
define('volume', 0.2365882365, 'cup', 'cups');
define('volume', 0.0295735295625, 'fl oz', 'floz', 'fluid ounce', 'fluid ounces');
define('volume', 0.01478676478125, 'tbsp', 'tablespoon', 'tablespoons');
define('volume', 0.00492892159375, 'tsp', 'teaspoon', 'teaspoons');
define('speed', 1, 'm/s', 'meters per second', 'metres per second');
define('speed', 1 / 3.6, 'km/h', 'kmh', 'kph', 'kilometers per hour', 'kilometres per hour');
define('speed', 0.44704, 'mph', 'miles per hour');
define('speed', 0.514444, 'kn', 'knot', 'knots');
define('time', 1, 's', 'sec', 'secs', 'second', 'seconds');
define('time', 60, 'min', 'mins', 'minute', 'minutes');
define('time', 3600, 'h', 'hr', 'hrs', 'hour', 'hours');
define('time', 86400, 'day', 'days');
define('time', 604800, 'week', 'weeks');
define('data', 1, 'b', 'byte', 'bytes');
define('data', 1e3, 'kb', 'kilobyte', 'kilobytes');
define('data', 1e6, 'mb', 'megabyte', 'megabytes');
define('data', 1e9, 'gb', 'gigabyte', 'gigabytes');
define('data', 1e12, 'tb', 'terabyte', 'terabytes');
const TEMPERATURE: Record<string, 'c' | 'f' | 'k'> = {
  c: 'c', '°c': 'c', celsius: 'c', centigrade: 'c', degc: 'c',
  f: 'f', '°f': 'f', fahrenheit: 'f', degf: 'f',
  k: 'k', kelvin: 'k', kelvins: 'k',
};

const unitKey = (u: string) => u.toLowerCase().replace(/^degrees?\s+/, '').replace(/\.$/, '').trim();

/** Converts `value` between units of the same kind (length, mass, volume, speed, time, data, temperature). */
export function convert(value: number, from: string, to: string): number {
  if (!Number.isFinite(value)) throw new Error('What number should I convert?');
  const f = unitKey(from); const t = unitKey(to);
  if (TEMPERATURE[f] && TEMPERATURE[t]) {
    const celsius = TEMPERATURE[f] === 'c' ? value : TEMPERATURE[f] === 'f' ? ((value - 32) * 5) / 9 : value - 273.15;
    return TEMPERATURE[t] === 'c' ? celsius : TEMPERATURE[t] === 'f' ? (celsius * 9) / 5 + 32 : celsius + 273.15;
  }
  const a = UNITS[f]; const b = UNITS[t];
  if (!a) throw new Error(`I don't know the unit "${from}"`);
  if (!b) throw new Error(`I don't know the unit "${to}"`);
  if (a.kind !== b.kind) throw new Error(`${from} is a ${a.kind} and ${to} is a ${b.kind}; they don't convert`);
  return (value * a.factor) / b.factor;
}
