import { type Q4, type V3, Q_IDENTITY, cross, dot, norm, qFromAxisAngle, qconj, qmul, qRotate, readQ, readV, sub, writeQ } from './math';

/**
 * Body-frame definition used for the trunk lean (no camera / world axes involved).
 *
 * All vectors live in the PELVIS-LOCAL frame (the root joint's frame):
 *   left  = from right hip to left hip  (subject's left)
 *   up    = pelvis -> first spine joint, made orthogonal to `left`
 *   fwd   = left x up                   (forward; right-handed model space)
 * A rotation by +theta about `left` tips `up` towards `fwd` = forward lean (+).
 * (Rotating u about unit l by theta gives u*cos + (l x u)*sin and l x up = fwd.)
 */
export interface TrunkRig {
  pelvis: number;
  /** consecutive joints above the pelvis up to (excluding) the neck, e.g. Spine, Spine1, Spine2 */
  spine: number[];
  /** the joint that closes the trunk (Neck) */
  neck: number;
  leftP: V3;
  upP: V3;
  fwdP: V3;
  names: { pelvis: string; leftHip: string; rightHip: string; spine: string[]; neck: string };
}

export type RigResult = { ok: true; rig: TrunkRig } | { ok: false; error: string };

export const base = (n: string) => n.slice(n.lastIndexOf(':') + 1).toLowerCase(); // strips "mixamorig:" style prefixes
const LEFT_HIP = ['leftupleg', 'leftupperleg', 'leftthigh', 'lthigh'];
const RIGHT_HIP = ['rightupleg', 'rightupperleg', 'rightthigh', 'rthigh'];
const NECK = ['neck', 'head'];

export const findJoint = (names: string[], candidates: string[]): number => {
  for (const c of candidates) {
    const i = names.findIndex((n) => base(n) === c);
    if (i >= 0) return i;
  }
  return -1;
};

/** Resolve the trunk rig from joint names/hierarchy and the offsets currently used by FK. */
export function resolveTrunkRig(names: string[], parents: number[], usedPos: Float32Array): RigResult {
  const pelvis = parents.indexOf(-1);
  if (pelvis < 0) return { ok: false, error: 'no root joint' };
  const lh = findJoint(names, LEFT_HIP), rh = findJoint(names, RIGHT_HIP);
  if (lh < 0 || rh < 0) return { ok: false, error: 'hip joints (LeftUpLeg / RightUpLeg) not found' };
  if (parents[lh] !== pelvis || parents[rh] !== pelvis) return { ok: false, error: 'hip joints are not children of the pelvis' };
  const neck = findJoint(names, NECK);
  if (neck < 0) return { ok: false, error: 'Neck joint not found' };
  // chain neck -> ... -> pelvis (exclusive)
  const path: number[] = [];
  for (let j = neck; j >= 0 && j !== pelvis; j = parents[j]) path.unshift(j);
  const spine = path.slice(0, -1); // everything below the neck
  if (spine.length === 0) return { ok: false, error: 'no spine joints between pelvis and neck' };
  if (parents[spine[0]] !== pelvis) return { ok: false, error: 'spine chain does not start at the pelvis' };

  const left = norm(sub(readV(usedPos, lh), readV(usedPos, rh)));
  let up = readV(usedPos, spine[0]);
  const proj = dot(up, left);
  up = norm([up[0] - proj * left[0], up[1] - proj * left[1], up[2] - proj * left[2]]);
  if (dot(left, left) < 0.5 || dot(up, up) < 0.5) {
    return { ok: false, error: 'degenerate hip/spine offsets (bone offsets unavailable?)' };
  }
  const fwd = norm(cross(left, up));
  return {
    ok: true,
    rig: {
      pelvis, spine, neck, leftP: left, upP: up, fwdP: fwd,
      names: { pelvis: names[pelvis], leftHip: names[lh], rightHip: names[rh], spine: spine.map((i) => names[i]), neck: names[neck] },
    },
  };
}

/**
 * Trunk pitch (rad, + = forward) of the top spine joint relative to the pelvis, measured on the
 * given local quaternions. A rotation by d about the body's left axis changes it by exactly d.
 */
export function trunkPitchRad(rig: TrunkRig, localQuat: Float32Array): number {
  let r: Q4 = Q_IDENTITY;
  for (const j of rig.spine) r = qmul(r, readQ(localQuat, j));
  const v = qRotate(r, rig.upP);
  return Math.atan2(dot(v, rig.fwdP), dot(v, rig.upP));
}

/**
 * Rotate the spine joints of `buf` IN PLACE by `deltaRad` in total (distributed equally) about the
 * pelvis' left axis. Works on whatever rotations `buf` currently holds, so it composes with other
 * modifiers that ran before it.
 */
export function applyTrunkLeanInPlace(rig: TrunkRig, buf: Float32Array, deltaRad: number): void {
  if (deltaRad === 0) return;
  const per = deltaRad / rig.spine.length;
  let r: Q4 = Q_IDENTITY; // orientation of the current parent frame relative to the pelvis
  for (const j of rig.spine) {
    const axisLocal = qRotate(qconj(r), rig.leftP); // same body axis expressed in the parent's frame
    const q = qmul(qFromAxisAngle(axisLocal, per), readQ(buf, j));
    writeQ(buf, j, q);
    r = qmul(r, q);
  }
}

/** Copy `input` into `out` and apply the lean there. `input` is never modified. */
export function applyTrunkLean(rig: TrunkRig, input: Float32Array, out: Float32Array, deltaRad: number): void {
  out.set(input);
  applyTrunkLeanInPlace(rig, out, deltaRad);
}
