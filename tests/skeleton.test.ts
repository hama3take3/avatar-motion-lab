import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { DEFAULT_COORDS, subjectQuaternion, type CoordSettings } from '../src/skeleton/coords';
import { SkeletonModel, type ApplyOptions } from '../src/skeleton/SkeletonModel';

const opts = (o: { rootLock?: boolean; lockBoneLengths?: boolean; coords?: Partial<CoordSettings> } = {}): ApplyOptions => ({
  coords: { ...DEFAULT_COORDS, unit: 'm', ...o.coords },
  rootLock: o.rootLock ?? false,
  lockBoneLengths: o.lockBoneLengths ?? false,
});
const f32 = (...a: number[]) => Float32Array.from(a);
const IDQ = [0, 0, 0, 1];
const w = (m: SkeletonModel, i: number) => Array.from(m.worldPos.slice(3 * i, 3 * i + 3));
const close = (a: number[], b: number[], eps = 1e-5) => a.forEach((v, k) => expect(v).toBeCloseTo(b[k], 4));

describe('forward kinematics', () => {
  it('rotates children by the parent world rotation (90deg about Z)', () => {
    const m = new SkeletonModel(['root', 'a', 'b'], [-1, 0, 1]);
    const s = Math.SQRT1_2;
    m.applyFrame(f32(0, 1, 0, 0, 0.5, 0, 0, 0.5, 0), f32(0, 0, s, s, ...IDQ, ...IDQ), opts());
    close(w(m, 0), [0, 1, 0]);
    close(w(m, 1), [-0.5, 1, 0]);   // (0,0.5) rotated +90deg about Z -> (-0.5,0)
    close(w(m, 2), [-1.0, 1, 0]);
  });

  it('matches three.js Object3D hierarchy for random rotations', () => {
    const n = 6, parents = [-1, 0, 1, 2, 1, 4];
    const rnd = (() => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647 - 0.5; })();
    const pos: number[] = [], rot: number[] = [];
    const objs: THREE.Object3D[] = [];
    for (let i = 0; i < n; i++) {
      const p = [rnd(), rnd(), rnd()];
      const q = new THREE.Quaternion(rnd(), rnd(), rnd(), rnd() + 0.6).normalize();
      pos.push(...p); rot.push(q.x, q.y, q.z, q.w);
      const o = new THREE.Object3D(); o.position.set(p[0], p[1], p[2]); o.quaternion.copy(q);
      if (parents[i] >= 0) objs[parents[i]].add(o);
      objs.push(o);
    }
    objs[0].updateMatrixWorld(true);
    const m = new SkeletonModel(Array.from({ length: n }, (_, i) => `j${i}`), parents);
    m.applyFrame(f32(...pos), f32(...rot), opts());
    for (let i = 0; i < n; i++) {
      const wp = new THREE.Vector3(); objs[i].getWorldPosition(wp);
      close(w(m, i), [wp.x, wp.y, wp.z]);
      const wq = new THREE.Quaternion(); objs[i].getWorldQuaternion(wq);
      const mine = new THREE.Quaternion(m.worldQuat[4 * i], m.worldQuat[4 * i + 1], m.worldQuat[4 * i + 2], m.worldQuat[4 * i + 3]);
      expect(Math.abs(mine.dot(wq))).toBeCloseTo(1, 4);
    }
  });

  it('normalises non-unit and zero quaternions', () => {
    const m = new SkeletonModel(['r', 'c'], [-1, 0]);
    m.applyFrame(f32(0, 0, 0, 0, 1, 0), f32(0, 0, 0, 0, 0, 0, 0, 3), opts());
    close(w(m, 1), [0, 1, 0]);
  });

  it('rejects frames with the wrong joint count', () => {
    const m = new SkeletonModel(['r', 'c'], [-1, 0]);
    expect(() => m.applyFrame(f32(0, 0, 0), f32(...IDQ), opts())).toThrow();
  });
});

describe('units and handedness', () => {
  it('scales cm to metres', () => {
    const m = new SkeletonModel(['r', 'c'], [-1, 0]);
    m.applyFrame(f32(0, 100, 0, 0, 50, 0), f32(...IDQ, ...IDQ), opts({ coords: { unit: 'cm' } }));
    close(w(m, 1), [0, 1.5, 0]);
  });

  it('left-handed input equals the mirror (about X) of the naive result', () => {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.4, -0.9, 0.7)).normalize();
    const child = new THREE.Vector3(0.3, -0.2, 0.5);
    const naive = child.clone().applyQuaternion(q);       // root has the rotation, child offset local
    const m = new SkeletonModel(['r', 'c'], [-1, 0]);
    m.applyFrame(f32(0, 0, 0, child.x, child.y, child.z), f32(q.x, q.y, q.z, q.w, ...IDQ), opts({ coords: { handedness: 'left' } }));
    close(w(m, 1), [-naive.x, naive.y, naive.z]);
  });

  it('Z-up subject orientation maps +Z to +Y', () => {
    const [x, y, z, wq] = subjectQuaternion({ ...DEFAULT_COORDS, upAxis: 'z' });
    const v = new THREE.Vector3(0, 0, 1).applyQuaternion(new THREE.Quaternion(x, y, z, wq));
    close([v.x, v.y, v.z], [0, 1, 0]);
  });

  it('yaw 90deg rotates +Z to +X', () => {
    const [x, y, z, wq] = subjectQuaternion({ ...DEFAULT_COORDS, yawDeg: 90 });
    const v = new THREE.Vector3(0, 0, 1).applyQuaternion(new THREE.Quaternion(x, y, z, wq));
    close([v.x, v.y, v.z], [1, 0, 0]);
  });
});

describe('Root Lock', () => {
  const frame = () => [f32(3, 1, 4, 0, 0.5, 0), f32(...IDQ, ...IDQ)] as const;
  it('Y-up: zeroes X and Z of the pelvis, keeps height', () => {
    const m = new SkeletonModel(['r', 'c'], [-1, 0]);
    m.applyFrame(...frame(), opts({ rootLock: true }));
    close(w(m, 0), [0, 1, 0]); close(w(m, 1), [0, 1.5, 0]);
  });
  it('Z-up: zeroes X and Y of the pelvis, keeps height (Z)', () => {
    const m = new SkeletonModel(['r', 'c'], [-1, 0]);
    m.applyFrame(f32(3, 4, 1, 0, 0, 0.5), f32(...IDQ, ...IDQ), opts({ rootLock: true, coords: { upAxis: 'z' } }));
    close(w(m, 0), [0, 0, 1]);
  });
  it('off: reflects measured translation', () => {
    const m = new SkeletonModel(['r', 'c'], [-1, 0]);
    m.applyFrame(...frame(), opts({ rootLock: false }));
    close(w(m, 0), [3, 1, 4]);
  });
});

describe('bone length preservation', () => {
  const len = (m: SkeletonModel, a: number, b: number) =>
    Math.hypot(...[0, 1, 2].map((k) => m.worldPos[3 * a + k] - m.worldPos[3 * b + k]));

  it('stays constant under rotation and under jittered stream offsets when locked', () => {
    const rest = f32(0, 0, 0, 0, 0.4, 0, 0, 0.3, 0);
    const m = new SkeletonModel(['r', 'a', 'b'], [-1, 0, 1], rest);
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(1, 2, 3));
    for (let k = 0; k < 20; k++) {
      const jitter = 0.01 * Math.sin(k);
      m.applyFrame(f32(k, 1, 0, 0, 0.4 + jitter, 0, jitter, 0.3, 0),
        f32(q.x, q.y, q.z, q.w, q.x, q.y, q.z, q.w, ...IDQ), opts({ lockBoneLengths: true }));
      expect(len(m, 0, 1)).toBeCloseTo(0.4, 5);
      expect(len(m, 1, 2)).toBeCloseTo(0.3, 5);
    }
    expect(m.restSource).toBe('sdk-default');
    expect(m.boneLengthDrift).toBeGreaterThan(0); // drift of the raw stream is still reported
  });

  it('falls back to first-frame offsets when SDK rest is missing or all zero', () => {
    for (const sdk of [null, new Float32Array(9)]) {
      const m = new SkeletonModel(['r', 'a', 'b'], [-1, 0, 1], sdk);
      m.applyFrame(f32(0, 0, 0, 0, 0.4, 0, 0, 0.3, 0), f32(...IDQ, ...IDQ, ...IDQ), opts({ lockBoneLengths: true }));
      expect(m.restSource).toBe('first-frame');
      expect(len(m, 1, 2)).toBeCloseTo(0.3, 5);
    }
  });

  it('flags degenerate (all-zero) bone offsets and recovers once real offsets arrive', () => {
    const m = new SkeletonModel(['r', 'a'], [-1, 0]);
    m.applyFrame(f32(0, 0, 0, 0, 0, 0), f32(...IDQ, ...IDQ), opts({ lockBoneLengths: true }));
    expect(m.degenerateOffsets).toBe(true);
    m.applyFrame(f32(0, 0, 0, 0, 0.5, 0), f32(...IDQ, ...IDQ), opts({ lockBoneLengths: true }));
    m.applyFrame(f32(0, 0, 0, 0, 0.5, 0), f32(...IDQ, ...IDQ), opts({ lockBoneLengths: true }));
    expect(len(m, 0, 1)).toBeCloseTo(0.5, 5);
  });
});

describe('simulated fixture end to end', () => {
  it('builds a plausible standing skeleton from the bridge fixture', async () => {
    const { parseServerMessage } = await import('../src/protocol/parse');
    const fx = JSON.parse(readFileSync(new URL('./fixtures/sim_messages.json', import.meta.url), 'utf-8'));
    const h = parseServerMessage(JSON.stringify(fx.hierarchy));
    if (!h.ok || h.msg.type !== 'hierarchy') throw new Error('fixture hierarchy invalid');
    const m = new SkeletonModel(h.msg.names, h.msg.parents, h.msg.rest);
    for (const fr of fx.frames) {
      const p = parseServerMessage(JSON.stringify(fr));
      if (!p.ok || p.msg.type !== 'frame') throw new Error('fixture frame invalid');
      m.applyFrame(p.msg.pos, p.msg.rot, opts({ coords: { unit: 'cm' }, lockBoneLengths: true, rootLock: true }));
      const e = m.extent('y');
      expect(e.max - e.min).toBeGreaterThan(1.2);
      expect(e.max - e.min).toBeLessThan(1.8);
      expect(m.worldPos[0]).toBe(0);
      expect(m.worldPos[2]).toBe(0);
    }
  });
});
