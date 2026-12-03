import { describe, expect, it } from 'vitest';
import { matchRestToHierarchy, parseBvhHierarchy } from '../src/skeleton/bvh';
import { DEFAULT_COORDS } from '../src/skeleton/coords';
import { SkeletonModel } from '../src/skeleton/SkeletonModel';

const BVH = `HIERARCHY
ROOT Hips
{
\tOFFSET 0.00 100.00 0.00
\tCHANNELS 6 Xposition Yposition Zposition Yrotation Xrotation Zrotation
\tJOINT Spine
\t{
\t\tOFFSET 0.0 10.0 0.0
\t\tCHANNELS 3 Yrotation Xrotation Zrotation
\t\tJOINT Head
\t\t{
\t\t\tOFFSET 0 20 0
\t\t\tCHANNELS 3 Yrotation Xrotation Zrotation
\t\t\tEnd Site
\t\t\t{
\t\t\t\tOFFSET 0 9 0
\t\t\t}
\t\t}
\t}
\tJOINT RightUpLeg
\t{
\t\tOFFSET -9 -4 0
\t\tCHANNELS 3 Yrotation Xrotation Zrotation
\t\tEnd Site
\t\t{
\t\t\tOFFSET 0 -40 0
\t\t}
\t}
}
MOTION
Frames: 1
Frame Time: 0.0083333
0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
`;

describe('parseBvhHierarchy', () => {
  it('reads joints, parents and offsets (End Site is not a joint)', () => {
    const h = parseBvhHierarchy(BVH.replace(/\n/g, '\r\n')); // CRLF-safe
    expect(h.names).toEqual(['Hips', 'Spine', 'Head', 'RightUpLeg']);
    expect(h.parents).toEqual([-1, 0, 1, 0]);
    expect(Array.from(h.offsets)).toEqual([0, 100, 0, 0, 10, 0, 0, 20, 0, -9, -4, 0]);
  });
  it('rejects non-BVH input with a clear error', () => {
    expect(() => parseBvhHierarchy('hello world')).toThrow(/expected "HIERARCHY"/);
    expect(() => parseBvhHierarchy('HIERARCHY ROOT A { OFFSET 0 0')).toThrow();
    expect(() => parseBvhHierarchy('HIERARCHY ROOT A { OFFSET 0 x 0 }')).toThrow(/number/);
  });
});

describe('matchRestToHierarchy', () => {
  const bvh = parseBvhHierarchy(BVH);
  it('maps by name, reports missing joints and parent mismatches', () => {
    const names = ['Hips', 'Head', 'Spine', 'Extra'];     // different order, one extra joint
    const parents = [-1, 2, 0, 0];
    const m = matchRestToHierarchy(bvh, names, parents);
    expect(Array.from(m.rest.slice(3, 6))).toEqual([0, 20, 0]);   // Head
    expect(Array.from(m.rest.slice(6, 9))).toEqual([0, 10, 0]);   // Spine
    expect(m.missing).toEqual(['Extra']);
    expect(m.parentMismatch).toEqual([]);
    const bad = matchRestToHierarchy(bvh, ['Hips', 'Spine', 'Head'], [-1, 0, 0]);
    expect(bad.parentMismatch[0]).toContain('Head');
  });
});

describe('stream without bone offsets + BVH rest', () => {
  it('builds the skeleton from BVH offsets while the stream only has root position', () => {
    const bvh = parseBvhHierarchy(BVH);
    const names = bvh.names, parents = bvh.parents;
    const m = new SkeletonModel(names, parents, null);        // SDK default unavailable (NotSupported)
    m.setRestOffsets(matchRestToHierarchy(bvh, names, parents).rest, 'bvh-file');
    const pos = new Float32Array(12); pos.set([5, 98, 3], 0);  // only the root has a position
    const rot = Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
    // lockBoneLengths OFF on purpose: degenerate streams must still use the rest offsets
    m.applyFrame(pos, rot, { coords: { ...DEFAULT_COORDS, unit: 'cm' }, rootLock: false, lockBoneLengths: false });
    expect(m.restSource).toBe('bvh-file');
    expect(m.degenerateOffsets).toBe(true);
    const w = (i: number) => Array.from(m.worldPos.slice(3 * i, 3 * i + 3)).map((v) => +v.toFixed(4));
    expect(w(0)).toEqual([0.05, 0.98, 0.03]);
    expect(w(1)).toEqual([0.05, 1.08, 0.03]);   // Spine +10 cm
    expect(w(2)).toEqual([0.05, 1.28, 0.03]);   // Head +20 cm
    expect(w(3)).toEqual([-0.04, 0.94, 0.03]);  // RightUpLeg
    const e = m.extent('y');
    expect(e.max - e.min).toBeGreaterThan(0.3);
  });
});
