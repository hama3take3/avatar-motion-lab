export interface BaselineResult {
  /** mean of the captured angle samples (degrees) */
  meanDeg: number;
  stdDeg: number;
  minDeg: number;
  maxDeg: number;
  samples: number;
  durationMs: number;
  /** wall-clock time (epoch ms) when capture finished */
  capturedAtMs: number;
}

/** Accumulates angle samples for a fixed duration and reduces them to a baseline. */
export class BaselineCapture {
  private n = 0;
  private sum = 0;
  private sumSq = 0;
  private min = Infinity;
  private max = -Infinity;
  private startMs: number;

  constructor(startMs: number, readonly durationMs: number) {
    if (!(durationMs > 0)) throw new Error('baseline duration must be positive');
    this.startMs = startMs;
  }

  progress(nowMs: number): number {
    return Math.min(1, Math.max(0, (nowMs - this.startMs) / this.durationMs));
  }

  /** Add a sample; returns the result once the duration has elapsed (and at least one sample exists). */
  add(angleDeg: number, nowMs: number): BaselineResult | null {
    if (Number.isFinite(angleDeg)) {
      this.n++; this.sum += angleDeg; this.sumSq += angleDeg * angleDeg;
      this.min = Math.min(this.min, angleDeg); this.max = Math.max(this.max, angleDeg);
    }
    if (nowMs - this.startMs >= this.durationMs && this.n > 0) return this.result();
    return null;
  }

  private result(): BaselineResult {
    const mean = this.sum / this.n;
    const variance = Math.max(0, this.sumSq / this.n - mean * mean);
    return {
      meanDeg: mean, stdDeg: Math.sqrt(variance), minDeg: this.min, maxDeg: this.max,
      samples: this.n, durationMs: this.durationMs, capturedAtMs: Date.now(),
    };
  }
}
