import type { SkeletonModel } from '../skeleton/SkeletonModel';
import { BaselineCapture, type BaselineResult } from './baseline';
import { deg, rad } from './math';
import { applyTrunkLeanInPlace, resolveTrunkRig, trunkPitchRad } from './trunk';

/**
 * Motion Input   : the measured local rotations (SkeletonModel.localQuat; never written here)
 * Motion Modifier: an ordered list of MotionModifier objects (currently: trunk lean)
 * Motion Output  : `modifiedLocalQuat`, a separate buffer; the original is left untouched.
 *
 * Adding a modifier (elbow/shoulder/knee/hip flexion, arm-swing amplitude, left/right asymmetry, ...):
 * implement MotionModifier and push it to `MotionPipeline.modifiers`. Modifiers measure from
 * `ctx.input` (the original) and edit `ctx.output` in place, so they compose in list order.
 */
export interface ModifierContext {
  model: SkeletonModel;
  /** measured local quaternions (4 per joint, x,y,z,w). Read only. */
  input: Float32Array;
  /** working buffer = input + previous modifiers' changes. Edit in place. */
  output: Float32Array;
  nowMs: number;
  /** true when `model` holds a frame not processed before (sampling must only happen then) */
  newFrame: boolean;
}

export interface MotionModifier {
  readonly id: string;
  apply(ctx: ModifierContext): void;
  /** serializable parameters for experiment records */
  snapshot(): Record<string, unknown>;
}

export type PipelineSnapshot = Record<string, Record<string, unknown>>;

export type ModMode = 'fixed' | 'baseline';

export interface ModParams {
  mode: ModMode;
  /** trunk lean offset in degrees, +forward / -backward, integer steps in the UI */
  offsetDeg: number;
  /** Baseline Reference only: amplitude gain around the baseline (1 = unchanged) */
  gain: number;
}

export const OFFSET_RANGE = { min: -30, max: 30, step: 1 } as const;
export const GAIN_RANGE = { min: 0, max: 2, step: 0.05 } as const;
/** Safety bound on the total angle change a modifier may apply (degrees). */
export const MAX_DELTA_DEG = 90;

export interface ModInfo {
  /** the modification switch (GUI); when false the output equals the input */
  enabled: boolean;
  /** delta requested by the formula before the safety bound, degrees */
  targetDeltaDeg: number;
  /** the safety bound (+-MAX_DELTA_DEG) reduced the applied change */
  clamped: boolean;
  /** modifier could run (rig resolved) */
  ok: boolean;
  error: string;
  /** measured (original) trunk pitch, degrees; null when !ok */
  inputDeg: number | null;
  /** pitch after this modifier, degrees */
  outputDeg: number | null;
  /** applied change = output - input */
  deltaDeg: number;
  baselineDeg: number | null;
  /** Baseline mode selected but no baseline captured yet (gain has no effect) */
  baselineMissing: boolean;
  /** 0..1 while a baseline capture is running, otherwise null */
  captureProgress: number | null;
  rigNames: string;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Upper-body forward (+) / backward (-) lean, defined about the pelvis' left-right axis.
 *   fixed   : output = input + offset
 *   baseline: output = baseline + gain * (input - baseline) + offset
 * "angle" is the trunk pitch of the top spine joint relative to the pelvis (see trunk.ts).
 */
export class TrunkLeanModifier implements MotionModifier {
  readonly id = 'trunkLean';
  params: ModParams = { mode: 'fixed', offsetDeg: 0, gain: 1 };
  /** master switch: when false the trunk is passed through unchanged (parameters are kept) */
  enabled = true;
  baseline: BaselineResult | null = null;
  info: ModInfo = TrunkLeanModifier.emptyInfo();
  private capture: BaselineCapture | null = null;
  private nowMs = 0;

  static emptyInfo(): ModInfo {
    return { enabled: true, targetDeltaDeg: 0, clamped: false, ok: false, error: 'no frame yet', inputDeg: null, outputDeg: null, deltaDeg: 0, baselineDeg: null,
      baselineMissing: false, captureProgress: null, rigNames: '' };
  }

  setOffset(deg_: number): void {
    this.params.offsetDeg = clamp(Math.round(deg_), OFFSET_RANGE.min, OFFSET_RANGE.max);
  }
  setGain(g: number): void {
    this.params.gain = clamp(g, GAIN_RANGE.min, GAIN_RANGE.max);
  }
  /**
   * Experiment protocol: set the offset EXACTLY (fractional degrees, not rounded to the slider step).
   * Only the +-OFFSET_RANGE bound is applied.
   */
  setOffsetExact(deg_: number): void {
    this.params.offsetDeg = Number.isFinite(deg_) ? clamp(deg_, OFFSET_RANGE.min, OFFSET_RANGE.max) : 0;
  }
  /** Reset button: offset back to 0 */
  reset(): void {
    this.params.offsetDeg = 0;
  }

  startBaseline(durationMs: number, nowMs: number): void {
    this.capture = new BaselineCapture(nowMs, durationMs);
  }
  clearBaseline(): void {
    this.baseline = null;
    this.capture = null;
  }
  get capturing(): boolean {
    return this.capture !== null;
  }

  snapshot(): Record<string, unknown> {
    return { ...this.params, enabled: this.enabled, baselineDeg: this.baseline?.meanDeg ?? null };
  }

  apply(ctx: ModifierContext): void {
    this.nowMs = ctx.nowMs;
    const { model } = ctx;
    const res = resolveTrunkRig(model.names, model.parents, model.usedPos);
    if (!res.ok) {
      this.info = { ...TrunkLeanModifier.emptyInfo(), enabled: this.enabled, error: res.error, baselineDeg: this.baseline?.meanDeg ?? null,
        captureProgress: this.capture ? this.capture.progress(ctx.nowMs) : null };
      return;
    }
    const rig = res.rig;
    const inputDeg = deg(trunkPitchRad(rig, ctx.input)); // always measured on the ORIGINAL motion

    if (this.capture && ctx.newFrame) {
      const done = this.capture.add(inputDeg, ctx.nowMs);
      if (done) {
        this.baseline = done;
        this.capture = null;
      }
    }

    const baseline = this.baseline?.meanDeg ?? null;
    let delta: number;
    if (this.params.mode === 'baseline') {
      // output = baseline + gain * (input - baseline) + offset  =>  delta = output - input
      const b = baseline ?? inputDeg; // no baseline yet: gain cannot act
      delta = (this.params.gain - 1) * (inputDeg - b) + this.params.offsetDeg;
    } else {
      delta = this.params.offsetDeg;
    }
    if (!this.enabled) delta = 0;
    const target = delta;
    delta = clamp(delta, -MAX_DELTA_DEG, MAX_DELTA_DEG);
    applyTrunkLeanInPlace(rig, ctx.output, rad(delta));
    this.info = {
      enabled: this.enabled, targetDeltaDeg: target, clamped: delta !== target,
      ok: true, error: '', inputDeg, outputDeg: inputDeg + delta, deltaDeg: delta,
      baselineDeg: baseline, baselineMissing: this.params.mode === 'baseline' && baseline === null,
      captureProgress: this.capture ? this.capture.progress(ctx.nowMs) : null,
      rigNames: `${rig.names.spine.join('>')} (pelvis ${rig.names.pelvis})`,
    };
  }
}

export class MotionPipeline {
  readonly trunk = new TrunkLeanModifier();
  /** applied in order */
  readonly modifiers: MotionModifier[] = [this.trunk];
  private out: Float32Array = new Float32Array(0);

  /** The modified local quaternions of the last process() call (valid for model.n joints). */
  get modifiedLocalQuat(): Float32Array {
    return this.out;
  }

  snapshot(): PipelineSnapshot {
    return Object.fromEntries(this.modifiers.map((m) => [m.id, m.snapshot()]));
  }

  /** Compute the modified local rotations from the model's prepared (converted) input. */
  process(model: SkeletonModel, nowMs: number, newFrame: boolean): void {
    if (this.out.length !== model.localQuat.length) this.out = new Float32Array(model.localQuat.length);
    this.out.set(model.localQuat);
    const ctx: ModifierContext = { model, input: model.localQuat, output: this.out, nowMs, newFrame };
    for (const m of this.modifiers) m.apply(ctx);
  }
}
