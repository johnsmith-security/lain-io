// Lain's voice texture and lip sync, ported from the phone (modules/lain-ai/android/.../WiredFx.kt
// and LainVoice.kt's mouthTrack/mouthShape) so the desktop sounds and moves the same. Keep the
// numbers in step with the Kotlin.

class Biquad {
  private z1 = 0;
  private z2 = 0;
  constructor(private b0: number, private b1: number, private b2: number, private a1: number, private a2: number) {}

  process(x: number): number {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }

  private static coefficients(rate: number, freq: number, q: number) {
    const w = (2 * Math.PI * freq) / rate;
    return { c: Math.cos(w), alpha: Math.sin(w) / (2 * q) };
  }
  static highPass(rate: number, freq: number, q = 0.707) {
    const { c, alpha } = Biquad.coefficients(rate, freq, q);
    const a0 = 1 + alpha;
    return new Biquad((1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, (-2 * c) / a0, (1 - alpha) / a0);
  }
  static lowPass(rate: number, freq: number, q = 0.707) {
    const { c, alpha } = Biquad.coefficients(rate, freq, q);
    const a0 = 1 + alpha;
    return new Biquad((1 - c) / 2 / a0, (1 - c) / a0, (1 - c) / 2 / a0, (-2 * c) / a0, (1 - alpha) / a0);
  }
  static peak(rate: number, freq: number, q: number, gainDb: number) {
    const { c, alpha } = Biquad.coefficients(rate, freq, q);
    const a = 10 ** (gainDb / 40);
    const a0 = 1 + alpha / a;
    return new Biquad((1 + alpha * a) / a0, (-2 * c) / a0, (1 - alpha * a) / a0, (-2 * c) / a0, (1 - alpha / a) / a0);
  }
}

class Comb {
  private buffer: Float64Array;
  private index = 0;
  private store = 0;
  constructor(size: number, private feedback: number, private damp: number) { this.buffer = new Float64Array(Math.max(1, size)); }
  process(x: number) {
    const out = this.buffer[this.index];
    this.store = out * (1 - this.damp) + this.store * this.damp;
    this.buffer[this.index] = x + this.store * this.feedback;
    this.index = (this.index + 1) % this.buffer.length;
    return out;
  }
}

class AllPass {
  private buffer: Float64Array;
  private index = 0;
  constructor(size: number, private gain = 0.5) { this.buffer = new Float64Array(Math.max(1, size)); }
  process(x: number) {
    const stored = this.buffer[this.index];
    this.buffer[this.index] = x + stored * this.gain;
    this.index = (this.index + 1) % this.buffer.length;
    return stored - x;
  }
}

/** A small, dark Schroeder room: four damped combs into two allpasses. */
class Room {
  private combs: Comb[];
  private allPasses: AllPass[];
  constructor(rate: number) {
    this.combs = [25.3, 26.9, 28.9, 30.7].map((ms) => new Comb(Math.trunc((ms * rate) / 1000), 0.78, 0.35));
    this.allPasses = [12.6, 10.0].map((ms) => new AllPass(Math.trunc((ms * rate) / 1000)));
  }
  process(x: number) {
    let y = 0;
    for (const c of this.combs) y += c.process(x * 0.5);
    y *= 0.25;
    for (const a of this.allPasses) y = a.process(y);
    return y;
  }
}

const HISS = 0.004;

/**
 * "Wired": a phone-line band, a small dark room, faint hiss, and a burst of static as the line opens
 * and closes. "Clean": only a soft limiter. Stateful: one instance per utterance, fed in order.
 */
export class WiredFx {
  private highPass: Biquad;
  private lowPass: Biquad;
  private presence: Biquad;
  private room: Room;
  private hissHigh: Biquad;
  private hissLow: Biquad;

  constructor(private rate: number, private wired: boolean) {
    this.highPass = Biquad.highPass(rate, 170);
    this.lowPass = Biquad.lowPass(rate, 6200);
    this.presence = Biquad.peak(rate, 2800, 1.0, 2.5);
    this.room = new Room(rate);
    this.hissHigh = Biquad.highPass(rate, 1500);
    this.hissLow = Biquad.lowPass(rate, 5000);
  }

  process(input: Float32Array): Float32Array {
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) out[i] = this.sample(input[i], HISS);
    return out;
  }

  pause(ms: number) { return this.render(ms, () => this.crackle(0.0025)); }

  open() { return this.wired ? this.render(140, (i, n) => this.burst(i, n, 0.035)) : this.render(120, () => 0); }

  close() {
    if (!this.wired) return this.render(80, () => 0);
    return this.render(420, (i, n) => {
      const start = n - Math.trunc(n / 4);
      return i >= start ? this.burst(i - start, n - start, 0.022) : 0;
    });
  }

  private render(ms: number, noise: (i: number, n: number) => number) {
    const n = Math.trunc((this.rate * ms) / 1000);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = this.sample(0, HISS, noise(i, n));
    return out;
  }

  private sample(x: number, hissLevel: number, extraNoise = 0) {
    if (!this.wired) return limit(x * 0.95);
    const line = this.presence.process(this.lowPass.process(this.highPass.process(x)));
    const wet = this.room.process(line);
    const hiss = this.hissLow.process(this.hissHigh.process((Math.random() * 2 - 1) * hissLevel + extraNoise));
    return limit(1.25 * line + 0.24 * wet + hiss);
  }

  private burst(i: number, n: number, level: number) {
    const envelope = Math.sin(Math.PI * (i / n)) ** 0.6;
    return (Math.random() * 2 - 1) * level * 6 * envelope + this.crackle(0.02);
  }

  private crackle(chance: number) { return Math.random() < chance ? (Math.random() * 2 - 1) * 0.6 : 0; }
}

/** Transparent below 0.8, then rounds off peaks instead of clipping. */
function limit(x: number) {
  const a = Math.abs(x);
  return a < 0.8 ? x : Math.sign(x) * (0.8 + 0.2 * Math.tanh((a - 0.8) / 0.2));
}

/** Mouth frames per second: one value per 20 ms of playback. */
export const MOUTH_FRAMES_PER_SECOND = 50;

function frameRms(samples: Float32Array, hop: number) {
  const frames = Math.ceil(samples.length / hop);
  const rms = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    const start = f * hop;
    const end = Math.min(samples.length, start + hop);
    let e = 0;
    for (let i = start; i < end; i++) e += samples[i] * samples[i];
    rms[f] = Math.sqrt(e / Math.max(1, end - start));
  }
  return rms;
}

/** How open her mouth is, 0–100, per [hop] samples (20 ms once played). */
export function mouthTrack(samples: Float32Array, hop: number): number[] {
  const rms = frameRms(samples, hop);
  const peak = Math.max(Math.max(0, ...rms), 0.08);
  return Array.from(rms, (r) => {
    const level = r / peak;
    return level < 0.1 ? 0 : Math.max(0, Math.min(100, Math.trunc(((level - 0.1) / 0.9) ** 0.6 * 100)));
  });
}

function bandPass(x: Float32Array, centre: number, q: number, rate: number) {
  const w = (2 * Math.PI * centre) / rate;
  const alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha;
  const b0 = alpha / a0, b2 = -alpha / a0, a1 = (-2 * Math.cos(w)) / a0, a2 = (1 - alpha) / a0;
  const y = new Float64Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    const out = b0 * v + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = v; y2 = y1; y1 = out;
    y[i] = out;
  }
  return y;
}

/** Lip shape per [hop] samples, −100 (rounded "oo") … +100 (spread "ee"), from the vowel's second formant. */
export function mouthShape(samples: Float32Array, hop: number, rate: number): number[] {
  const frames = Math.ceil(samples.length / hop);
  const low = bandPass(samples, 850, 1.2, rate);
  const high = bandPass(samples, 2200, 1.4, rate);
  const hiss = bandPass(samples, Math.min(6000, rate * 0.4), 0.8, rate);
  const rms = new Float64Array(frames);
  const bright = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    const start = f * hop;
    const end = Math.min(samples.length, start + hop);
    let energy = 1e-9, lo = 1e-9, hi = 1e-9;
    for (let i = start; i < end; i++) {
      energy += samples[i] * samples[i];
      lo += low[i] * low[i];
      hi += high[i] * high[i] + hiss[i] * hiss[i];
    }
    rms[f] = Math.sqrt(energy / Math.max(1, end - start));
    bright[f] = Math.log(hi / lo);
  }
  const peak = Math.max(Math.max(0, ...rms), 0.08);
  const voiced: number[] = [];
  for (let f = 0; f < frames; f++) if (rms[f] / peak >= 0.1) voiced.push(f);
  if (voiced.length < 3) return new Array(frames).fill(0);
  const sorted = voiced.map((f) => bright[f]).sort((a, b) => a - b);
  const middle = sorted[Math.trunc(sorted.length / 2)];
  const spread = Math.max(Math.sqrt(voiced.reduce((s, f) => s + (bright[f] - middle) ** 2, 0) / voiced.length), 0.5);
  const raw = Array.from({ length: frames }, (_, f) => (rms[f] / peak < 0.1 ? 0 : Math.tanh((0.9 * (bright[f] - middle)) / spread)));
  return raw.map((v, f) => {
    const a = raw[Math.max(0, f - 1)];
    const c = raw[Math.min(frames - 1, f + 1)];
    return Math.max(-100, Math.min(100, Math.trunc((0.25 * a + 0.5 * v + 0.25 * c) * 100)));
  });
}

/** Makes a model reply sound right read aloud: no markdown, emoji or symbols spoken as words. */
export function speakableText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/[*_#`>~|]/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/[\p{So}\p{Cs}\u{FE0F}\u{200D}]/gu, '')
    .replace(/I\/O/g, 'I O')
    .replace(/\s+/g, ' ')
    .trim();
}
