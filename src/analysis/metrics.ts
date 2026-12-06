import { type Q4, type V3, cross, dot, len, norm, qRotate, readQ, readV, sub, deg } from '../motion/math';
import { base, findJoint, resolveTrunkRig, trunkPitchRad, type TrunkRig } from '../motion/trunk';

/**
 * Body-motion metrics for analysis. Everything is computed from joint positions / segment
 * orientations (never from raw Euler angles), in the SCENE frame: right-handed, Y up (gravity
 * vertical), metres. Angles are in DEGREES. See README "分析用指標" for the definitions.
 *
 * Segment frames: with all local rotations = identity the skeleton is in its rest pose and every
 * segment frame is aligned with the pelvis frame (left / up / forward as derived by resolveTrunkRig).
 * The axes of a segment are therefore  axis_world = q_world(segment) * axis_pelvis_local.
 */
export const METRIC_NAMES = [
  'trunk_forward_lean_deg',
  'trunk_lean_rel_pelvis_deg',
  'pelvis_forward_tilt_deg',
  'left_elbow_flexion_deg', 'right_elbow_flexion_deg',
  'left_shoulder_flexion_deg', 'right_shoulder_flexion_deg',
  'left_shoulder_abduction_deg', 'right_shoulder_abduction_deg',
  'left_hip_flexion_deg', 'right_hip_flexion_deg',
  'left_hip_abduction_deg', 'right_hip_abduction_deg',
  'left_knee_flexion_deg', 'right_knee_flexion_deg',
] as const;
export type MetricName = (typeof METRIC_NAMES)[number];

interface Side { arm: number; foreArm: number; hand: number; upLeg: number; leg: number; foot: number }
export interface MetricRig {
  trunk: TrunkRig;
  left: Side;
  right: Side;
  /** top spine joint = the one whose orientation defines the upper trunk */
  topSpine: number;
  /** which metrics cannot be computed for this skeleton (joint names missing) */
  missing: string[];
}
export type MetricRigResult = { ok: true; rig: MetricRig } | { ok: false; error: string };

const sideNames = (s: 'left' | 'right') => ({
  arm: [`${s}arm`, `${s}upperarm`, `${s}shoulderjoint`],
  foreArm: [`${s}forearm`, `${s}lowerarm`],
  hand: [`${s}hand`],
  upLeg: [`${s}upleg`, `${s}upperleg`, `${s}thigh`],
  leg: [`${s}leg`, `${s}lowerleg`, `${s}shin`, `${s}calf`],
  foot: [`${s}foot`, `${s}ankle`],
});

export function resolveMetricRig(names: string[], parents: number[], usedPos: Float32Array): MetricRigResult {
  const t = resolveTrunkRig(names, parents, usedPos);
  if (!t.ok) return t;
  const missing: string[] = [];
  const side = (s: 'left' | 'right'): Side => {
    const c = sideNames(s);
    const out = {} as Side;
    (Object.keys(c) as (keyof Side)[]).forEach((k) => {
      out[k] = findJoint(names, c[k]);
      if (out[k] < 0) missing.push(`${s}_${k}`);
    });
    return out;
  };
  const left = side('left'), right = side('right');
  return { ok: true, rig: { trunk: t.rig, left, right, topSpine: t.rig.spine[t.rig.spine.length - 1], missing } };
}

const UP: V3 = [0, 1, 0];
const angleBetween = (a: V3, b: V3): number => {
  const d = dot(norm(a), norm(b));
  return Math.acos(Math.min(1, Math.max(-1, d)));
};
/** 180 deg - interior angle at `mid` between mid->a and mid->b (0 = fully extended, + = flexed) */
function flexion(p: Float32Array, a: number, mid: number, b: number): number {
  if (a < 0 || mid < 0 || b < 0) return NaN;
  const u = sub(readV(p, a), readV(p, mid)), v = sub(readV(p, b), readV(p, mid));
  if (len(u) < 1e-6 || len(v) < 1e-6) return NaN;
  return 180 - deg(angleBetween(u, v));
}
/** Direction of segment vector `d` in a frame (left, up, fwd): (flexion, abduction) in degrees. */
function elevation(d: V3, left: V3, up: V3, fwd: V3, isLeft: boolean): [number, number] {
  const n = len(d);
  if (n < 1e-6) return [NaN, NaN];
  const l = dot(d, left) / n, u = dot(d, up) / n, f = dot(d, fwd) / n;
  const sag = Math.hypot(f, u), fro = Math.hypot(l, u);
  // projection in the sagittal / frontal plane too short: the angle is undefined (empty cell)
  const flex = sag < 0.1 ? NaN : deg(Math.atan2(f, -u));
  const abd = fro < 0.1 ? NaN : deg(Math.atan2(isLeft ? l : -l, -u));
  return [flex, abd];
}

const rot = (q: Q4, v: V3): V3 => qRotate(q, v);

/**
 * Compute all metrics of one pose.
 * @param pos  scene-frame world positions (3/joint)
 * @param quat scene-frame world orientations (4/joint)
 * @param localQuat local rotations (4/joint) - only used for the exact "pelvis-relative" trunk pitch
 * @param out  receives METRIC_NAMES.length values (NaN = not computable)
 */
export function computeMetrics(r: MetricRig, pos: Float32Array, quat: Float32Array, localQuat: Float32Array, out: number[]): void {
  out.length = METRIC_NAMES.length;
  out.fill(NaN);
  const t = r.trunk;
  const qPelvis = readQ(quat, t.pelvis), qTop = readQ(quat, r.topSpine);

  // heading: horizontal forward direction of the pelvis (from its left axis), for sagittal projection
  const leftW = rot(qPelvis, t.leftP);
  const lh = norm([leftW[0], 0, leftW[2]]);
  const fwdH = norm(cross(lh, UP));
  const pitch = (v: V3) => deg(Math.atan2(dot(v, fwdH), dot(v, UP)));

  out[0] = pitch(rot(qTop, t.upP));                 // trunk_forward_lean_deg (vs gravity vertical)
  out[1] = deg(trunkPitchRad(t, localQuat));        // trunk_lean_rel_pelvis_deg (== the modifier's angle)
  out[2] = pitch(rot(qPelvis, t.upP));              // pelvis_forward_tilt_deg

  out[3] = flexion(pos, r.left.arm, r.left.foreArm, r.left.hand);
  out[4] = flexion(pos, r.right.arm, r.right.foreArm, r.right.hand);

  // shoulders: upper-arm direction (shoulder -> elbow) in the upper-trunk frame
  const tl = rot(qTop, t.leftP), tu = rot(qTop, t.upP), tf = rot(qTop, t.fwdP);
  const shoulder = (s: Side, isLeft: boolean, iF: number, iA: number) => {
    if (s.arm < 0 || s.foreArm < 0) return;
    const [f, a] = elevation(sub(readV(pos, s.foreArm), readV(pos, s.arm)), tl, tu, tf, isLeft);
    out[iF] = f; out[iA] = a;
  };
  shoulder(r.left, true, 5, 7);
  shoulder(r.right, false, 6, 8);

  // hips: thigh direction (hip -> knee) in the pelvis frame
  const pl = leftW, pu = rot(qPelvis, t.upP), pf = rot(qPelvis, t.fwdP);
  const hip = (s: Side, isLeft: boolean, iF: number, iA: number) => {
    if (s.upLeg < 0 || s.leg < 0) return;
    const [f, a] = elevation(sub(readV(pos, s.leg), readV(pos, s.upLeg)), pl, pu, pf, isLeft);
    out[iF] = f; out[iA] = a;
  };
  hip(r.left, true, 9, 11);
  hip(r.right, false, 10, 12);

  out[13] = flexion(pos, r.left.upLeg, r.left.leg, r.left.foot);
  out[14] = flexion(pos, r.right.upLeg, r.right.leg, r.right.foot);
}

export { base as jointBaseName };
