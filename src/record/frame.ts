import { type MetricRig, computeMetrics, METRIC_NAMES } from '../analysis/metrics';
import { type Q4, qmul as qmulT } from '../motion/math';
import { type CoordSettings, subjectQuaternion } from '../skeleton/coords';
import type { SkeletonModel } from '../skeleton/SkeletonModel';
import type { PoseArrays } from './types';

/**
 * Re-express the model's world pose in the SCENE frame (what the viewer shows): the configured
 * up-axis fix and yaw correction are applied, so recorded coordinates are always Y up, right-handed,
 * metres, regardless of the incoming stream conventions. Local rotations are left as they are.
 */
export class PoseConverter {
  readonly origPos: Float32Array;
  readonly origQuat: Float32Array;
  readonly modPos: Float32Array;
  readonly modQuat: Float32Array;
  readonly origMetrics: number[] = new Array(METRIC_NAMES.length).fill(NaN);
  readonly modMetrics: number[] = new Array(METRIC_NAMES.length).fill(NaN);
  readonly modDelta: Float32Array;

  constructor(readonly n: number) {
    this.origPos = new Float32Array(3 * n); this.origQuat = new Float32Array(4 * n);
    this.modPos = new Float32Array(3 * n); this.modQuat = new Float32Array(4 * n);
    this.modDelta = new Float32Array(n);
  }

  private convert(qs: Q4, identity: boolean, srcPos: Float32Array, srcQuat: Float32Array, outPos: Float32Array, outQuat: Float32Array): void {
    if (identity) { outPos.set(srcPos); outQuat.set(srcQuat); return; }
    const [x, y, z, w] = qs;
    for (let i = 0; i < this.n; i++) {
      const vx = srcPos[3 * i], vy = srcPos[3 * i + 1], vz = srcPos[3 * i + 2];
      const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx);
      outPos[3 * i] = vx + w * tx + (y * tz - z * ty);
      outPos[3 * i + 1] = vy + w * ty + (z * tx - x * tz);
      outPos[3 * i + 2] = vz + w * tz + (x * ty - y * tx);
      const q = qmulT(qs, [srcQuat[4 * i], srcQuat[4 * i + 1], srcQuat[4 * i + 2], srcQuat[4 * i + 3]]);
      outQuat.set(q, 4 * i);
    }
  }

  /** Fill the scene-frame poses, metrics and per-joint modification deltas for the current frame. */
  update(model: SkeletonModel, modifiedLocalQuat: Float32Array, coords: CoordSettings, rig: MetricRig | null): void {
    const qs = subjectQuaternion(coords) as Q4;
    const identity = Math.abs(qs[3]) > 1 - 1e-12;
    this.convert(qs, identity, model.worldPos, model.worldQuat, this.origPos, this.origQuat);
    this.convert(qs, identity, model.modifiedPos, model.modifiedQuat, this.modPos, this.modQuat);
    if (rig) {
      computeMetrics(rig, this.origPos, this.origQuat, model.localQuat, this.origMetrics);
      computeMetrics(rig, this.modPos, this.modQuat, modifiedLocalQuat, this.modMetrics);
    } else {
      this.origMetrics.fill(NaN); this.modMetrics.fill(NaN);
    }
    for (let i = 0; i < this.n; i++) {
      const a = model.localQuat, b = modifiedLocalQuat;
      const d = Math.abs(a[4 * i] * b[4 * i] + a[4 * i + 1] * b[4 * i + 1] + a[4 * i + 2] * b[4 * i + 2] + a[4 * i + 3] * b[4 * i + 3]);
      this.modDelta[i] = (2 * Math.acos(Math.min(1, d)) * 180) / Math.PI;
    }
  }

  original(model: SkeletonModel): PoseArrays {
    return { pos: this.origPos, localQuat: model.localQuat, worldQuat: this.origQuat, metrics: this.origMetrics };
  }
  modified(modifiedLocalQuat: Float32Array): PoseArrays {
    return { pos: this.modPos, localQuat: modifiedLocalQuat, worldQuat: this.modQuat, metrics: this.modMetrics };
  }
}
