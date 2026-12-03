export type V3 = [number, number, number];
export type Q4 = [number, number, number, number]; // x, y, z, w

export const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
export const norm = (a: V3): V3 => {
  const l = len(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
};
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];

export const Q_IDENTITY: Q4 = [0, 0, 0, 1];
export const qmul = (a: Q4, b: Q4): Q4 => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
export const qconj = (q: Q4): Q4 => [-q[0], -q[1], -q[2], q[3]];

/** Rotation by `angle` (rad, right-hand rule) about a unit `axis`. */
export function qFromAxisAngle(axis: V3, angle: number): Q4 {
  const s = Math.sin(angle / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
}

/** Rotate vector v by unit quaternion q. */
export function qRotate(q: Q4, v: V3): V3 {
  const u: V3 = [q[0], q[1], q[2]];
  const t = scale(cross(u, v), 2);
  const c = cross(u, t);
  return [v[0] + q[3] * t[0] + c[0], v[1] + q[3] * t[1] + c[1], v[2] + q[3] * t[2] + c[2]];
}

export const readQ = (a: Float32Array, i: number): Q4 => [a[4 * i], a[4 * i + 1], a[4 * i + 2], a[4 * i + 3]];
export const writeQ = (a: Float32Array, i: number, q: Q4): void => {
  a[4 * i] = q[0]; a[4 * i + 1] = q[1]; a[4 * i + 2] = q[2]; a[4 * i + 3] = q[3];
};
export const readV = (a: Float32Array, i: number): V3 => [a[3 * i], a[3 * i + 1], a[3 * i + 2]];
export const deg = (rad: number): number => (rad * 180) / Math.PI;
export const rad = (d: number): number => (d * Math.PI) / 180;
