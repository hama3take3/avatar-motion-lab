import { describe, expect, it } from 'vitest';
import { EXPERIMENT_DEFAULTS as D, TEST_DEFAULTS, type ConditionId, type ExperimentState } from '../src/experiment/protocol';
import { History, MovingAverage, WindowMean } from '../src/experiment/monitor';
import { type ProtocolEvent, TrialRunner } from '../src/experiment/runner';
import { ExperimentSession, ORDERS, suggestOrderIndex } from '../src/experiment/session';

function harness(cond: ConditionId, cfg = D) {
  const applied: { t: number; s: ExperimentState }[] = [];
  const events: ProtocolEvent[] = [];
  const done: [string, string, number][] = [];
  let now = 0;
  const r = new TrialRunner(cfg, cond, {
    apply: (s) => applied.push({ t: now, s }), emit: (e) => events.push(e), finished: (st, reason, ms) => done.push([st, reason, ms]),
  });
  return { r, applied, events, done, at: (t: number) => { now = t; return r.update(1000 + t); }, start: () => { now = 0; r.start(1000); } };
}

describe('TrialRunner (no real time needed)', () => {
  it('runs the whole default trial with frame times only, emitting every event exactly once at the right time', () => {
    const h = harness('Forward'); h.start();
    for (let t = 0; t <= 241_000; t += 7) h.at(t); // ~143 fps
    expect(h.done).toEqual([['Completed', 'trial_completed', expect.any(Number)]]);
    const seq = h.events.map((e) => e.type);
    expect(seq).toEqual(['TRIAL_START', 'PRE_BASELINE_START', 'PRE_BASELINE_END', 'BASELINE_START', 'AVATAR_SHOW', 'BASELINE_END', 'RAMP_START', 'RAMP_END', 'HOLD_START', 'HOLD_END',
      'AVATAR_HIDE', 'AFTEREFFECT_START', 'MODIFICATION_RESET', 'AFTEREFFECT_END', 'TRIAL_END']);
    expect(new Set(seq).size).toBe(seq.length); // no duplicates
    for (const e of h.events) { expect(e.actualMs).toBeGreaterThanOrEqual(e.scheduledMs!); expect(e.actualMs - e.scheduledMs!).toBeLessThan(8); }
    expect(h.r.status).toBe('Completed');
  });

  it('does not depend on the update frequency: a 1 Hz timer gives the same sequence and applied states are valid', () => {
    const h = harness('Backward'); h.start();
    for (let t = 0; t <= 245_000; t += 1000) h.at(t);
    expect(h.events.map((e) => e.type).length).toBe(15);
    expect(h.events.at(-1)!.type).toBe('TRIAL_END');
  });

  it('the hide and the modification reset are applied in ONE state: the avatar is never visible with offset 0 after Hold', () => {
    const h = harness('Forward'); h.start();
    for (let t = 0; t <= 241_000; t += 3) h.at(t);
    let afterHold = false;
    for (const { s } of h.applied) {
      if (s.phase === 'AFTEREFFECT') afterHold = true;
      if (afterHold && s.phase !== 'COMPLETED') expect([s.display, s.offsetDeg, s.modEnabled]).toEqual(['blank', 0, false]);
      // and before the hide the avatar is only ever shown with the held offset while in Hold
      if (s.phase === 'HOLD') expect([s.display, s.offsetDeg]).toEqual(['modified', 10]);
    }
    // the first applied state at/after 180 s already is blank
    const first = h.applied.find((a) => a.s.trialElapsedMs >= 180_000)!;
    expect(first.s.display).toBe('blank');
  });

  it('the state is applied BEFORE the events of the same update (events see the new state already in effect)', () => {
    const order: string[] = [];
    const r = new TrialRunner(D, 'Forward', { apply: () => order.push('apply'), emit: (e) => order.push(e.type), finished: () => undefined });
    r.start(0); order.length = 0; r.update(30_000);
    expect(order.slice(0, 2)).toEqual(['apply', 'PRE_BASELINE_END']);
  });

  it('a late update (the window was busy) emits all events that are due, once, with scheduled != actual', () => {
    const h = harness('Forward'); h.start(); h.at(10);
    h.at(95_000); // jumps over PRE_BASELINE_END .. RAMP_START
    expect(h.events.map((e) => e.type)).toEqual(expect.arrayContaining(['BASELINE_START', 'AVATAR_SHOW', 'BASELINE_END', 'RAMP_START']));
    const show = h.events.find((e) => e.type === 'AVATAR_SHOW')!;
    expect(show.scheduledMs).toBe(30_000); expect(show.actualMs).toBe(95_000);
    h.at(95_001); h.at(95_002);
    expect(h.events.filter((e) => e.type === 'RAMP_START').length).toBe(1);
  });

  it('events carry the commanded state at their own moment (HOLD_END: held offset; AVATAR_HIDE: blank & 0)', () => {
    const h = harness('Forward'); h.start();
    for (let t = 0; t <= 181_000; t += 50) h.at(t);
    expect(h.events.find((e) => e.type === 'HOLD_END')!.state).toMatchObject({ offsetDeg: 10, avatarVisible: true });
    expect(h.events.find((e) => e.type === 'AVATAR_HIDE')!.state).toMatchObject({ offsetDeg: 0, avatarVisible: false });
    expect(h.events.find((e) => e.type === 'RAMP_START')!.state.offsetDeg).toBe(0);
  });

  it('Recovery mode events (no AVATAR_HIDE) and the unmodified avatar stays visible', () => {
    const h = harness('Forward', { ...D, postHoldMode: 'unmodified' }); h.start();
    for (let t = 0; t <= 241_000; t += 20) h.at(t);
    const types = h.events.map((e) => e.type);
    expect(types).not.toContain('AVATAR_HIDE'); expect(types).toContain('RECOVERY_START'); expect(types).toContain('RECOVERY_END');
    const rec = h.applied.filter((a) => a.s.phase === 'RECOVERY');
    expect(rec.length).toBeGreaterThan(100);
    for (const a of rec) expect([a.s.display, a.s.offsetDeg, a.s.modEnabled]).toEqual(['modified', 0, false]);
  });

  it('abort: safe state (blank, 0, disabled), TRIAL_ABORTED with reason, never completed, no further events', () => {
    const h = harness('Forward'); h.start();
    for (let t = 0; t <= 125_000; t += 100) h.at(t);
    h.r.abort('experimenter', 1000 + 125_100);
    expect(h.r.status).toBe('Aborted');
    expect(h.done).toEqual([['Aborted', 'experimenter', 125_100]]);
    expect(h.applied.at(-1)!.s).toMatchObject({ display: 'blank', offsetDeg: 0, modEnabled: false });
    const ab = h.events.at(-1)!;
    expect(ab).toMatchObject({ type: 'TRIAL_ABORTED', reason: 'experimenter', phase: 'HOLD' });
    const n = h.events.length; h.at(300_000); h.r.abort('again', 2000); h.r.fail('x', 2000);
    expect(h.events.length).toBe(n); expect(h.done.length).toBe(1);
    expect(h.events.some((e) => e.type === 'TRIAL_END')).toBe(false);
  });

  it('failure is distinguished from abort', () => {
    const h = harness('Control'); h.start(); h.at(5000);
    h.r.fail('motion capture stalled', 1000 + 5200);
    expect(h.r.status).toBe('Failed'); expect(h.events.at(-1)!.type).toBe('TRIAL_FAILED'); expect(h.done[0][0]).toBe('Failed');
  });

  it('the test protocol runs the same machine in 24 s', () => {
    const h = harness('Forward', TEST_DEFAULTS); h.start();
    for (let t = 0; t <= 25_000; t += 10) h.at(t);
    expect(h.events.at(-1)).toMatchObject({ type: 'TRIAL_END', scheduledMs: 24_000 });
  });
});

describe('ExperimentSession (condition order, attempts)', () => {
  it('six orders, each a permutation of the three conditions', () => {
    expect(ORDERS.length).toBe(6);
    for (const o of ORDERS) expect([...o].sort()).toEqual(['Backward', 'Control', 'Forward']);
    expect(new Set(ORDERS.map((o) => o.join())).size).toBe(6);
  });
  it('walks through the order; the next condition is selected after each completed trial but never started automatically', () => {
    const s = new ExperimentSession('P001', 'S1', 3); // Forward → Backward → Control
    expect(s.selected).toBe('Forward'); expect(s.trialNumber).toBe(1);
    const a = s.beginAttempt()!; expect(a.trialId).toBe('T01_Forward_A01');
    s.finish(a.trialId, 'Completed');
    expect(s.selected).toBe('Backward'); expect(s.completedConditions).toEqual(['Forward']); expect(s.remaining).toEqual(['Backward', 'Control']); expect(s.trialNumber).toBe(2);
    expect(s.attempts.filter((x) => x.status === 'Running').length).toBe(0); // nothing started by itself
    const b = s.beginAttempt()!; s.finish(b.trialId, 'Completed');
    const c = s.beginAttempt()!; expect(c.condition).toBe('Control'); s.finish(c.trialId, 'Completed');
    expect(s.finished).toBe(true); expect(s.beginAttempt()).toBeNull();
  });
  it('an aborted / failed trial is not completed: the same condition is retried with a new attempt id and trial id', () => {
    const s = new ExperimentSession('P001', 'S1', 0);
    const a1 = s.beginAttempt()!; s.finish(a1.trialId, 'Aborted', 'participant stopped');
    expect(s.completedConditions).toEqual([]); expect(s.selected).toBe('Control');
    const a2 = s.beginAttempt()!;
    expect(a2.condition).toBe('Control'); expect(a2.attemptId).toBe('A02'); expect(a2.trialId).not.toBe(a1.trialId); expect(a2.trialNumber).toBe(1);
    s.finish(a2.trialId, 'Failed', 'stall');
    expect(s.beginAttempt()!.attemptId).toBe('A03');
    expect(s.attempts.map((x) => x.status)).toEqual(['Aborted', 'Failed', 'Running']);
  });
  it('Next Condition moves among the unfinished conditions; the order is fixed once a trial is completed', () => {
    const s = new ExperimentSession('P', 'S', 0);
    expect(s.selectNext()).toBe('Forward'); expect(s.selectNext()).toBe('Backward'); expect(s.selectNext()).toBe('Control');
    expect(s.setOrder(5)).toBe(true); expect(s.selected).toBe('Backward');
    const a = s.beginAttempt()!; s.finish(a.trialId, 'Completed');
    expect(s.setOrder(0)).toBe(false); expect(s.locked).toBe(true);
    s.reset(); expect(s.completedConditions).toEqual([]); expect(s.setOrder(0)).toBe(true);
  });
  it('survives a reload (a trial that was running counts as aborted)', () => {
    const s = new ExperimentSession('P', 'S', 2);
    const a = s.beginAttempt()!; s.finish(a.trialId, 'Completed'); s.beginAttempt();
    const t = ExperimentSession.fromJSON(JSON.parse(JSON.stringify(s)))!;
    expect(t.completedConditions).toEqual(['Forward']); expect(t.attempts.at(-1)!.status).toBe('Aborted');
    expect(ExperimentSession.fromJSON({ orderIndex: 99 })).toBeNull();
  });
  it('suggests an order from the participant number (cycling through 6)', () => {
    expect([suggestOrderIndex('P001'), suggestOrderIndex('P006'), suggestOrderIndex('P007'), suggestOrderIndex('abc')]).toEqual([0, 5, 0, null]);
  });
});

describe('monitoring helpers', () => {
  it('WindowMean is time-weighted, ignores samples outside the window and does not bridge long gaps', () => {
    const w = new WindowMean(1000, 2000, 1000);
    w.add(900, 5); w.add(1000, 5); w.add(1500, 5); w.add(1600, 15); w.add(2100, 15); // [1000,1500)=5, [1500,1600)=5, [1600,2000)=15
    expect(w.mean).toBeCloseTo((5 * 600 + 15 * 400) / 1000, 9);
    expect(w.coverage).toBeCloseTo(1, 9);
    const g = new WindowMean(0, 1000, 250); g.add(0, 1); g.add(100, 1); g.add(800, 9); g.add(900, 9);
    expect(g.coverage).toBeLessThan(0.4); // the 700 ms gap is not filled in
  });
  it('uneven frame spacing does not bias the mean', () => {
    const w = new WindowMean(0, 1000);
    for (let t = 0; t < 500; t += 5) w.add(t, 0);  // dense low
    for (let t = 500; t <= 1100; t += 100) w.add(t, 10); // sparse high
    expect(w.mean).toBeCloseTo(5, 0);
  });
  it('MovingAverage covers the configured window only', () => {
    const m = new MovingAverage(3000);
    for (let t = 0; t <= 10_000; t += 10) m.push(t, t < 5000 ? 0 : 6);
    expect(m.value).toBeCloseTo(6, 6);
    const n = new MovingAverage(3000); for (let t = 0; t <= 4000; t += 10) n.push(t, t < 2000 ? 0 : 6);
    expect(n.value!).toBeGreaterThan(1.5); expect(n.value!).toBeLessThan(4.5);
  });
  it('History is bounded and decimated', () => {
    const h = new History(100, 50);
    for (let t = 0; t < 100_000; t += 7) h.push({ t, orig: 0, mod: 0, origAvg: null, modAvg: null, applied: 0 });
    expect(h.points.length).toBe(50); expect(h.points[1].t - h.points[0].t).toBeGreaterThanOrEqual(100);
  });
});

describe('ExperimentSession.discard', () => {
  it('an attempt that never started (recording refused) does not consume an attempt number', () => {
    const s = new ExperimentSession('P', 'S', 0);
    const a = s.beginAttempt()!; s.discard(a.trialId);
    expect(s.attempts.length).toBe(0); expect(s.beginAttempt()!.attemptId).toBe('A01');
  });
});
