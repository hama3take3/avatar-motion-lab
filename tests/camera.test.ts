import { describe, expect, it } from 'vitest';
import { CameraRig, PRESETS, SPEED_RANGE, defaultFraming, shortestDelta, wrap360 } from '../src/camera/rig';

const run = (r: CameraRig, seconds: number, fps: number) => {
  const dt = 1 / fps;
  for (let i = 0; i < Math.round(seconds * fps); i++) r.update(dt);
};

describe('CameraRig auto orbit', () => {
  it('defaults: auto mode, 12 deg/s, 30 s per revolution, running', () => {
    const r = new CameraRig();
    expect(r.mode).toBe('auto');
    expect(r.speedDegPerSec).toBe(12);
    expect(r.periodSec).toBe(30);
    expect(r.paused).toBe(false);
  });
  it('angular speed is independent of the frame rate', () => {
    for (const fps of [20, 60, 144, 240]) {
      const r = new CameraRig();
      run(r, 5, fps);
      expect(r.azimuthDeg).toBeCloseTo(60, 3);
    }
  });
  it('is continuous across 360 deg and keeps going', () => {
    const r = new CameraRig();
    r.setAzimuth(359.5);
    let prev = r.azimuthDeg, maxStep = 0, wraps = 0;
    for (let i = 0; i < 60 * 70; i++) { // > 2 revolutions (840 deg)
      r.update(1 / 60);
      const step = Math.abs(shortestDelta(prev, r.azimuthDeg));
      maxStep = Math.max(maxStep, step);
      if (r.azimuthDeg < prev) wraps++;
      prev = r.azimuthDeg;
    }
    expect(maxStep).toBeCloseTo(0.2, 6); // 12 deg/s / 60 fps, no jump at the boundary
    expect(wraps).toBe(3); // 840 deg from 359.5: crosses 360 three times
  });
  it('the camera position is continuous at the wrap (no visual jump)', () => {
    const r = new CameraRig();
    r.setAzimuth(359.9);
    const a = r.pose().pos; r.update(0.02); const b = r.pose().pos;
    expect(Math.hypot(a[0] - b[0], a[2] - b[2])).toBeLessThan(0.05);
  });
  it('speed change keeps the current angle', () => {
    const r = new CameraRig();
    run(r, 3, 60);
    const before = r.azimuthDeg;
    r.setSpeed(60);
    expect(r.azimuthDeg).toBe(before);
    r.update(0.1);
    expect(r.azimuthDeg - before).toBeCloseTo(6, 6);
  });
  it('clamps / rounds the speed to 1..60 deg/s', () => {
    const r = new CameraRig();
    r.setSpeed(0); expect(r.speedDegPerSec).toBe(SPEED_RANGE.min);
    r.setSpeed(999); expect(r.speedDegPerSec).toBe(SPEED_RANGE.max);
    r.setSpeed(7.4); expect(r.speedDegPerSec).toBe(7);
    expect(r.periodSec).toBeCloseTo(360 / 7, 9);
  });
  it('direction: cw is clockwise seen from above, ccw the opposite', () => {
    const r = new CameraRig();
    r.setAzimuth(0);
    const p0 = r.pose().pos;
    r.update(0.5);
    const p1 = r.pose().pos;
    // seen from above (+Y), clockwise rotation has a negative Y component in the right-handed cross product
    const crossY = p0[2] * p1[0] - p0[0] * p1[2];
    expect(crossY).toBeLessThan(0);
    const l = new CameraRig(); l.direction = 'ccw'; l.setAzimuth(10); run(l, 1, 60);
    expect(l.azimuthDeg).toBeCloseTo(358, 6);
  });
  it('pause holds the view, resume continues from the same angle', () => {
    const r = new CameraRig();
    run(r, 2, 60);
    r.togglePause();
    const held = r.azimuthDeg;
    run(r, 5, 60);
    expect(r.azimuthDeg).toBe(held);
    r.togglePause();
    run(r, 1, 60);
    expect(r.azimuthDeg).toBeCloseTo(held + 12, 6);
  });
  it('a huge frame gap (hidden tab) does not teleport the camera', () => {
    const r = new CameraRig(); r.setAzimuth(0);
    r.update(30);
    expect(r.azimuthDeg).toBeCloseTo(3, 6); // clamped to 0.25 s
  });
});

describe('CameraRig fixed views', () => {
  it('has the 8 presets with the specified angles', () => {
    expect(PRESETS.map((p) => [p.label, p.deg])).toEqual([
      ['Front', 0], ['Front Right', 45], ['Right', 90], ['Back Right', 135], ['Back', 180], ['Back Left', 225], ['Left', 270], ['Front Left', 315],
    ]);
  });
  it('front is +Z, right is the subject right (-X), back is -Z, left is +X', () => {
    const r = new CameraRig(); r.mode = 'fixed'; r.setElevation(0);
    const at = (d: number) => { r.setAzimuth(d); return r.pose().pos.map((v) => Math.round(v * 1000) / 1000); };
    const d = r.distance;
    expect(at(0)).toEqual([0, r.lookAtHeight, d]);
    expect(at(90)[0]).toBeCloseTo(-d, 3);
    expect(at(180)[2]).toBeCloseTo(-d, 3);
    expect(at(270)[0]).toBeCloseTo(d, 3);
  });
  it('moves along the shortest path (315 -> 45 goes through 0, not back through 180)', () => {
    expect(shortestDelta(315, 45)).toBe(90);
    expect(shortestDelta(45, 315)).toBe(-90);
    expect(shortestDelta(0, 180)).toBe(180);
    const r = new CameraRig(); r.mode = 'fixed'; r.setAzimuth(315);
    r.moveTo(45);
    const seen: number[] = [];
    for (let i = 0; i < 120; i++) { r.update(1 / 60); seen.push(r.azimuthDeg); }
    expect(r.azimuthDeg).toBeCloseTo(45, 6);
    expect(seen.some((a) => a > 90 && a < 270)).toBe(false);
    expect(seen.some((a) => a > 350 || a < 5)).toBe(true);
  });
  it('the preset animation is smooth: bounded per-frame step, monotone, ends exactly', () => {
    const r = new CameraRig(); r.mode = 'fixed'; r.setAzimuth(0);
    r.moveTo(180);
    let prev = 0, maxStep = 0;
    while (r.moving) { r.update(1 / 60); const s = shortestDelta(prev, r.azimuthDeg); expect(s).toBeGreaterThanOrEqual(0); maxStep = Math.max(maxStep, s); prev = r.azimuthDeg; }
    expect(r.azimuthDeg).toBe(180);
    expect(maxStep).toBeLessThan(8);
  });
  it('wrap360 / arbitrary angle', () => {
    expect(wrap360(-10)).toBe(350); expect(wrap360(725)).toBe(5);
    const r = new CameraRig(); r.setAzimuth(400); expect(r.azimuthDeg).toBe(40);
  });
  it('fixed mode does not orbit', () => {
    const r = new CameraRig(); r.setMode('fixed'); r.setAzimuth(90); run(r, 3, 60);
    expect(r.azimuthDeg).toBe(90);
  });
});

describe('CameraRig modes and framing', () => {
  it('switching modes keeps the angle (no jump) and the paused state', () => {
    const r = new CameraRig(); run(r, 4, 60); r.togglePause();
    const a = r.azimuthDeg;
    r.setMode('fixed'); expect(r.azimuthDeg).toBe(a);
    r.setMode('auto'); expect(r.azimuthDeg).toBe(a); expect(r.paused).toBe(true);
  });
  it('adoptPosition reproduces a manual pose so Auto/Fixed continue from it', () => {
    const r = new CameraRig(); r.centerX = 0.3; r.lookAtHeight = 1;
    r.setAzimuth(123); r.setDistance(3.2); r.setElevation(25);
    const p = r.pose();
    const q = new CameraRig(); q.centerX = 0.3; q.lookAtHeight = 1;
    q.adoptPose(p.pos, p.target);
    expect(q.azimuthDeg).toBeCloseTo(123, 6);
    expect(q.distance).toBeCloseTo(3.2, 6);
    expect(q.elevationDeg).toBeCloseTo(25, 6);
  });
  it('adoptPose follows a panned target so there is no jump, and reset re-centres', () => {
    const r = new CameraRig();
    r.adoptPose([1.5, 1.2, 3], [0.5, 1.1, 0.2]);
    const p = r.pose();
    expect(p.target).toEqual([0.5, 1.1, 0.2]);
    expect(p.pos[0]).toBeCloseTo(1.5, 6); expect(p.pos[1]).toBeCloseTo(1.2, 6); expect(p.pos[2]).toBeCloseTo(3, 6);
    r.resetFraming();
    expect([r.centerX, r.centerZ]).toEqual([0, 0]);
  });
  it('orbit centre and look-at do not depend on motion: the pose has a constant radius and target', () => {
    const r = new CameraRig(); r.setDistance(3); r.setElevation(10);
    const t0 = r.pose().target;
    for (let i = 0; i < 500; i++) {
      r.update(1 / 60);
      const { pos, target } = r.pose();
      expect(target).toEqual(t0);
      expect(Math.hypot(pos[0], pos[1] - r.lookAtHeight, pos[2])).toBeCloseTo(3, 9);
      expect(pos[1]).toBeCloseTo(r.lookAtHeight + 3 * Math.sin((10 * Math.PI) / 180), 9);
    }
  });
  it('reset restores the framing defaults but not the angle / speed', () => {
    const r = new CameraRig();
    r.setDefaults({ distance: 3.4, elevationDeg: 10, lookAtHeight: 0.85 });
    r.setDistance(7); r.setElevation(60); r.setLookAt(2); r.setSpeed(30); r.setAzimuth(77);
    r.resetFraming();
    expect([r.distance, r.elevationDeg, r.lookAtHeight]).toEqual([3.4, 10, 0.85]);
    expect(r.speedDegPerSec).toBe(30); expect(r.azimuthDeg).toBe(77);
  });
  it('default framing fits a 1.7 m body and is wider for side-by-side', () => {
    const single = defaultFraming(1.7, 0.85, 0, 45, 16 / 9);
    const side = defaultFraming(1.7, 0.85, 0.9, 45, 16 / 9);
    expect(single.distance).toBeGreaterThan(2.5);
    expect(side.distance).toBeGreaterThanOrEqual(single.distance);
    // the body half-height must be inside the vertical field of view at that distance
    const halfAngle = Math.atan(0.85 / single.distance);
    expect(halfAngle).toBeLessThan((45 / 2) * (Math.PI / 180));
    const narrow = defaultFraming(1.7, 0.85, 0.9, 45, 0.6);
    expect(narrow.distance).toBeGreaterThan(side.distance);
  });
});

describe('CameraRig shared between windows (snapshot / restore / advanceTo)', () => {
  const T0 = 1_800_000_000_000;
  it('two rigs with different frame rates agree on the azimuth at the same time', () => {
    const hub = new CameraRig(); hub.setSpeed(30); hub.advanceTo(T0);
    const remote = new CameraRig(); remote.restore(hub.snapshot());
    // hub renders at 144 Hz, the other window at 59 Hz with jitter
    let th = T0, tr = T0;
    const END = T0 + 12_345;
    while (th < END) { th = Math.min(END, th + 1000 / 144); hub.advanceTo(th); }
    while (tr < END) { tr = Math.min(END, tr + 1000 / 59 + (Math.sin(tr) > 0 ? 3 : -3)); remote.advanceTo(tr); }
    expect(shortestDelta(hub.azimuthDeg, remote.azimuthDeg)).toBeCloseTo(0, 6);
    expect(hub.azimuthDeg).toBeCloseTo(wrap360(30 * 12.345), 6);
  });
  it('a window that joins late restores the exact current state', () => {
    const hub = new CameraRig(); hub.advanceTo(T0); hub.setSpeed(20); hub.direction = 'ccw';
    for (let t = T0; t < T0 + 7000; t += 16) hub.advanceTo(t);
    const snap = JSON.parse(JSON.stringify(hub.snapshot())); // as sent over BroadcastChannel
    const late = new CameraRig(); late.restore(snap);
    late.advanceTo(T0 + 9000); hub.advanceTo(T0 + 9000);
    expect(shortestDelta(hub.azimuthDeg, late.azimuthDeg)).toBeCloseTo(0, 6);
    expect(late.direction).toBe('ccw'); expect(late.speedDegPerSec).toBe(20);
  });
  it('pause and the preset animation are reproduced too (mid-animation snapshot)', () => {
    const hub = new CameraRig(); hub.setMode('fixed'); hub.advanceTo(T0); hub.moveTo(180);
    hub.advanceTo(T0 + 300);
    const other = new CameraRig(); other.restore(hub.snapshot());
    hub.advanceTo(T0 + 2000); other.advanceTo(T0 + 2000);
    expect(hub.azimuthDeg).toBe(180); expect(other.azimuthDeg).toBe(180);
    const p = new CameraRig(); p.advanceTo(T0); p.togglePause(); const q = new CameraRig(); q.restore(p.snapshot());
    q.advanceTo(T0 + 5000); expect(q.azimuthDeg).toBe(0); expect(q.paused).toBe(true);
  });
  it('step() is exact (no clamp) and never goes backwards in time', () => {
    const r = new CameraRig(); r.step(30); expect(r.azimuthDeg).toBeCloseTo(0, 6); // 12 deg/s * 30 s = 360
    r.advanceTo(T0); r.advanceTo(T0 - 500); r.advanceTo(T0 + 1000); expect(r.azimuthDeg).toBeCloseTo(12, 6);
  });
  it('an animation that ends inside a step continues orbiting with the leftover time', () => {
    const r = new CameraRig(); r.moveTo(90); r.step(0.35 + 1); // dur = max(0.35, 90/150)=0.6 s
    expect(r.moving).toBe(false);
    expect(r.azimuthDeg).toBeCloseTo(90 + 12 * (1.35 - 0.6), 6); // auto mode: 0.75 s of orbiting after the 0.6 s move
  });
});
