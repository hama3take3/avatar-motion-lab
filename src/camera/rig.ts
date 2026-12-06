/**
 * Camera control state, independent of three.js and of the motion data.
 *
 * Conventions (scene space, Y up, right-handed, subject faces +Z):
 *   azimuth 0   = in front of the subject (camera on +Z looking back at the subject)
 *   azimuth 90  = the subject's RIGHT side (camera on -X)
 *   azimuth 180 = behind, 270 = the subject's LEFT side (+X)
 * Increasing azimuth moves the camera CLOCKWISE as seen from above.
 * Only the camera moves; the subject (body frame, motion modification) is never rotated.
 */
export type CameraMode = 'auto' | 'fixed' | 'manual';
export type OrbitDirection = 'cw' | 'ccw';

export const SPEED_RANGE = { min: 1, max: 60, step: 1 } as const;
export const DEFAULT_SPEED = 12; // deg/s -> 30 s per revolution
export const DISTANCE_RANGE = { min: 0.5, max: 10, step: 0.1 } as const;
export const ELEVATION_RANGE = { min: -10, max: 80, step: 1 } as const;
export const LOOKAT_RANGE = { min: 0, max: 2.5, step: 0.05 } as const;
export const DEFAULT_ELEVATION = 10;
/** longest frame step used for integration (a hidden tab must not make the camera jump wildly) */
export const MAX_DT = 0.25;

export const PRESETS: { id: string; label: string; deg: number }[] = [
  { id: 'front', label: 'Front', deg: 0 },
  { id: 'front-right', label: 'Front Right', deg: 45 },
  { id: 'right', label: 'Right', deg: 90 },
  { id: 'back-right', label: 'Back Right', deg: 135 },
  { id: 'back', label: 'Back', deg: 180 },
  { id: 'back-left', label: 'Back Left', deg: 225 },
  { id: 'left', label: 'Left', deg: 270 },
  { id: 'front-left', label: 'Front Left', deg: 315 },
];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** wrap into [0, 360) */
export const wrap360 = (d: number): number => ((d % 360) + 360) % 360;
/** signed shortest rotation from `from` to `to`, in (-180, 180] */
export function shortestDelta(from: number, to: number): number {
  const d = wrap360(to - from);
  return d > 180 ? d - 360 : d;
}
const smooth = (t: number) => t * t * (3 - 2 * t);

export interface CameraDefaults {
  distance: number;
  elevationDeg: number;
  lookAtHeight: number;
}

export interface RigSnapshot {
  mode: CameraMode; azimuthDeg: number; speedDegPerSec: number; direction: OrbitDirection; paused: boolean;
  distance: number; elevationDeg: number; lookAtHeight: number; centerX: number; centerZ: number;
  anim: { from: number; delta: number; t: number; dur: number } | null;
  /** epoch ms the state is valid for (null = never advanced) */
  t: number | null;
}

export interface CameraPose {
  pos: [number, number, number];
  target: [number, number, number];
}

export class CameraRig {
  mode: CameraMode = 'auto';
  /** current azimuth, always in [0, 360) */
  azimuthDeg = 0;
  speedDegPerSec = DEFAULT_SPEED;
  direction: OrbitDirection = 'cw';
  paused = false;
  distance = 3;
  elevationDeg = DEFAULT_ELEVATION;
  lookAtHeight = 0.9;
  /** orbit centre on the floor plane (scene X, Z). Fixed: never follows the pelvis. */
  centerX = 0;
  centerZ = 0;
  private defaults: CameraDefaults = { distance: 3, elevationDeg: DEFAULT_ELEVATION, lookAtHeight: 0.9 };
  private anim: { from: number; delta: number; t: number; dur: number } | null = null;
  private lastT: number | null = null;

  /** signed angular velocity (deg/s) of the azimuth; 0 when not orbiting */
  get angularVelocity(): number {
    if (this.mode !== 'auto' || this.paused) return 0;
    return (this.direction === 'cw' ? 1 : -1) * this.speedDegPerSec;
  }
  /** seconds for one full revolution at the current speed */
  get periodSec(): number {
    return 360 / this.speedDegPerSec;
  }
  get moving(): boolean {
    return this.anim !== null;
  }

  setSpeed(v: number): void {
    // only the rate changes; the azimuth is untouched, so the camera cannot jump
    this.speedDegPerSec = clamp(Math.round(v), SPEED_RANGE.min, SPEED_RANGE.max);
  }
  setDistance(v: number): void { this.distance = clamp(v, DISTANCE_RANGE.min, DISTANCE_RANGE.max); }
  setElevation(v: number): void { this.elevationDeg = clamp(v, ELEVATION_RANGE.min, ELEVATION_RANGE.max); }
  setLookAt(v: number): void { this.lookAtHeight = clamp(v, LOOKAT_RANGE.min, LOOKAT_RANGE.max); }

  /** Install framing defaults (computed from the body height / layout) and apply them. */
  setDefaults(d: CameraDefaults): void {
    this.defaults = { ...d };
    this.resetFraming();
  }
  /** Reset Camera: distance / elevation / look-at height back to the defaults. */
  resetFraming(): void {
    this.centerX = 0;
    this.centerZ = 0;
    this.setDistance(this.defaults.distance);
    this.setElevation(this.defaults.elevationDeg);
    this.setLookAt(this.defaults.lookAtHeight);
  }
  get defaultFraming(): CameraDefaults { return { ...this.defaults }; }

  /** Smoothly move to `deg` along the shortest path. */
  moveTo(deg: number): void {
    const delta = shortestDelta(this.azimuthDeg, deg);
    if (Math.abs(delta) < 1e-6) { this.anim = null; return; }
    // ~150 deg/s feel, bounded so short hops are not instantaneous and long ones not sluggish
    this.anim = { from: this.azimuthDeg, delta, t: 0, dur: clamp(Math.abs(delta) / 150, 0.35, 1.2) };
  }
  /** Jump (no animation) to the nearest equivalent of `deg`, e.g. while dragging the slider. */
  setAzimuth(deg: number): void {
    this.anim = null;
    this.azimuthDeg = wrap360(deg);
  }

  setMode(mode: CameraMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.anim = null; // the azimuth stays exactly where it is: no jump
  }

  togglePause(): void { this.paused = !this.paused; }

  /** Advance by dt seconds (frame-rate independent); a huge gap is clamped (hidden tab). */
  update(dtSec: number): void {
    this.step(clamp(dtSec, 0, MAX_DT));
  }

  /** Exact integration of dt seconds (no clamping): the result depends only on the elapsed time. */
  step(dtSec: number): void {
    let dt = Math.max(0, dtSec);
    if (this.anim) {
      const a = this.anim;
      const use = Math.min(dt, a.dur - a.t);
      a.t += use;
      dt -= use;
      this.azimuthDeg = wrap360(a.from + a.delta * smooth(a.t / a.dur));
      if (a.t >= a.dur - 1e-12) { this.azimuthDeg = wrap360(a.from + a.delta); this.anim = null; }
      else return;
    }
    const w = this.angularVelocity;
    if (w !== 0 && dt > 0) this.azimuthDeg = wrap360(this.azimuthDeg + w * dt);
  }

  /**
   * Advance to an absolute time (epoch ms). Two rigs that were restored from the same snapshot and
   * are advanced with advanceTo() show the same azimuth at the same time, whatever their frame rates.
   */
  advanceTo(tMs: number): void {
    if (this.lastT === null) { this.lastT = tMs; return; }
    if (tMs <= this.lastT) return;
    this.step((tMs - this.lastT) / 1000);
    this.lastT = tMs;
  }

  /** Complete state for another window (see restore). `t` = the time the state is valid for. */
  snapshot(): RigSnapshot {
    return {
      mode: this.mode, azimuthDeg: this.azimuthDeg, speedDegPerSec: this.speedDegPerSec, direction: this.direction,
      paused: this.paused, distance: this.distance, elevationDeg: this.elevationDeg, lookAtHeight: this.lookAtHeight,
      centerX: this.centerX, centerZ: this.centerZ, anim: this.anim ? { ...this.anim } : null, t: this.lastT,
    };
  }
  restore(s: RigSnapshot): void {
    this.mode = s.mode; this.azimuthDeg = wrap360(s.azimuthDeg); this.speedDegPerSec = s.speedDegPerSec;
    this.direction = s.direction; this.paused = s.paused; this.distance = s.distance;
    this.elevationDeg = s.elevationDeg; this.lookAtHeight = s.lookAtHeight; this.centerX = s.centerX; this.centerZ = s.centerZ;
    this.anim = s.anim ? { ...s.anim } : null;
    this.lastT = s.t;
  }

  /** Camera position and look-at point for the current state (`distance` overrides the radius, e.g. fit-to-window). */
  pose(distance: number = this.distance): CameraPose {
    const az = (this.azimuthDeg * Math.PI) / 180;
    const el = (this.elevationDeg * Math.PI) / 180;
    const horiz = distance * Math.cos(el);
    return {
      pos: [this.centerX - Math.sin(az) * horiz, this.lookAtHeight + distance * Math.sin(el), this.centerZ + Math.cos(az) * horiz],
      target: [this.centerX, this.lookAtHeight, this.centerZ],
    };
  }

  /**
   * Take over an arbitrary camera pose (e.g. after Manual / OrbitControls use, including panning) so
   * that switching to Auto / Fixed continues from exactly the current view.
   */
  adoptPose(pos: [number, number, number], target: [number, number, number]): void {
    this.anim = null;
    this.centerX = target[0];
    this.centerZ = target[2];
    this.lookAtHeight = clamp(target[1], LOOKAT_RANGE.min, LOOKAT_RANGE.max);
    const dx = pos[0] - this.centerX, dz = pos[2] - this.centerZ, dy = pos[1] - this.lookAtHeight;
    const horiz = Math.hypot(dx, dz);
    if (horiz > 1e-6) this.azimuthDeg = wrap360((Math.atan2(-dx, dz) * 180) / Math.PI);
    this.distance = clamp(Math.hypot(horiz, dy), DISTANCE_RANGE.min, DISTANCE_RANGE.max);
    this.elevationDeg = clamp((Math.atan2(dy, horiz) * 180) / Math.PI, ELEVATION_RANGE.min, ELEVATION_RANGE.max);
  }
}

/** Default framing so the whole body (and, in side-by-side, both bodies) fits the viewport. */
export function defaultFraming(bodyHeight: number, centerY: number, extraHalfWidth: number, vFovDeg: number, aspect: number): CameraDefaults {
  const vFov = (vFovDeg * Math.PI) / 180;
  const hFovHalf = Math.atan(Math.tan(vFov / 2) * aspect);
  const halfV = Math.max(bodyHeight, 0.5) * 0.65;
  const halfH = Math.max(halfV, 0.9 + extraHalfWidth);
  const dist = Math.max(halfV / Math.tan(vFov / 2), halfH / Math.tan(hFovHalf)) + 0.5;
  return { distance: clamp(dist, DISTANCE_RANGE.min, DISTANCE_RANGE.max), elevationDeg: DEFAULT_ELEVATION, lookAtHeight: clamp(centerY, LOOKAT_RANGE.min, LOOKAT_RANGE.max) };
}
