/** Events-per-second over a sliding window. */
export class RateCounter {
  private stamps: number[] = [];
  constructor(private windowMs = 1000) {}
  tick(nowMs: number): void {
    this.stamps.push(nowMs);
    this.trim(nowMs);
  }
  rate(nowMs: number): number {
    this.trim(nowMs);
    return (this.stamps.length * 1000) / this.windowMs;
  }
  reset(): void {
    this.stamps = [];
  }
  private trim(nowMs: number): void {
    const cut = nowMs - this.windowMs;
    let i = 0;
    while (i < this.stamps.length && this.stamps[i] <= cut) i++;
    if (i > 0) this.stamps.splice(0, i);
  }
}

/** Mean / max / last over the most recent N samples. */
export class RollingStat {
  private buf: number[] = [];
  constructor(private size = 120) {}
  push(v: number): void {
    this.buf.push(v);
    if (this.buf.length > this.size) this.buf.shift();
  }
  get count(): number { return this.buf.length; }
  get last(): number | null { return this.buf.length ? this.buf[this.buf.length - 1] : null; }
  get mean(): number | null {
    return this.buf.length ? this.buf.reduce((a, b) => a + b, 0) / this.buf.length : null;
  }
  get max(): number | null { return this.buf.length ? Math.max(...this.buf) : null; }
  reset(): void { this.buf = []; }
}
