/** Time-weighted running mean over a window [a, b) of trial time (sample-and-hold between frames; long gaps are not bridged). */
export class WindowMean {
  private sum = 0;
  private w = 0;
  private prevT: number | null = null;
  private prevV = 0;
  count = 0;
  constructor(public a: number, public b: number, private maxGapMs = 250) {}
  add(tMs: number, v: number): void {
    if (this.prevT !== null && Number.isFinite(this.prevV)) {
      const s = Math.max(this.prevT, this.a), e = Math.min(tMs, this.b);
      const gap = tMs - this.prevT;
      if (e > s && gap <= this.maxGapMs) { this.sum += this.prevV * (e - s); this.w += e - s; }
    }
    if (tMs >= this.a && tMs < this.b && Number.isFinite(v)) this.count++;
    this.prevT = tMs; this.prevV = v;
  }
  get mean(): number | null { return this.w > 0 ? this.sum / this.w : null; }
  get coverage(): number { return this.w / (this.b - this.a); }
}

/** Moving average over the last `windowMs` (monitoring display only; recorded data is never touched). */
export class MovingAverage {
  private t: number[] = [];
  private v: number[] = [];
  constructor(public windowMs: number) {}
  push(tMs: number, value: number): void {
    if (!Number.isFinite(value)) return;
    this.t.push(tMs); this.v.push(value);
    const cut = tMs - this.windowMs;
    let i = 0;
    while (i < this.t.length - 1 && this.t[i] < cut) i++;
    if (i > 0) { this.t.splice(0, i); this.v.splice(0, i); }
  }
  get value(): number | null {
    const n = this.t.length;
    if (n === 0) return null;
    if (n === 1) return this.v[0];
    let sum = 0, w = 0; // time-weighted so an uneven frame rate does not bias the result
    for (let i = 0; i < n - 1; i++) { const d = this.t[i + 1] - this.t[i]; sum += this.v[i] * d; w += d; }
    return w > 0 ? sum / w : this.v[n - 1];
  }
  reset(): void { this.t = []; this.v = []; }
}

export interface HistoryPoint { t: number; orig: number; mod: number; origAvg: number | null; modAvg: number | null; applied: number }
/** Bounded history for the charts (decimated to ~intervalMs). */
export class History {
  readonly points: HistoryPoint[] = [];
  private lastT = -Infinity;
  constructor(private intervalMs = 100, private cap = 6000) {}
  push(p: HistoryPoint): void {
    if (p.t - this.lastT < this.intervalMs) return;
    this.lastT = p.t;
    this.points.push(p);
    if (this.points.length > this.cap) this.points.splice(0, this.points.length - this.cap);
  }
  reset(): void { this.points.length = 0; this.lastT = -Infinity; }
}
