import { describe, expect, it } from 'vitest';
import { BaselineCapture } from '../src/motion/baseline';
import { deg, qFromAxisAngle } from '../src/motion/math';
import { MAX_DELTA_DEG, MotionPipeline } from '../src/motion/pipeline';
import { buildFrameRecord } from '../src/motion/record';
import { applyTrunkLean, resolveTrunkRig, trunkPitchRad } from '../src/motion/trunk';
import { layoutFor } from '../src/render/layout';
import { DEFAULT_COORDS } from '../src/skeleton/coords';
import { SkeletonModel } from '../src/skeleton/SkeletonModel';

// Hips(root) + legs + spine chain + neck/head. Right-handed, Y up, subject faces +Z, left = +X.
const NAMES = ['Hips', 'RightUpLeg', 'LeftUpLeg', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head'];
const PARENTS = [-1, 0, 0, 0, 3, 4, 5, 6];
const OFFS = [0, 1, 0, -0.1, 0, 0, 0.1, 0, 0, 0, 0.1, 0, 0, 0.15, 0, 0, 0.15, 0, 0, 0.2, 0, 0, 0.1, 0];
const OPTS = { coords: { ...DEFAULT_COORDS, unit: 'm' as const }, rootLock: false, lockBoneLengths: false };

function quats(overrides: Record<number, [number, number, number, number]> = {}): Float32Array {
  const q = new Float32Array(4 * NAMES.length);
  for (let i = 0; i < NAMES.length; i++) q.set(overrides[i] ?? [0, 0, 0, 1], 4 * i);
  return q;
}
function makeModel(rot = quats(), names = NAMES): SkeletonModel {
  const m = new SkeletonModel(names, PARENTS);
  m.prepare(Float32Array.from(OFFS), rot, OPTS);
  m.solve(m.localQuat, m.worldPos, m.worldQuat);
  return m;
}
const world = (m: SkeletonModel, i: number, pose: 'orig' | 'mod' = 'orig') => {
  const a = pose === 'orig' ? m.worldPos : m.modifiedPos;
  return [a[3 * i], a[3 * i + 1], a[3 * i + 2]];
};
const NECK = 6;

describe('trunk rig (body frame)', () => {
  it('derives left/up/forward from the skeleton, not from world axes', () => {
    const m = makeModel();
    const r = resolveTrunkRig(m.names, m.parents, m.usedPos);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rig.leftP.map((v) => +v.toFixed(5))).toEqual([1, 0, 0]);
    expect(r.rig.upP.map((v) => +v.toFixed(5))).toEqual([0, 1, 0]);
    expect(r.rig.fwdP.map((v) => +v.toFixed(5))).toEqual([0, 0, 1]);
    expect(r.rig.names.spine).toEqual(['Spine', 'Spine1', 'Spine2']);
  });
  it('accepts Mixamo-style prefixed names and reports what is missing otherwise', () => {
    const pref = NAMES.map((n) => `mixamorig:${n}`);
    const m = makeModel(quats(), pref);
    expect(resolveTrunkRig(m.names, m.parents, m.usedPos).ok).toBe(true);
    const bad = resolveTrunkRig(['Root', 'A'], [-1, 0], new Float32Array(6));
    expect(bad).toEqual({ ok: false, error: expect.stringContaining('hip') });
  });
});

describe('trunk lean (+ forward / - backward, relative to the body)', () => {
  const lean = (rot: Float32Array, degrees: number) => {
    const m = makeModel(rot);
    const r = resolveTrunkRig(m.names, m.parents, m.usedPos);
    if (!r.ok) throw new Error(r.error);
    const out = new Float32Array(rot.length);
    applyTrunkLean(r.rig, m.localQuat, out, (degrees * Math.PI) / 180);
    m.solve(out, m.modifiedPos, m.modifiedQuat);
    return { m, rig: r.rig, out };
  };

  it('positive tips the upper body forward (+Z for a +Z-facing subject), negative backward', () => {
    const f = lean(quats(), 30), b = lean(quats(), -30);
    expect(world(f.m, NECK, 'mod')[2]).toBeGreaterThan(0.05);
    expect(world(b.m, NECK, 'mod')[2]).toBeLessThan(-0.05);
    expect(world(f.m, NECK, 'mod')[1]).toBeLessThan(world(f.m, NECK, 'orig')[1]); // gets lower when leaning
    expect(world(f.m, NECK, 'mod')[0]).toBeCloseTo(0, 6);                         // no sideways drift
  });

  it('changes the measured trunk pitch by exactly the commanded angle', () => {
    for (const d of [-30, -7, 1, 12, 30]) {
      const { m, rig, out } = lean(quats(), d);
      expect(deg(trunkPitchRad(rig, out)) - deg(trunkPitchRad(rig, m.localQuat))).toBeCloseTo(d, 4);
    }
  });

  it('is relative to the pelvis, not the world: a pelvis turned 90deg about Y leans toward its own front (+X)', () => {
    const yaw90 = qFromAxisAngle([0, 1, 0], Math.PI / 2); // pelvis now faces +X
    const { m } = lean(quats({ 0: yaw90 }), 30);
    const dMod = world(m, NECK, 'mod'), dOrig = world(m, NECK, 'orig');
    expect(dMod[0] - dOrig[0]).toBeGreaterThan(0.05);
    expect(Math.abs(dMod[2] - dOrig[2])).toBeLessThan(1e-5);
  });

  it('distributes the rotation over all spine joints (10 deg each for 30 deg over three)', () => {
    const { out, rig } = lean(quats(), 30);
    for (const j of rig.spine) {
      const q = [out[4 * j], out[4 * j + 1], out[4 * j + 2], out[4 * j + 3]];
      expect(2 * Math.asin(q[0])).toBeCloseTo((10 * Math.PI) / 180, 5); // about +X (left axis)
    }
    expect(out[4 * 0 + 3]).toBe(1); // pelvis untouched
    expect(out[4 * 7 + 3]).toBe(1); // head's own local rotation untouched
  });

  it('never changes bone lengths (rotations only)', () => {
    const { m } = lean(quats(), 30);
    for (let i = 1; i < NAMES.length; i++) {
      const p = PARENTS[i];
      const d = (a: Float32Array) => Math.hypot(a[3 * i] - a[3 * p], a[3 * i + 1] - a[3 * p + 1], a[3 * i + 2] - a[3 * p + 2]);
      expect(d(m.modifiedPos)).toBeCloseTo(d(m.worldPos), 5);
    }
  });
});

describe('MotionPipeline: input / modifier / output separation and the two modes', () => {
  const setup = (rot = quats()) => {
    const m = makeModel(rot);
    return { m, p: new MotionPipeline() };
  };
  const run = (p: MotionPipeline, m: SkeletonModel, t = 0, isNew = true) => {
    p.process(m, t, isNew);
    m.solve(p.modifiedLocalQuat, m.modifiedPos, m.modifiedQuat);
    return p.trunk.info;
  };

  it('does not overwrite the original motion', () => {
    const { m, p } = setup(quats({ 3: qFromAxisAngle([1, 0, 0], 0.2) }));
    const lq = m.localQuat.slice(), wp = m.worldPos.slice(), wq = m.worldQuat.slice();
    p.trunk.setOffset(25);
    run(p, m);
    expect(Array.from(m.localQuat)).toEqual(Array.from(lq));
    expect(Array.from(m.worldPos)).toEqual(Array.from(wp));
    expect(Array.from(m.worldQuat)).toEqual(Array.from(wq));
    expect(Array.from(m.modifiedQuat)).not.toEqual(Array.from(wq));
  });

  it('offset 0 / gain 1 reproduces the original exactly', () => {
    const { m, p } = setup(quats({ 4: qFromAxisAngle([1, 0, 0], 0.3), 5: qFromAxisAngle([0, 0, 1], 0.1) }));
    run(p, m);
    expect(Array.from(m.modifiedPos)).toEqual(Array.from(m.worldPos));
    expect(Array.from(m.modifiedQuat)).toEqual(Array.from(m.worldQuat));
    p.trunk.params.mode = 'baseline'; p.trunk.params.gain = 1;
    run(p, m);
    expect(Array.from(m.modifiedQuat)).toEqual(Array.from(m.worldQuat));
  });

  it('Fixed Offset: output = input + offset for any input pose', () => {
    for (const inputLean of [-0.3, 0, 0.4]) {
      const { m, p } = setup(quats({ 3: qFromAxisAngle([1, 0, 0], inputLean) }));
      p.trunk.setOffset(-12);
      const info = run(p, m);
      expect(info.ok).toBe(true);
      expect(info.outputDeg! - info.inputDeg!).toBeCloseTo(-12, 4);
      expect(info.inputDeg!).toBeCloseTo(deg(inputLean), 3);
    }
  });

  it('Baseline Reference: output = baseline + gain*(input - baseline) + offset', () => {
    const { m, p } = setup(quats({ 3: qFromAxisAngle([1, 0, 0], (30 * Math.PI) / 180) })); // input 30 deg
    p.trunk.baseline = { meanDeg: 10, stdDeg: 0, minDeg: 10, maxDeg: 10, samples: 1, durationMs: 1, capturedAtMs: 0 };
    p.trunk.params = { mode: 'baseline', gain: 0.5, offsetDeg: 5 };
    const info = run(p, m);
    expect(info.inputDeg!).toBeCloseTo(30, 3);
    expect(info.outputDeg!).toBeCloseTo(10 + 0.5 * (30 - 10) + 5, 3); // 25
    // the measured pitch of the actually produced pose agrees with the formula
    const r = resolveTrunkRig(m.names, m.parents, m.usedPos);
    if (!r.ok) throw new Error('rig');
    expect(deg(trunkPitchRad(r.rig, p.modifiedLocalQuat))).toBeCloseTo(25, 3);
  });

  it('Baseline mode without a baseline falls back to input + offset and says so', () => {
    const { m, p } = setup();
    p.trunk.params = { mode: 'baseline', gain: 0.2, offsetDeg: 4 };
    const info = run(p, m);
    expect(info.baselineMissing).toBe(true);
    expect(info.deltaDeg).toBeCloseTo(4, 6);
  });

  it('clamps and rounds slider values; bounds the total change', () => {
    const { m, p } = setup();
    p.trunk.setOffset(100); expect(p.trunk.params.offsetDeg).toBe(30);
    p.trunk.setOffset(-45.6); expect(p.trunk.params.offsetDeg).toBe(-30);
    p.trunk.setOffset(4.6); expect(p.trunk.params.offsetDeg).toBe(5);
    p.trunk.setGain(9); expect(p.trunk.params.gain).toBe(2);
    p.trunk.reset(); expect(p.trunk.params.offsetDeg).toBe(0);
    p.trunk.baseline = { meanDeg: -100, stdDeg: 0, minDeg: 0, maxDeg: 0, samples: 1, durationMs: 1, capturedAtMs: 0 };
    p.trunk.params = { mode: 'baseline', gain: 2, offsetDeg: 30 };
    expect(Math.abs(run(p, m).deltaDeg)).toBeLessThanOrEqual(MAX_DELTA_DEG);
  });

  it('falls back to an unmodified copy when the rig cannot be resolved', () => {
    const m = new SkeletonModel(['Root', 'A'], [-1, 0]);
    m.prepare(Float32Array.from([0, 1, 0, 0, 0.5, 0]), Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1]), OPTS);
    const p = new MotionPipeline();
    p.trunk.setOffset(20);
    p.process(m, 0, true);
    const info = p.trunk.info;
    expect(info.ok).toBe(false);
    expect(info.error).toContain('hip');
    expect(Array.from(p.modifiedLocalQuat)).toEqual(Array.from(m.localQuat));
  });

  it('captures a baseline from the ORIGINAL motion over the requested duration', () => {
    const { m, p } = setup(quats({ 3: qFromAxisAngle([1, 0, 0], (8 * Math.PI) / 180) }));
    p.trunk.setOffset(20); // must not leak into the baseline
    p.trunk.startBaseline(1000, 0);
    run(p, m, 100, true);
    expect(p.trunk.capturing).toBe(true);
    run(p, m, 300, false); // not a new frame: no sample
    run(p, m, 600, true);
    expect(p.trunk.baseline).toBeNull();
    run(p, m, 1000, true);
    expect(p.trunk.capturing).toBe(false);
    expect(p.trunk.baseline!.meanDeg).toBeCloseTo(8, 3);
    expect(p.trunk.baseline!.samples).toBe(3);
    expect((p.snapshot().trunkLean.baselineDeg as number)).toBeCloseTo(8, 3);
    p.trunk.clearBaseline();
    expect(p.trunk.baseline).toBeNull();
  });
});

describe('modifier extensibility', () => {
  it('runs further modifiers in order on top of the previous output, measuring from the original', () => {
    const m = makeModel(quats({ 3: qFromAxisAngle([1, 0, 0], 0.1) }));
    const p = new MotionPipeline();
    p.trunk.setOffset(10);
    const seen: { inputHead: number; outputHeadBefore: number }[] = [];
    p.modifiers.push({
      id: 'probe',
      snapshot: () => ({ a: 1 }),
      apply(ctx) {
        // the trunk modifier already changed the spine in `output`, but `input` still holds the original
        seen.push({ inputHead: ctx.input[4 * 3], outputHeadBefore: ctx.output[4 * 3] });
        ctx.output[4 * 7 + 3] = 0.5; // a later modifier edits the head
      },
    });
    p.process(m, 0, true);
    expect(seen[0].inputHead).toBeCloseTo(Math.sin(0.05), 6);
    expect(seen[0].outputHeadBefore).toBeGreaterThan(seen[0].inputHead);
    expect(p.modifiedLocalQuat[4 * 7 + 3]).toBe(0.5);
    expect(m.localQuat[4 * 7 + 3]).toBe(1); // input untouched
    expect(p.snapshot()).toMatchObject({ trunkLean: { mode: 'fixed' }, probe: { a: 1 } });
  });
});

describe('BaselineCapture statistics', () => {
  it('computes mean/std/min/max once the duration has elapsed', () => {
    const c = new BaselineCapture(0, 1000);
    expect(c.add(10, 100)).toBeNull();
    expect(c.add(20, 500)).toBeNull();
    const r = c.add(30, 1000)!;
    expect(r.meanDeg).toBeCloseTo(20, 9);
    expect(r.stdDeg).toBeCloseTo(Math.sqrt(200 / 3), 9);
    expect([r.minDeg, r.maxDeg, r.samples]).toEqual([10, 30, 3]);
    expect(c.progress(500)).toBe(0.5);
  });
  it('ignores non-finite samples and rejects bad durations', () => {
    const c = new BaselineCapture(0, 10);
    c.add(NaN, 1);
    expect(c.add(5, 20)!.samples).toBe(1);
    expect(() => new BaselineCapture(0, 0)).toThrow();
  });
});

describe('research record structure', () => {
  it('pairs original and modified data under one seq/timestamp and copies the arrays', () => {
    const m = makeModel(quats({ 3: qFromAxisAngle([1, 0, 0], 0.1) }));
    const p = new MotionPipeline();
    p.trunk.setOffset(15);
    p.process(m, 0, true);
    m.solve(p.modifiedLocalQuat, m.modifiedPos, m.modifiedQuat);
    const rec = buildFrameRecord({ seq: 42, tBridgeMs: 1000, tReceiveMs: 5, source: 'simulated', model: m,
      modifiedLocalQuat: p.modifiedLocalQuat, params: p.snapshot(), baseline: null, condition: 'test' });
    expect(rec.seq).toBe(42);
    expect((rec.params.trunkLean.offsetDeg as number)).toBe(15);
    expect(rec.condition).toBe('test');
    expect(rec.jointNames).toEqual(NAMES);
    expect(Array.from(rec.original.worldQuat)).toEqual(Array.from(m.worldQuat));
    expect(Array.from(rec.modified.worldQuat)).toEqual(Array.from(m.modifiedQuat));
    expect(Array.from(rec.modified.localQuat)).not.toEqual(Array.from(rec.original.localQuat));
    m.worldQuat.fill(9);                                  // later mutation must not alter the record
    expect(rec.original.worldQuat[0]).not.toBe(9);
  });
});

describe('comparison layout', () => {
  it('maps the four display modes', () => {
    expect(layoutFor('original')).toMatchObject({ originalVisible: true, modifiedVisible: false });
    expect(layoutFor('modified')).toMatchObject({ originalVisible: false, modifiedVisible: true });
    const s = layoutFor('side-by-side');
    expect(s.originalVisible && s.modifiedVisible).toBe(true);
    expect(s.originalX).toBeLessThan(s.modifiedX);
    expect(s.extraHalfWidth).toBeGreaterThan(0);
    const o = layoutFor('overlay');
    expect(o.originalX).toBe(o.modifiedX);
    expect(o.originalVisible && o.modifiedVisible).toBe(true);
  });
});
