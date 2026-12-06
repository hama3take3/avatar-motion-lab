import { describe, expect, it } from 'vitest';
import { METRIC_NAMES, computeMetrics, resolveMetricRig } from '../src/analysis/metrics';
import { qFromAxisAngle, qmul, type Q4 } from '../src/motion/math';
import { MotionPipeline } from '../src/motion/pipeline';
import { DEFAULT_COORDS } from '../src/skeleton/coords';
import { SkeletonModel } from '../src/skeleton/SkeletonModel';

// T-pose, facing +Z, subject's left = +X, metres.
const NAMES = ['Hips', 'RightUpLeg', 'RightLeg', 'RightFoot', 'LeftUpLeg', 'LeftLeg', 'LeftFoot',
  'Spine', 'Spine1', 'Spine2', 'Neck', 'Head', 'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand',
  'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand'];
const PARENTS = [-1, 0, 1, 2, 0, 4, 5, 0, 7, 8, 9, 10, 9, 12, 13, 14, 9, 16, 17, 18];
const OFF: Record<string, [number, number, number]> = {
  Hips: [0, 1, 0], RightUpLeg: [-0.1, 0, 0], RightLeg: [0, -0.45, 0], RightFoot: [0, -0.45, 0],
  LeftUpLeg: [0.1, 0, 0], LeftLeg: [0, -0.45, 0], LeftFoot: [0, -0.45, 0],
  Spine: [0, 0.1, 0], Spine1: [0, 0.15, 0], Spine2: [0, 0.15, 0], Neck: [0, 0.2, 0], Head: [0, 0.1, 0],
  LeftShoulder: [0.05, 0.1, 0], LeftArm: [0.1, 0, 0], LeftForeArm: [0.28, 0, 0], LeftHand: [0.25, 0, 0],
  RightShoulder: [-0.05, 0.1, 0], RightArm: [-0.1, 0, 0], RightForeArm: [-0.28, 0, 0], RightHand: [-0.25, 0, 0],
};
const OPTS = { coords: { ...DEFAULT_COORDS, unit: 'm' as const }, rootLock: false, lockBoneLengths: false };
const ix = (n: string) => NAMES.indexOf(n);
const rx = (d: number): Q4 => qFromAxisAngle([1, 0, 0], (d * Math.PI) / 180);
const ry = (d: number): Q4 => qFromAxisAngle([0, 1, 0], (d * Math.PI) / 180);
const rz = (d: number): Q4 => qFromAxisAngle([0, 0, 1], (d * Math.PI) / 180);

function pose(overrides: Record<string, Q4> = {}) {
  const rot = new Float32Array(4 * NAMES.length);
  NAMES.forEach((n, i) => rot.set(overrides[n] ?? [0, 0, 0, 1], 4 * i));
  const pos = new Float32Array(NAMES.flatMap((n) => OFF[n]));
  const m = new SkeletonModel(NAMES, PARENTS);
  m.prepare(pos, rot, OPTS);
  m.solve(m.localQuat, m.worldPos, m.worldQuat);
  return m;
}
function metrics(overrides: Record<string, Q4> = {}, modifiedLocal?: Float32Array) {
  const m = pose(overrides);
  const r = resolveMetricRig(m.names, m.parents, m.usedPos);
  if (!r.ok) throw new Error(r.error);
  const out: number[] = [];
  computeMetrics(r.rig, m.worldPos, m.worldQuat, modifiedLocal ?? m.localQuat, out);
  const o: Record<string, number> = {};
  METRIC_NAMES.forEach((k, i) => { o[k] = out[i]; });
  return { o, m, rig: r.rig };
}
const hang = (side: 'Left' | 'Right') => (side === 'Left' ? rz(-90) : rz(90)); // arm pointing straight down

describe('anatomical metrics', () => {
  it('upright T-pose: trunk, pelvis, knees, elbows, hips all ~0; arms abducted 90', () => {
    const { o } = metrics();
    for (const k of ['trunk_forward_lean_deg', 'trunk_lean_rel_pelvis_deg', 'pelvis_forward_tilt_deg', 'left_elbow_flexion_deg', 'right_elbow_flexion_deg',
      'left_knee_flexion_deg', 'right_knee_flexion_deg', 'left_hip_flexion_deg', 'right_hip_flexion_deg', 'left_hip_abduction_deg', 'right_hip_abduction_deg']) {
      expect(o[k], k).toBeCloseTo(0, 4);
    }
    expect(o.left_shoulder_abduction_deg).toBeCloseTo(90, 4);
    expect(o.right_shoulder_abduction_deg).toBeCloseTo(90, 4);
    expect(Number.isNaN(o.left_shoulder_flexion_deg)).toBe(true); // arm horizontal sideways: flexion is undefined
  });

  it('elbow flexion = 180 - interior angle (0 extended, + flexed)', () => {
    const { o } = metrics({ LeftForeArm: rz(90), RightForeArm: rz(-60) });
    expect(o.left_elbow_flexion_deg).toBeCloseTo(90, 3);
    expect(o.right_elbow_flexion_deg).toBeCloseTo(60, 3);
  });

  it('knee flexion: shin swings backwards', () => {
    const { o } = metrics({ LeftLeg: rx(60), RightLeg: rx(30) });
    expect(o.left_knee_flexion_deg).toBeCloseTo(60, 3);
    expect(o.right_knee_flexion_deg).toBeCloseTo(30, 3);
  });

  it('hip flexion (+ thigh forward) and abduction (+ away from the midline), relative to the pelvis', () => {
    const f = metrics({ LeftUpLeg: rx(-35) }).o; // thigh forward
    expect(f.left_hip_flexion_deg).toBeCloseTo(35, 3);
    expect(f.left_hip_abduction_deg).toBeCloseTo(0, 3);
    const e = metrics({ RightUpLeg: rx(20) }).o; // thigh backward = extension
    expect(e.right_hip_flexion_deg).toBeCloseTo(-20, 3);
    const a = metrics({ LeftUpLeg: rz(25), RightUpLeg: rz(-25) }).o; // both legs out sideways
    expect(a.left_hip_abduction_deg).toBeCloseTo(25, 3);
    expect(a.right_hip_abduction_deg).toBeCloseTo(25, 3);
  });

  it('shoulder flexion / abduction in the upper-trunk frame', () => {
    const down = metrics({ LeftArm: hang('Left'), RightArm: hang('Right') }).o;
    expect(down.left_shoulder_flexion_deg).toBeCloseTo(0, 3);
    expect(down.left_shoulder_abduction_deg).toBeCloseTo(0, 3);
    const fwd = metrics({ LeftArm: qmul(rx(-40), hang('Left')), RightArm: qmul(rx(-40), hang('Right')) }).o;
    expect(fwd.left_shoulder_flexion_deg).toBeCloseTo(40, 3);
    expect(fwd.right_shoulder_flexion_deg).toBeCloseTo(40, 3);
    const out = metrics({ LeftArm: rz(-45), RightArm: rz(45) }).o;
    expect(out.left_shoulder_abduction_deg).toBeCloseTo(45, 3);
    expect(out.right_shoulder_abduction_deg).toBeCloseTo(45, 3);
  });

  it('trunk lean vs gravity, pelvis tilt and the pelvis-relative angle used by the modifier', () => {
    // spine bends forward 20 deg in total (what the modifier does)
    const lean = metrics({ Spine: rx(5), Spine1: rx(7), Spine2: rx(8) }).o;
    expect(lean.trunk_lean_rel_pelvis_deg).toBeCloseTo(20, 3);
    expect(lean.trunk_forward_lean_deg).toBeCloseTo(20, 3);
    expect(lean.pelvis_forward_tilt_deg).toBeCloseTo(0, 3);
    // pelvis rolls forward 10 deg, spine straight relative to it: world lean = pelvis tilt, relative = 0
    const tilt = metrics({ Hips: rx(10) }).o;
    expect(tilt.pelvis_forward_tilt_deg).toBeCloseTo(10, 3);
    expect(tilt.trunk_lean_rel_pelvis_deg).toBeCloseTo(0, 3);
    expect(tilt.trunk_forward_lean_deg).toBeCloseTo(10, 3);
    // both: world lean = pelvis tilt + relative pitch
    const both = metrics({ Hips: rx(10), Spine2: rx(15) }).o;
    expect(both.trunk_forward_lean_deg).toBeCloseTo(both.pelvis_forward_tilt_deg + both.trunk_lean_rel_pelvis_deg, 3);
    // backward lean is negative
    expect(metrics({ Spine1: rx(-12) }).o.trunk_forward_lean_deg).toBeCloseTo(-12, 3);
  });

  it('does not depend on which way the subject faces (body-relative / heading-independent)', () => {
    const base = { Spine: rx(5), Spine2: rx(9), LeftLeg: rx(40), LeftForeArm: rz(70), LeftUpLeg: rx(-20) };
    const a = metrics(base).o;
    const b = metrics({ ...base, Hips: qmul(ry(70), [0, 0, 0, 1]) }).o;
    // the yaw of the whole body must not change any angle
    for (const k of METRIC_NAMES) {
      if (Number.isNaN(a[k])) continue;
      expect(b[k], k).toBeCloseTo(a[k], 3);
    }
  });

  it('the modifier changes the world trunk lean by its commanded delta (pelvis upright, sagittal)', () => {
    const m = pose();
    const p = new MotionPipeline();
    p.trunk.setOffset(18);
    p.process(m, 0, true);
    m.solve(p.modifiedLocalQuat, m.modifiedPos, m.modifiedQuat);
    const r = resolveMetricRig(m.names, m.parents, m.usedPos);
    if (!r.ok) throw new Error(r.error);
    const a: number[] = [], b: number[] = [];
    computeMetrics(r.rig, m.worldPos, m.worldQuat, m.localQuat, a);
    computeMetrics(r.rig, m.modifiedPos, m.modifiedQuat, p.modifiedLocalQuat, b);
    const i = METRIC_NAMES.indexOf('trunk_lean_rel_pelvis_deg'), j = METRIC_NAMES.indexOf('trunk_forward_lean_deg');
    expect(b[i] - a[i]).toBeCloseTo(18, 3);   // exactly the slider value
    expect(b[j] - a[j]).toBeCloseTo(18, 3);   // and the gravity-referenced lean for an upright, sagittal pose
    // legs and arms untouched
    const k = METRIC_NAMES.indexOf('left_knee_flexion_deg');
    expect(b[k]).toBeCloseTo(a[k], 6);
  });

  it('joints that are missing give empty (NaN) metrics instead of wrong numbers', () => {
    const names = ['Hips', 'RightUpLeg', 'LeftUpLeg', 'Spine', 'Neck'];
    const m = new SkeletonModel(names, [-1, 0, 0, 0, 3]);
    m.prepare(Float32Array.from([0, 1, 0, -0.1, 0, 0, 0.1, 0, 0, 0, 0.1, 0, 0, 0.3, 0]), Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]), OPTS);
    m.solve(m.localQuat, m.worldPos, m.worldQuat);
    const r = resolveMetricRig(m.names, m.parents, m.usedPos);
    if (!r.ok) throw new Error(r.error);
    expect(r.rig.missing.length).toBeGreaterThan(5);
    const out: number[] = [];
    computeMetrics(r.rig, m.worldPos, m.worldQuat, m.localQuat, out);
    expect(Number.isNaN(out[METRIC_NAMES.indexOf('left_elbow_flexion_deg')])).toBe(true);
    expect(out[METRIC_NAMES.indexOf('trunk_forward_lean_deg')]).toBeCloseTo(0, 6);
    expect(ix('Head')).toBeGreaterThan(0);
  });
});
