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
  /** world pose of the ORIGINAL (measured) motion */
  readonly worldPos: Float32Array;
  readonly worldQuat: Float32Array;
  /** world pose of the MODIFIED motion (filled by solve(); same root/offsets, other rotations) */
  readonly modifiedPos: Float32Array;
  readonly modifiedQuat: Float32Array;
  /** local offsets used for forward kinematics (rest or stream, root lock applied); metres */
  readonly usedPos: Float32Array;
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
    this.modifiedPos = new Float32Array(3 * this.n);
    this.modifiedQuat = new Float32Array(4 * this.n);
    this.usedPos = new Float32Array(3 * this.n);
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

  /** Convenience: prepare + solve the original pose. */
  applyFrame(pos: Float32Array, rot: Float32Array, o: ApplyOptions): void {
    this.prepare(pos, rot, o);
    this.solve(this.localQuat, this.worldPos, this.worldQuat);
  }

  /**
   * Convert the incoming frame (coordinates, units, quaternion normalisation), maintain the
   * rest offsets / bone statistics and build `usedPos`. Does NOT run forward kinematics.
   */
  prepare(pos: Float32Array, rot: Float32Array, o: ApplyOptions): void {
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
    // 4) offsets used by FK: rest offsets when locked/degenerate, root lock on the pelvis
    const up = o.coords.upAxis === 'y' ? 1 : 2;
    for (let i = 0; i < this.n; i++) {
      const par = this.parents[i];
      let lx = this.localPos[3 * i], ly = this.localPos[3 * i + 1], lz = this.localPos[3 * i + 2];
      if (par >= 0 && (o.lockBoneLengths || this.degenerateOffsets) && this.rest) {
        lx = this.rest[3 * i]; ly = this.rest[3 * i + 1]; lz = this.rest[3 * i + 2];
      }
      if (par < 0 && o.rootLock) { // zero the two horizontal components (relative to the up axis)
        lx = 0; // X is horizontal for both Y-up and Z-up
        if (up !== 1) ly = 0;
        if (up !== 2) lz = 0;
      }
      this.usedPos[3 * i] = lx; this.usedPos[3 * i + 1] = ly; this.usedPos[3 * i + 2] = lz;
    }
  }

  /**
   * Forward kinematics: world pose for the given LOCAL quaternions (4 per joint) using `usedPos`.
   * Pass `localQuat` (original) or a modified copy; the output arrays decide which pose is filled.
   */
  solve(localQuat: Float32Array, outPos: Float32Array, outQuat: Float32Array): void {
    for (let i = 0; i < this.n; i++) {
      const par = this.parents[i];
      const lx = this.usedPos[3 * i], ly = this.usedPos[3 * i + 1], lz = this.usedPos[3 * i + 2];
      if (par < 0) {
        outPos[3 * i] = lx; outPos[3 * i + 1] = ly; outPos[3 * i + 2] = lz;
        for (let k = 0; k < 4; k++) outQuat[4 * i + k] = localQuat[4 * i + k];
      } else {
        const px = outQuat[4 * par], py = outQuat[4 * par + 1];
        const pz = outQuat[4 * par + 2], pw = outQuat[4 * par + 3];
        // rotate local offset by parent's world quaternion: v' = v + 2w(u×v) + 2u×(u×v)
        const tx = 2 * (py * lz - pz * ly), ty = 2 * (pz * lx - px * lz), tz = 2 * (px * ly - py * lx);
        outPos[3 * i] = outPos[3 * par] + lx + pw * tx + (py * tz - pz * ty);
        outPos[3 * i + 1] = outPos[3 * par + 1] + ly + pw * ty + (pz * tx - px * tz);
        outPos[3 * i + 2] = outPos[3 * par + 2] + lz + pw * tz + (px * ty - py * tx);
        const bx = localQuat[4 * i], by = localQuat[4 * i + 1], bz = localQuat[4 * i + 2], bw = localQuat[4 * i + 3];
        const w = 4 * i;
        outQuat[w] = pw * bx + px * bw + py * bz - pz * by;
        outQuat[w + 1] = pw * by - px * bz + py * bw + pz * bx;
        outQuat[w + 2] = pw * bz + px * by - py * bx + pz * bw;
        outQuat[w + 3] = pw * bw - px * bx - py * by - pz * bz;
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
