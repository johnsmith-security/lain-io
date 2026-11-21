// Lain's mouth while she speaks. The native voice sends one track per sentence: how open her
// mouth is every 20 ms and (newer builds) its shape, from rounded "oo" to spread "ee", stamped
// with the wall-clock time that audio will be heard. The avatar samples it every frame, so her
// jaw and lips move with the sound rather than with a timer.

type Segment = { at: number; step: number; open: Uint8Array; shape: Int8Array | null };

/** Linear interpolation into a per-step track at fractional index `index`. */
function lerpAt(values: ArrayLike<number>, index: number) {
  const i = Math.floor(index);
  const next = values[Math.min(i + 1, values.length - 1)];
  return values[i] + (next - values[i]) * (index - i);
}

export class MouthTrack {
  private segments: Segment[] = [];
  /**
   * True when her neural voice is installed: it always sends tracks, so no track means silence
   * (e.g. the static lead-in). False for the system voice, which sends none.
   */
  driven = false;

  /**
   * Adds a sentence. `open` is comma-separated 0–100 values, one per `step` ms from `at` (epoch ms);
   * `shape`, when sent, is −100 (rounded) … +100 (spread) on the same steps.
   */
  push(at: number, step: number, open: string, shape?: string) {
    const values = Uint8Array.from(open.split(','), Number);
    const shapes = shape ? Int8Array.from(shape.split(','), Number) : null;
    const now = Date.now();
    this.segments = this.segments.filter((s) => s.at + s.step * s.open.length > now - 1000);
    this.segments.push({ at, step, open: values, shape: shapes && shapes.length === values.length ? shapes : null });
  }

  clear() {
    this.segments = [];
  }

  private find(now: number): { s: Segment; index: number } | null {
    for (const s of this.segments) {
      const index = (now - s.at) / s.step;
      if (index >= 0 && index < s.open.length) return { s, index };
    }
    return null;
  }

  /**
   * Mouth openness 0–1 at `now`: 0 when nothing is being heard. null only for the system voice,
   * which has no track, so the avatar animates on its own.
   */
  sample(now: number): number | null {
    if (!this.driven) return null;
    const hit = this.find(now);
    return hit ? lerpAt(hit.s.open, hit.index) / 100 : 0;
  }

  /**
   * Lip shape at `now`: −1 rounded … +1 spread, 0 when silent. null when there is no shape data
   * (system voice, or a native build from before shapes), so the avatar improvises.
   */
  sampleShape(now: number): number | null {
    if (!this.driven) return null;
    const hit = this.find(now);
    if (!hit) return 0;
    return hit.s.shape ? lerpAt(hit.s.shape, hit.index) / 100 : null;
  }
}
