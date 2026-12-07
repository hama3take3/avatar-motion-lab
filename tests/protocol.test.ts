import { describe, expect, it } from 'vitest';
import { EXPERIMENT_DEFAULTS as D, TEST_DEFAULTS, analysisWindows, evaluate, scheduledEvents, schedule, targetOffset, totalSec, validateConfig, type ProtocolConfig } from '../src/experiment/protocol';

const at = (s: number, cond: 'Control' | 'Forward' | 'Backward' = 'Forward', c: ProtocolConfig = D) => evaluate(c, cond, s * 1000);

describe('defaults and schedule', () => {
  it('240 s in five phases with the specified boundaries and avatar visibility', () => {
    expect(totalSec(D)).toBe(240);
    expect(schedule(D).map((s) => [s.id, s.startMs / 1000, s.endMs / 1000, s.avatarVisible])).toEqual([
      ['PRE_BASELINE', 0, 30, false], ['BASELINE', 30, 90, true], ['RAMP', 90, 120, true], ['HOLD', 120, 180, true], ['AFTEREFFECT', 180, 240, false]]);
    expect([targetOffset(D, 'Control'), targetOffset(D, 'Forward'), targetOffset(D, 'Backward')]).toEqual([0, 10, -10]);
    expect(validateConfig(D)).toEqual([]);
  });
  it('total duration follows the phase settings', () => {
    expect(totalSec({ ...D, preBaselineSec: 10, rampSec: 15 })).toBe(10 + 60 + 15 + 60 + 60);
  });
  it('rejects invalid settings', () => {
    expect(validateConfig({ ...D, rampSec: 0 }).length).toBe(1);
    expect(validateConfig({ ...D, forwardOffsetDeg: 45 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...D, forwardOffsetDeg: -5 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...D, backwardOffsetDeg: 5 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...D, preBaselineSec: NaN }).length).toBe(1);
  });
  it('the test protocol is short and marked as test', () => {
    expect(TEST_DEFAULTS.kind).toBe('test'); expect(totalSec(TEST_DEFAULTS)).toBe(24); expect(D.kind).toBe('experiment');
  });
});

describe('phase states and display', () => {
  it('Pre-baseline: avatar hidden, no modification; Baseline: avatar shown, 0 deg', () => {
    for (const t of [0, 10, 29.999]) { const s = at(t); expect(s).toMatchObject({ phase: 'PRE_BASELINE', display: 'blank', avatarVisible: false, offsetDeg: 0, modEnabled: false }); }
    for (const t of [30, 60, 89.999]) { const s = at(t); expect(s).toMatchObject({ phase: 'BASELINE', display: 'modified', avatarVisible: true, offsetDeg: 0, modEnabled: false }); }
  });
  it('Ramp is linear from 0 to the target (table of the specification)', () => {
    const table: [number, number][] = [[0, 0], [5, 1.6667], [10, 3.3333], [15, 5], [20, 6.6667], [25, 8.3333], [29.999, 9.9997]];
    for (const [t, v] of table) expect(at(90 + t).offsetDeg).toBeCloseTo(v, 3);
    expect(at(90).phase).toBe('RAMP'); expect(at(120).phase).toBe('HOLD');
    expect(at(105, 'Backward').offsetDeg).toBeCloseTo(-5, 9);
    expect(at(105, 'Control').offsetDeg).toBe(0);
    expect(at(100).modEnabled).toBe(true); expect(at(100, 'Control').modEnabled).toBe(false);
  });
  it('progress = clamp(phaseElapsed / rampDuration, 0, 1) and the offset is fractional (not rounded to the slider step)', () => {
    expect(at(95).rampProgress).toBeCloseTo(5 / 30, 9);
    expect(at(95).offsetDeg).not.toBe(Math.round(at(95).offsetDeg));
  });
  it('Hold keeps the target; the avatar stays visible', () => {
    for (const t of [120, 150, 179.999]) expect(at(t)).toMatchObject({ phase: 'HOLD', offsetDeg: 10, modEnabled: true, display: 'modified' });
    expect(at(150, 'Backward').offsetDeg).toBe(-10); expect(at(150, 'Control')).toMatchObject({ offsetDeg: 0, modEnabled: false, display: 'modified' });
  });
  it('Aftereffect: hide the avatar AND remove the modification in the same state (no unmodified avatar ever)', () => {
    for (const cond of ['Control', 'Forward', 'Backward'] as const) {
      for (const t of [180, 200, 239.999]) expect(at(t, cond)).toMatchObject({ phase: 'AFTEREFFECT', display: 'blank', avatarVisible: false, offsetDeg: 0, modEnabled: false });
    }
    // across the whole trial: whenever the avatar is shown with a modification that was zeroed, that is only Baseline / Recovery
    for (let t = 0; t < 240; t += 0.05) {
      const s = at(t);
      if (s.phase === 'AFTEREFFECT') expect(s.display).toBe('blank');
    }
  });
  it('Recovery mode: the unmodified avatar stays visible after Hold with the modification reset to 0', () => {
    const c = { ...D, postHoldMode: 'unmodified' as const };
    expect(at(179.999, 'Forward', c)).toMatchObject({ phase: 'HOLD', offsetDeg: 10 });
    expect(at(180, 'Forward', c)).toMatchObject({ phase: 'RECOVERY', display: 'modified', avatarVisible: true, offsetDeg: 0, modEnabled: false });
    expect(at(239.9, 'Backward', c).display).toBe('modified');
  });
  it('before / after the trial: blank and unmodified', () => {
    expect(at(-1)).toMatchObject({ phase: 'IDLE', display: 'blank', offsetDeg: 0, modEnabled: false });
    expect(at(240)).toMatchObject({ phase: 'COMPLETED', display: 'blank', offsetDeg: 0, modEnabled: false, phaseRemainingMs: 0 });
  });
  it('phase elapsed / remaining add up', () => {
    const s = at(100);
    expect(s.phaseElapsedMs).toBe(10_000); expect(s.phaseRemainingMs).toBe(20_000); expect(s.trialElapsedMs).toBe(100_000);
  });
  it('custom durations move every boundary', () => {
    const c = { ...D, preBaselineSec: 5, baselineSec: 10, rampSec: 4, holdSec: 8, postHoldSec: 6 }; // 5 | 15 | 19 | 27 | 33
    const ph = (s: number) => evaluate(c, 'Forward', s * 1000);
    expect(ph(4.999).phase).toBe('PRE_BASELINE'); expect(ph(5).phase).toBe('BASELINE'); expect(ph(15).phase).toBe('RAMP');
    expect(ph(17).offsetDeg).toBeCloseTo(5, 9); expect(ph(19).phase).toBe('HOLD'); expect(ph(19).display).toBe('modified');
    expect(ph(27).phase).toBe('AFTEREFFECT'); expect(ph(27).display).toBe('blank'); expect(ph(33).phase).toBe('COMPLETED');
  });
});

describe('scheduled events', () => {
  const list = scheduledEvents(D);
  it('default (Blank) list matches the specification, in order', () => {
    expect(list.map((e) => [e.type, e.tMs / 1000])).toEqual([
      ['TRIAL_START', 0], ['PRE_BASELINE_START', 0], ['PRE_BASELINE_END', 30], ['BASELINE_START', 30], ['AVATAR_SHOW', 30], ['BASELINE_END', 90], ['RAMP_START', 90],
      ['RAMP_END', 120], ['HOLD_START', 120], ['HOLD_END', 180], ['AVATAR_HIDE', 180], ['AFTEREFFECT_START', 180], ['MODIFICATION_RESET', 180], ['AFTEREFFECT_END', 240], ['TRIAL_END', 240]]);
  });
  it('Recovery mode: RECOVERY_START/END, and no AVATAR_HIDE at Hold end', () => {
    const r = scheduledEvents({ ...D, postHoldMode: 'unmodified' }).map((e) => e.type);
    expect(r).not.toContain('AVATAR_HIDE'); expect(r).not.toContain('AFTEREFFECT_START');
    expect(r).toEqual(expect.arrayContaining(['RECOVERY_START', 'RECOVERY_END', 'MODIFICATION_RESET', 'TRIAL_END']));
  });
  it('changing the durations moves the events', () => {
    const e = scheduledEvents({ ...D, preBaselineSec: 10, holdSec: 20 });
    expect(e.find((x) => x.type === 'AVATAR_SHOW')!.tMs).toBe(10_000);
    expect(e.find((x) => x.type === 'HOLD_END')!.tMs).toBe(10_000 + 60_000 + 30_000 + 20_000);
    expect(e.find((x) => x.type === 'TRIAL_END')!.tMs).toBe(10_000 + 60_000 + 30_000 + 20_000 + 60_000);
  });
  it('Baseline Reference mode adds the reference-capture start at the beginning of the last 30 s of Baseline', () => {
    const e = scheduledEvents({ ...D, modMethod: 'baseline' }).find((x) => x.type === 'BASELINE_REFERENCE_START')!;
    expect(e.tMs).toBe(60_000);
    expect(scheduledEvents(D).some((x) => x.type === 'BASELINE_REFERENCE_START')).toBe(false);
  });
  it('END events look up the state just before the boundary (HOLD_END shows the held offset, not 0)', () => {
    const e = list.find((x) => x.type === 'HOLD_END')!;
    expect(evaluate(D, 'Forward', e.evalMs).offsetDeg).toBe(10);
    const h = list.find((x) => x.type === 'AVATAR_HIDE')!;
    expect(evaluate(D, 'Forward', h.evalMs)).toMatchObject({ avatarVisible: false, offsetDeg: 0 });
  });
});

describe('analysis windows', () => {
  it('defaults: [start, end) in trial elapsed time', () => {
    expect(analysisWindows(D).map((w) => [w.id, w.startMs / 1000, w.endMs / 1000, w.truncated])).toEqual([
      ['pre_baseline_last_20s', 10, 30, false], ['baseline_last_30s', 60, 90, false], ['ramp', 90, 120, false], ['hold_last_30s', 150, 180, false],
      ['aftereffect_0_5s', 180, 185, false], ['aftereffect_5_15s', 185, 195, false], ['aftereffect_15_30s', 195, 210, false], ['aftereffect_30_60s', 210, 240, false]]);
  });
  it('shorter phases cut the window at the phase boundary and never borrow time from another phase', () => {
    const w = analysisWindows({ ...D, preBaselineSec: 12, holdSec: 20, postHoldSec: 12 });
    const get = (id: string) => w.find((x) => x.id === id)!;
    expect(get('pre_baseline_last_20s')).toMatchObject({ startMs: 0, endMs: 12_000, truncated: true });
    expect(get('hold_last_30s')).toMatchObject({ truncated: true });
    expect(get('hold_last_30s').startMs).toBe(12_000 + 60_000 + 30_000);
    expect(get('aftereffect_5_15s')).toMatchObject({ truncated: true, endMs: 134_000 });
    expect(w.some((x) => x.id === 'aftereffect_15_30s' || x.id === 'aftereffect_30_60s')).toBe(false); // do not exist in this protocol
    for (const x of w) expect(x.endMs).toBeLessThanOrEqual(totalSec({ ...D, preBaselineSec: 12, holdSec: 20, postHoldSec: 12 }) * 1000);
  });
  it('Recovery windows are named Recovery and carry no hide anchor', () => {
    const w = analysisWindows({ ...D, postHoldMode: 'unmodified' });
    expect(w.some((x) => x.id === 'recovery_0_5s')).toBe(true); expect(w.some((x) => x.hideAnchor)).toBe(false);
    expect(analysisWindows(D).find((x) => x.id === 'aftereffect_0_5s')!.hideAnchor).toEqual({ startOffsetMs: 0, endOffsetMs: 5000 });
  });
});
