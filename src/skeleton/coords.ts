/**
 * Coordinate conventions of the INCOMING data.
 *
 * Axis Studio's/MocapApi's default axes, handedness and units could NOT be confirmed from
 * official documentation (see docs/RESEARCH.md), so they are explicit settings, not
 * hard-coded assumptions. Defaults (Y up, right-handed, cm) are the most common BVH
 * convention and MUST be verified on real hardware with the procedure in the README.
 *
 * The scene itself is always Y up, right-handed, metres.
 */
export interface CoordSettings {
  upAxis: 'y' | 'z';
  handedness: 'right' | 'left';
  /** extra rotation about the scene's Y axis (degrees) to make the subject face +Z */
  yawDeg: number;
  unit: 'cm' | 'm';
}

export const DEFAULT_COORDS: CoordSettings = { upAxis: 'y', handedness: 'right', yawDeg: 0, unit: 'cm' };

export const unitScale = (u: CoordSettings['unit']): number => (u === 'cm' ? 0.01 : 1);

/**
 * Convert one local transform to a right-handed frame (in place on the output arrays).
 * Left-handed -> right-handed uses a mirror about X:
 *   position (x,y,z) -> (-x,y,z); quaternion (x,y,z,w) -> (x,-y,-z,w)
 * (rotation axes are pseudovectors, so the two components orthogonal to the mirror flip.)
 */
export function toRightHanded(
  c: CoordSettings, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number,
  out: { p: number[]; q: number[] },
): void {
  if (c.handedness === 'left') {
    out.p[0] = -px; out.p[1] = py; out.p[2] = pz;
    out.q[0] = qx; out.q[1] = -qy; out.q[2] = -qz; out.q[3] = qw;
  } else {
    out.p[0] = px; out.p[1] = py; out.p[2] = pz;
    out.q[0] = qx; out.q[1] = qy; out.q[2] = qz; out.q[3] = qw;
  }
}

/** Orientation of the subject group in the scene: yaw (about Y) after "Z-up -> Y-up". Returns [x,y,z,w]. */
export function subjectQuaternion(c: CoordSettings): [number, number, number, number] {
  const yaw = (c.yawDeg * Math.PI) / 180;
  const sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2);
  // Ry(yaw)
  let q: [number, number, number, number] = [0, sy, 0, cy];
  if (c.upAxis === 'z') {
    const a = -Math.PI / 4; // Rx(-90deg): maps +Z onto +Y
    const rx: [number, number, number, number] = [Math.sin(a), 0, 0, Math.cos(a)];
    q = qmul(q, rx);
  }
  return q;
}

export function qmul(a: ArrayLike<number>, b: ArrayLike<number>): [number, number, number, number] {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}
