import { type CoordSettings, toRightHanded, unitScale } from './coords';

export interface ApplyOptions {
  coords: CoordSettings;
  /** Pin the pelvis (root) horizontal position; keep its height. */
  rootLock: boolean;
  /** Use fixed bone offsets (SDK rest pose or first frame) instead of per-frame local positions. */
  lockBoneLengths: boolean;
}

export type RestSource = 'bvh-file' | 'sdk-default' | 'first-frame' | 'none';

/**
 * Pure skeleton math. Keeps no three.js objects so it is testable in Node.
 * Input: local position/rotation per joint (parents precede children).
 * Output: world position (metres) / orientation in the scene's *subject* space
 * (right-handed, before the subject group's yaw / up-axis rotation).
 */
export class SkeletonModel {
  readonly n: number;
  readonly worldPos: Float32Array;
  readonly worldQuat: Float32Array;
  /** converted local transform actually used (metres) */
  readonly localPos: Float32Array;
  readonly localQuat: Float32Array;
  private rest: Float32Array | null = null;
  restSource: RestSource = 'none';
  /** max |stream bone length - rest bone length| in metres over the last frame */
  boneLengthDrift = 0;
  /** true when non-root bones from the stream are all (almost) zero length */
  degenerateOffsets = false;
  private tmpP = [0, 0, 0];
  private tmpQ = [0, 0, 0, 1];
  private restCoords: CoordSettings | null = null;
  private sdkRestRaw: Float32Array | null;
  private externalSource: RestSource = 'sdk-default';

  constructor(readonly names: string[], readonly parents: number[], sdkRest: Float32Array | null = null) {
    this.n = names.length;
    this.worldPos = new Float32Array(3 * this.n);
    this.worldQuat = new Float32Array(4 * this.n);
    this.localPos = new Float32Array(3 * this.n);
    this.localQuat = new Float32Array(4 * this.n);
    this.sdkRestRaw = sdkRest;
  }

  /** Forget the captured rest offsets (re-captured from the next frame). */
  resetRest(): void {
    this.rest = null;
    this.restSource = 'none';
    this.restCoords = null;
  }

  /** Provide rest offsets (SDK units, stream coordinate system) from outside, e.g. a BVH file. */
  setRestOffsets(raw: Float32Array | null, source: Exclude<RestSource, 'first-frame' | 'none'>): void {
    this.sdkRestRaw = raw;
    this.externalSource = source;
    this.resetRest();
  }

  jointIndex(name: string): number {
    return this.names.indexOf(name);
  }

  applyFrame(pos: Float32Array, rot: Float32Array, o: ApplyOptions): void {
    if (pos.length !== 3 * this.n || rot.length !== 4 * this.n) {
      throw new Error(`frame has ${pos.length / 3} joints, skeleton has ${this.n}`);
    }
    const s = unitScale(o.coords.unit);
    const { tmpP: p, tmpQ: q } = this;
    // 1) convert every local transform to right-handed metres, normalise quaternions
    for (let i = 0; i < this.n; i++) {
      toRightHanded(o.coords, pos[3 * i], pos[3 * i + 1], pos[3 * i + 2],
        rot[4 * i], rot[4 * i + 1], rot[4 * i + 2], rot[4 * i + 3], { p, q });
      const len = Math.hypot(q[0], q[1], q[2], q[3]);
      const inv = len > 1e-9 ? 1 / len : 0;
      this.localPos[3 * i] = p[0] * s; this.localPos[3 * i + 1] = p[1] * s; this.localPos[3 * i + 2] = p[2] * s;
      if (inv === 0) { q[0] = q[1] = q[2] = 0; q[3] = 1; } else { q[0] *= inv; q[1] *= inv; q[2] *= inv; q[3] *= inv; }
      this.localQuat.set(q, 4 * i);
    }
    // 2) capture rest offsets (SDK default if usable, else this frame); recapture if coords change
    if (this.rest && this.restCoords && !sameCoords(this.restCoords, o.coords)) this.rest = null;
    if (this.rest && this.restSource === 'first-frame' && this.degenerateOffsets) this.rest = null;
    if (!this.rest) this.captureRest(o.coords, s);
    // 3) bone length statistics (stream vs rest)
    let drift = 0, maxStreamLen = 0;
    for (let i = 0; i < this.n; i++) {
      if (this.parents[i] < 0) continue;
      const sl = Math.hypot(this.localPos[3 * i], this.localPos[3 * i + 1], this.localPos[3 * i + 2]);
      maxStreamLen = Math.max(maxStreamLen, sl);
      if (this.rest) {
        const rl = Math.hypot(this.rest[3 * i], this.rest[3 * i + 1], this.rest[3 * i + 2]);
        drift = Math.max(drift, Math.abs(sl - rl));
      }
    }
    this.boneLengthDrift = drift;
    this.degenerateOffsets = this.n > 1 && maxStreamLen < 1e-6;
    // 4) forward kinematics
    const up = o.coords.upAxis === 'y' ? 1 : 2;
    for (let i = 0; i < this.n; i++) {
      const par = this.parents[i];
      let lx = this.localPos[3 * i], ly = this.localPos[3 * i + 1], lz = this.localPos[3 * i + 2];
      if (par >= 0 && (o.lockBoneLengths || this.degenerateOffsets) && this.rest) {
        lx = this.rest[3 * i]; ly = this.rest[3 * i + 1]; lz = this.rest[3 * i + 2];
      }
      if (par < 0) {
        if (o.rootLock) { // zero the two horizontal components (relative to the up axis)
          lx = 0; // X is horizontal for both Y-up and Z-up
          if (up !== 1) ly = 0;
          if (up !== 2) lz = 0;
        }
        this.worldPos[3 * i] = lx; this.worldPos[3 * i + 1] = ly; this.worldPos[3 * i + 2] = lz;
        this.worldQuat.set(this.localQuat.subarray(4 * i, 4 * i + 4), 4 * i);
      } else {
        const px = this.worldQuat[4 * par], py = this.worldQuat[4 * par + 1];
        const pz = this.worldQuat[4 * par + 2], pw = this.worldQuat[4 * par + 3];
        // rotate local offset by parent's world quaternion: v' = v + 2w(u×v) + 2u×(u×v)
        const tx = 2 * (py * lz - pz * ly), ty = 2 * (pz * lx - px * lz), tz = 2 * (px * ly - py * lx);
        this.worldPos[3 * i] = this.worldPos[3 * par] + lx + pw * tx + (py * tz - pz * ty);
        this.worldPos[3 * i + 1] = this.worldPos[3 * par + 1] + ly + pw * ty + (pz * tx - px * tz);
        this.worldPos[3 * i + 2] = this.worldPos[3 * par + 2] + lz + pw * tz + (px * ty - py * tx);
        const a = this.worldQuat.subarray(4 * par, 4 * par + 4), b = this.localQuat.subarray(4 * i, 4 * i + 4);
        const w = 4 * i;
        this.worldQuat[w] = a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1];
        this.worldQuat[w + 1] = a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0];
        this.worldQuat[w + 2] = a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3];
        this.worldQuat[w + 3] = a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2];
      }
    }
  }

  /** Extent along the up axis (scene Y up when upAxis is 'y' - this is subject space). */
  extent(upAxis: 'y' | 'z'): { min: number; max: number } {
    const k = upAxis === 'y' ? 1 : 2;
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < this.n; i++) {
      const v = this.worldPos[3 * i + k];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return { min, max };
  }

  private captureRest(c: CoordSettings, s: number): void {
    const out = { p: [0, 0, 0], q: [0, 0, 0, 1] };
    const sdk = this.sdkRestRaw;
    let usable = false;
    if (sdk && sdk.length === 3 * this.n) {
      const r = new Float32Array(3 * this.n);
      let maxLen = 0;
      for (let i = 0; i < this.n; i++) {
        toRightHanded(c, sdk[3 * i], sdk[3 * i + 1], sdk[3 * i + 2], 0, 0, 0, 1, out);
        r[3 * i] = out.p[0] * s; r[3 * i + 1] = out.p[1] * s; r[3 * i + 2] = out.p[2] * s;
        if (this.parents[i] >= 0) maxLen = Math.max(maxLen, Math.hypot(r[3 * i], r[3 * i + 1], r[3 * i + 2]));
      }
      if (maxLen > 1e-6) { this.rest = r; this.restSource = this.externalSource; usable = true; }
    }
    if (!usable) {
      this.rest = Float32Array.from(this.localPos);
      this.restSource = 'first-frame';
    }
    this.restCoords = { ...c };
  }
}

const sameCoords = (a: CoordSettings, b: CoordSettings): boolean =>
  a.upAxis === b.upAxis && a.handedness === b.handedness && a.unit === b.unit && a.yawDeg === b.yawDeg;
