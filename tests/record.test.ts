import { describe, expect, it } from 'vitest';
import { resolveMetricRig } from '../src/analysis/metrics';
import { EVENT_COLUMNS, MotionSchema, PRESENTATION_FRAME_COLUMNS, eventRow, presentationRow } from '../src/record/columns';
import { PoseConverter } from '../src/record/frame';
import { bool01, jointKeys, num, snake, text } from '../src/record/format';
import { type BridgeLink, RecordingSession, SeqTracker } from '../src/record/session';
import type { FrameSample, PresentationState } from '../src/record/types';
import { MotionPipeline } from '../src/motion/pipeline';
import { qFromAxisAngle } from '../src/motion/math';
import { DEFAULT_COORDS } from '../src/skeleton/coords';
import { SkeletonModel } from '../src/skeleton/SkeletonModel';

const NAMES = ['Hips', 'RightUpLeg', 'LeftUpLeg', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head'];
const PARENTS = [-1, 0, 0, 0, 3, 4, 5, 6];
const OFFS = [0, 1, 0, -0.1, 0, 0, 0.1, 0, 0, 0, 0.1, 0, 0, 0.15, 0, 0, 0.15, 0, 0, 0.2, 0, 0, 0.1, 0];
const OPTS = { coords: { ...DEFAULT_COORDS, unit: 'm' as const }, rootLock: false, lockBoneLengths: false };
const PRES: PresentationState = { participantConnected: true, content: 'modified', skeletonVisible: true, rootLock: false, cameraMode: 'auto', azimuthDeg: 12.5,
  elevationDeg: 10, distanceM: 3.1, lookAtHeightM: 0.9, orbitSpeedDps: 12, orbitDirection: 'cw', orbitPaused: false };

/** Build one FrameSample exactly the way the app does. */
function sampleFor(frameId: number, pipeline: MotionPipeline, model: SkeletonModel, conv: PoseConverter, t = 1_800_000_000_000 + frameId * 6): FrameSample {
  model.prepare(Float32Array.from(OFFS), Float32Array.from(NAMES.flatMap((_, i) => (i === 5 ? [Math.sin(frameId / 10) * 0.05, 0, 0, 1] : [0, 0, 0, 1]))), OPTS);
  model.solve(model.localQuat, model.worldPos, model.worldQuat);
  pipeline.process(model, t, true);
  model.solve(pipeline.modifiedLocalQuat, model.modifiedPos, model.modifiedQuat);
  const rig = resolveMetricRig(model.names, model.parents, model.usedPos);
  conv.update(model, pipeline.modifiedLocalQuat, OPTS.coords, rig.ok ? rig.rig : null);
  const info = pipeline.trunk.info;
  return {
    frameId, tBridgeMs: t, receivedEpochMs: t + 2, elapsedMs: t - 1_800_000_000_000, postureTime: [1, 2, 3, 4], missedBefore: 0, presentation: PRES,
    original: conv.original(model), modified: conv.modified(pipeline.modifiedLocalQuat),
    mod: { enabled: info.enabled, mode: pipeline.trunk.params.mode, gain: pipeline.trunk.params.gain, baselineDeg: info.baselineDeg, targetOffsetDeg: pipeline.trunk.params.offsetDeg,
      targetDeltaDeg: info.targetDeltaDeg, appliedDeltaDeg: info.deltaDeg, clamped: info.clamped, phase: 'static', ok: info.ok },
    modDeltaDeg: conv.modDelta,
    experiment: { conditionId: 'Forward', trialElapsedMs: t - 1_800_000_000_000, phase: 'RAMP', phaseElapsedMs: 1234.5, phaseRemainingMs: 20_000, targetOffsetDeg: 10,
      appliedOffsetDeg: info.deltaDeg, modificationMode: pipeline.trunk.params.mode, modificationEnabled: info.enabled, baselineReferenceDeg: info.baselineDeg,
      avatarVisible: true, participantDisplayMode: 'modified', postHoldMode: 'blank' },
  };
}
// minimal CSV reader (quotes + doubled quotes)
function parseCsv(textIn: string): string[][] {
  return textIn.split('\n').filter(Boolean).map((line) => {
    const out: string[] = []; let cur = ''; let q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
    }
    out.push(cur);
    return out;
  });
}

describe('formatting helpers', () => {
  it('numbers: fixed decimals, no NaN text, no negative zero', () => {
    expect(num(1.23456789, 6)).toBe('1.234568');
    expect(num(-1e-9, 6)).toBe('0.000000');
    expect(num(NaN, 3)).toBe(''); expect(num(null, 3)).toBe(''); expect(num(Infinity, 3)).toBe('');
    expect(bool01(true)).toBe('1'); expect(bool01(null)).toBe('');
  });
  it('text fields are quoted and cannot break a row', () => {
    expect(text('a,b')).toBe('"a,b"'); expect(text('say "hi"')).toBe('"say ""hi"""'); expect(text('line1\nline2')).toBe('line1 line2');
  });
  it('joint column names are readable snake_case and unique', () => {
    expect(snake('RightUpLeg')).toBe('right_up_leg'); expect(snake('mixamorig:LeftHandPinky3')).toBe('left_hand_pinky3');
    expect(snake('Hips')).toBe('hips'); expect(snake('Spine1')).toBe('spine1');
    expect(jointKeys(['A B', 'A_B', 'a-b'])).toEqual(['a_b', 'a_b_2', 'a_b_3']);
  });
});

describe('CSV layout (wide format, one row per motion frame)', () => {
  const o = new MotionSchema(NAMES, 'original'), m = new MotionSchema(NAMES, 'modified');
  it('original and modified share the same columns, the modified file adds the modification block', () => {
    expect(m.columns.slice(0, o.columns.length)).toEqual(o.columns);
    expect(m.columns.length).toBeGreaterThan(o.columns.length);
    expect(new Set(m.columns).size).toBe(m.columns.length); // unique names
    for (const c of ['frame_id', 'timestamp_utc', 'elapsed_ms', 'source_frame_id', 'hips_position_x', 'hips_local_quaternion_w', 'hips_world_quaternion_z',
      'right_up_leg_position_y', 'trunk_forward_lean_deg', 'left_elbow_flexion_deg', 'right_elbow_flexion_deg', 'left_knee_flexion_deg']) expect(o.columns, c).toContain(c);
    for (const c of ['mod_enabled', 'mod_mode', 'mod_gain', 'mod_baseline_deg', 'mod_trunk_applied_delta_deg', 'spine1_mod_delta_deg']) expect(m.columns, c).toContain(c);
    expect(o.columns).not.toContain('mod_enabled');
    expect(o.columns.length).toBe(7 + 8 * 11 + 15 + 12 + 14);
  });
  it('every row has exactly one value per column', () => {
    const conv = new PoseConverter(NAMES.length), model = new SkeletonModel(NAMES, PARENTS), p = new MotionPipeline();
    const s = sampleFor(100, p, model, conv);
    expect(o.row(s).trimEnd().split(',').length).toBe(o.columns.length);
    expect(m.row(s).trimEnd().split(',').length).toBe(m.columns.length);
    expect(o.row(s).endsWith('\n')).toBe(true);
    expect(o.row(s)).not.toMatch(/NaN|undefined|Infinity/);
  });
  it('timestamps are ISO 8601 UTC and the frame id is the shared key', () => {
    const conv = new PoseConverter(NAMES.length), model = new SkeletonModel(NAMES, PARENTS), p = new MotionPipeline();
    const s = sampleFor(7, p, model, conv);
    const ro = parseCsv(o.header + '\n' + o.row(s))[1], rm = parseCsv(m.header + '\n' + m.row(s))[1];
    expect(ro[0]).toBe('7'); expect(rm[0]).toBe('7');
    expect(ro[1]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(ro[1]).toBe(rm[1]); expect(ro[2]).toBe(rm[2]);
    expect(ro[4]).toBe('01:02:03.004'); // SDK posture time as source timestamp
    expect(ro[3]).toBe('');            // source frame id: not available from MocapApi
  });
});

describe('original vs modified rows', () => {
  const o = new MotionSchema(NAMES, 'original'), m = new MotionSchema(NAMES, 'modified');
  const row = (schema: MotionSchema, s: FrameSample) => { const r = parseCsv(schema.header + '\n' + schema.row(s)); return Object.fromEntries(schema.columns.map((c, i) => [c, r[1][i]])); };

  it('with no modification the shared skeleton columns are identical', () => {
    const conv = new PoseConverter(NAMES.length), model = new SkeletonModel(NAMES, PARENTS), p = new MotionPipeline();
    const s = sampleFor(1, p, model, conv);
    const a = row(o, s), b = row(m, s);
    for (const c of o.columns) {
      if (/_deg$|^pv_|^root_lock$/.test(c)) continue; // metrics are compared separately (also equal)
      expect(b[c], c).toBe(a[c]);
    }
    for (const c of o.columns.filter((c) => /_deg$/.test(c))) expect(b[c], c).toBe(a[c]);
    expect(b.mod_trunk_applied_delta_deg).toBe('0.0000');
    expect(b.spine1_mod_delta_deg).toBe('0.00000');
  });

  it('a modification shows up in the spine joints, the metrics and the recorded applied amounts', () => {
    const conv = new PoseConverter(NAMES.length), model = new SkeletonModel(NAMES, PARENTS), p = new MotionPipeline();
    p.trunk.setOffset(15);
    const s = sampleFor(2, p, model, conv);
    const a = row(o, s), b = row(m, s);
    expect(a.spine_local_quaternion_x).not.toBe(b.spine_local_quaternion_x);
    expect(a.neck_position_z).not.toBe(b.neck_position_z);
    expect(a.right_up_leg_local_quaternion_w).toBe(b.right_up_leg_local_quaternion_w); // untouched joints equal
    expect(a.hips_position_y).toBe(b.hips_position_y);
    expect(Number(b.trunk_lean_rel_pelvis_deg) - Number(a.trunk_lean_rel_pelvis_deg)).toBeCloseTo(15, 3);
    expect(b.mod_trunk_applied_delta_deg).toBe('15.0000');
    expect(b.mod_trunk_target_offset_deg).toBe('15.000');
    expect(b.mod_enabled).toBe('1'); expect(b.mod_mode).toBe('fixed'); expect(b.mod_phase).toBe('static');
    // the per-joint applied rotation is 15/3 deg on each of the three spine joints, 0 elsewhere
    expect(Number(b.spine_mod_delta_deg)).toBeCloseTo(5, 3); expect(Number(b.spine2_mod_delta_deg)).toBeCloseTo(5, 3);
    expect(Number(b.head_mod_delta_deg)).toBeCloseTo(0, 4); expect(Number(b.hips_mod_delta_deg)).toBeCloseTo(0, 4);
  });

  it('records the amount actually applied (after the safety bound / when disabled), not just the GUI target', () => {
    const conv = new PoseConverter(NAMES.length), model = new SkeletonModel(NAMES, PARENTS), p = new MotionPipeline();
    p.trunk.setOffset(30);
    p.trunk.params.mode = 'baseline'; p.trunk.params.gain = 2;
    p.trunk.baseline = { meanDeg: -100, stdDeg: 0, minDeg: 0, maxDeg: 0, samples: 1, durationMs: 1, capturedAtMs: 0 };
    const b = row(m, sampleFor(3, p, model, conv));
    expect(Number(b.mod_trunk_target_delta_deg)).toBeGreaterThan(90);
    expect(b.mod_trunk_applied_delta_deg).toBe('90.0000'); expect(b.mod_clamped).toBe('1');
    p.trunk.enabled = false;
    const d = row(m, sampleFor(4, p, model, conv));
    expect(d.mod_enabled).toBe('0'); expect(d.mod_trunk_applied_delta_deg).toBe('0.0000'); expect(d.mod_trunk_target_offset_deg).toBe('30.000');
  });

  it('recorded world coordinates are in the scene frame (yaw correction applied)', () => {
    const model = new SkeletonModel(NAMES, PARENTS), conv = new PoseConverter(NAMES.length), p = new MotionPipeline();
    const coords = { ...OPTS.coords, yawDeg: 90 };
    model.prepare(Float32Array.from(OFFS), Float32Array.from(NAMES.flatMap(() => [0, 0, 0, 1])), { ...OPTS, coords });
    model.solve(model.localQuat, model.worldPos, model.worldQuat);
    p.process(model, 0, true); model.solve(p.modifiedLocalQuat, model.modifiedPos, model.modifiedQuat);
    conv.update(model, p.modifiedLocalQuat, coords, null);
    const l = NAMES.indexOf('LeftUpLeg'); // model space +X (subject left) -> yaw 90 about Y -> -Z in the scene
    expect(model.worldPos[3 * l]).toBeCloseTo(0.1, 6);
    expect(conv.origPos[3 * l]).toBeCloseTo(0, 6); expect(conv.origPos[3 * l + 2]).toBeCloseTo(-0.1, 6);
    // rotation about Y by +90deg: world quaternion = yaw * identity
    expect(conv.origQuat[4 * l + 1]).toBeCloseTo(Math.SQRT1_2, 6);
    expect(qFromAxisAngle([0, 1, 0], Math.PI / 2)[1]).toBeCloseTo(Math.SQRT1_2, 6);
  });
});

describe('experiment columns (Phase 2.7)', () => {
  it('both files carry the experiment block; applied offset and the measured angular difference are separate', () => {
    const o = new MotionSchema(NAMES, 'original'), m = new MotionSchema(NAMES, 'modified');
    for (const c of ['condition_id', 'trial_elapsed_ms', 'phase', 'phase_elapsed_ms', 'phase_remaining_ms', 'target_offset_deg', 'applied_offset_deg', 'actual_angular_difference_deg',
      'modification_mode', 'modification_enabled', 'baseline_reference_deg', 'avatar_visible', 'participant_display_mode', 'post_hold_mode']) { expect(o.columns, c).toContain(c); expect(m.columns, c).toContain(c); }
    const conv = new PoseConverter(NAMES.length), model = new SkeletonModel(NAMES, PARENTS), p = new MotionPipeline();
    p.trunk.setOffsetExact(3.3333);
    const s = sampleFor(9, p, model, conv);
    const r = parseCsv(m.header + '\n' + m.row(s)); const row = Object.fromEntries(m.columns.map((c, i) => [c, r[1][i]]));
    expect(row.condition_id).toBe('Forward'); expect(row.phase).toBe('RAMP'); expect(row.phase_elapsed_ms).toBe('1234.500'); expect(row.phase_remaining_ms).toBe('20000.000');
    expect(row.target_offset_deg).toBe('10.000'); expect(row.applied_offset_deg).toBe('3.3333'); expect(row.actual_angular_difference_deg).toBe('3.3333');
    expect(row.avatar_visible).toBe('1'); expect(row.participant_display_mode).toBe('modified'); expect(row.post_hold_mode).toBe('blank');
    const ro = parseCsv(o.header + '\n' + o.row(s)); const orow = Object.fromEntries(o.columns.map((c, i) => [c, ro[1][i]]));
    expect(orow.actual_angular_difference_deg).toBe('3.3333'); expect(orow.phase).toBe('RAMP');
  });
  it('the offset is applied with fractional precision, not rounded to the slider step', () => {
    const p = new MotionPipeline(); p.trunk.setOffsetExact(1.6667); expect(p.trunk.params.offsetDeg).toBe(1.6667);
    p.trunk.setOffset(1.6667); expect(p.trunk.params.offsetDeg).toBe(2); // the manual slider path still rounds
    p.trunk.setOffsetExact(99); expect(p.trunk.params.offsetDeg).toBe(30);
  });
  it('events carry scheduled and actual trial time plus the experiment state; the context hook fills manual markers', async () => {
    const link = new FakeLink(); const rec = new RecordingSession(link, () => 5000);
    const p = rec.start(info); rec.onBridgeMessage({ type: 'rec_started', ok: true, path: '/x' }); await p;
    rec.eventContext = () => ({ phase: 'HOLD', conditionId: 'Forward', targetOffsetDeg: 10, appliedOffsetDeg: 10, avatarVisible: true, actualMs: 125_000 });
    rec.addEvent({ source: 'auto', type: 'AVATAR_HIDE', exp: { scheduledMs: 180_000, actualMs: 180_004.5, avatarVisible: false, appliedOffsetDeg: 0, phase: 'AFTEREFFECT' } });
    rec.addEvent({ source: 'user', type: 'marker', label: 'Participant Noticed Modification' });
    rec.flush();
    const ev = parseCsv(link.of('events.csv'));
    expect(ev[0].slice(9)).toEqual(['180000.000', '180004.500', 'AFTEREFFECT', 'Forward', '10.000', '0.0000', '0']);
    expect(ev[1].slice(9)).toEqual(['', '125000.000', 'HOLD', 'Forward', '10.000', '10.0000', '1']);
  });
  it('an event can carry an explicit time (e.g. the moment the Participant View rendered the hidden state)', async () => {
    const link = new FakeLink(); const rec = new RecordingSession(link, () => 5000);
    const p = rec.start(info); rec.onBridgeMessage({ type: 'rec_started', ok: true, path: '/x' }); await p; await Promise.resolve();
    const ev = rec.addEvent({ source: 'auto', type: 'AVATAR_HIDE_RENDERED', epochMs: 5003.25 })!;
    expect(ev.elapsedMs).toBeCloseTo(3.25, 6);
  });
});

describe('events / presentation rows', () => {
  it('event rows carry elapsed time, the latest frame id and JSON details', () => {
    const line = eventRow({ id: 3, epochMs: 1_800_000_001_500, elapsedMs: 1500.25, frameId: 42, source: 'user', type: 'marker', label: 'Baseline Start', value: 'a,b', details: { x: 1 } });
    const r = parseCsv(EVENT_COLUMNS.join(',') + '\n' + line)[1];
    expect(r.slice(0, 9)).toEqual(['3', '2027-01-15T08:00:01.500Z', '1500.250', '42', 'user', 'marker', 'Baseline Start', 'a,b', '{"x":1}']);
    expect(r.slice(9)).toEqual(['', '', '', '', '', '', '']); // no experiment context: empty cells
  });
  it('presentation rows are distinct from motion rows and carry the participant-side camera', () => {
    const line = presentationRow({ index: 5, epochMs: 1_800_000_000_500, frameId: 41, newFrame: true, frameAgeMs: 4.5, intervalMs: 16.7, content: 'modified',
      skeletonVisible: true, cameraMode: 'auto', azimuthDeg: 33.3, elevationDeg: 10, distanceM: 3.2, lookAtHeightM: 0.9, width: 1920, height: 1080, fullscreen: true }, 1_800_000_000_000);
    const r = parseCsv(PRESENTATION_FRAME_COLUMNS.join(',') + '\n' + line)[1];
    expect(r.length).toBe(PRESENTATION_FRAME_COLUMNS.length);
    expect(r[0]).toBe('5'); expect(r[2]).toBe('500.000'); expect(r[3]).toBe('41'); expect(r[4]).toBe('1');
  });
});

describe('SeqTracker (missing / duplicate / reset detection)', () => {
  it('counts gaps, duplicates and resets', () => {
    const t = new SeqTracker();
    expect(t.observe(10)).toEqual({ missedBefore: 0, duplicate: false, reset: false });
    expect(t.observe(11).missedBefore).toBe(0);
    expect(t.observe(15).missedBefore).toBe(3);
    expect(t.observe(15).duplicate).toBe(true);
    expect(t.observe(2).reset).toBe(true);
    expect(t.observe(3).missedBefore).toBe(0);
    expect([t.frames, t.missed, t.duplicates, t.resets]).toEqual([5, 3, 1, 1]);
  });
});

class FakeLink implements BridgeLink {
  sent: Record<string, unknown>[] = [];
  buffered = 0;
  open = true;
  send(o: Record<string, unknown>) { if (!this.open) return false; this.sent.push(o); return true; }
  bufferedAmount() { return this.buffered; }
  of(file: string) { return this.sent.filter((m) => m.type === 'rec_data' && m.file === file).map((m) => m.text as string).join(''); }
}
const info = { participant: 'P001', session: 'S1', trial: 'T1', condition: 'c', notes: '', root: '', names: NAMES, metadata: { a: 1 } };

describe('RecordingSession (streams to the bridge, bounded memory)', () => {
  async function startSession(clock: { t: number }) {
    const link = new FakeLink();
    const rec = new RecordingSession(link, () => clock.t);
    const p = rec.start(info);
    expect(link.sent[0].type).toBe('rec_start');
    rec.onBridgeMessage({ type: 'rec_started', ok: true, path: '/rec/P001/S1/T1_x' });
    expect((await p).ok).toBe(true);
    return { link, rec };
  }

  it('start sends headers for all four files; refuses a second start; refuses without a skeleton', async () => {
    const clock = { t: 1000 };
    const { link, rec } = await startSession(clock);
    const files = (link.sent[0].files as Record<string, string>);
    expect(Object.keys(files).sort()).toEqual(['events.csv', 'modified_motion.csv', 'original_motion.csv', 'presentation_frames.csv']);
    expect(files['original_motion.csv'].split(',')[0]).toBe('frame_id');
    expect((link.sent[0].metadata as { csv_schema_version: number }).csv_schema_version).toBe(2);
    expect((await rec.start(info)).ok).toBe(false);
    expect((await new RecordingSession(new FakeLink()).start({ ...info, names: [] })).error).toMatch(/no skeleton/);
  });

  it('start failure from the bridge leaves the recorder idle and reports the error', async () => {
    const link = new FakeLink(); const rec = new RecordingSession(link);
    const p = rec.start(info); rec.onBridgeMessage({ type: 'rec_started', ok: false, error: 'recording folder already exists' });
    expect(await p).toMatchObject({ ok: false, error: 'recording folder already exists' });
    expect(rec.state).toBe('idle'); expect(rec.error).toMatch(/already exists/);
    expect((await new RecordingSession({ send: () => false, bufferedAmount: () => 0 }).start(info)).error).toMatch(/not connected/);
  });

  it('streams rows in batches (memory stays bounded), pairs original/modified by frame id, flushes on stop', async () => {
    const clock = { t: 5000 };
    const { link, rec } = await startSession(clock);
    const conv = new PoseConverter(NAMES.length), model = new SkeletonModel(NAMES, PARENTS), pipe = new MotionPipeline();
    let maxBuffered = 0;
    for (let i = 0; i < 1000; i++) {
      clock.t += 6.7; // ~150 fps
      const r = rec.observeFrame(i);
      expect(r.accept).toBe(true);
      rec.addFrame(sampleFor(i, pipe, model, conv));
      // what is waiting in the page's buffers (not yet sent)
      const sentRows = link.of('original_motion.csv').split('\n').length - 1;
      maxBuffered = Math.max(maxBuffered, i + 1 - sentRows);
    }
    expect(maxBuffered).toBeLessThan(40); // < ~100 ms worth of rows is ever held back
    expect(link.sent.filter((m) => m.type === 'rec_data').length).toBeGreaterThan(20); // periodic writes, not one big save at the end
    const stop = rec.stop();
    rec.onBridgeMessage({ type: 'rec_stopped', ok: true, rows: { 'original_motion.csv': 1000 }, completed: true });
    expect((await stop).ok).toBe(true);
    const orig = link.of('original_motion.csv').trimEnd().split('\n'), mod = link.of('modified_motion.csv').trimEnd().split('\n');
    expect(orig.length).toBe(1000); expect(mod.length).toBe(1000);
    expect(orig.map((l) => l.split(',')[0])).toEqual(mod.map((l) => l.split(',')[0])); // same frame ids, same order
    expect(orig.map((l) => l.split(',')[1])).toEqual(mod.map((l) => l.split(',')[1])); // same timestamps
    const end = link.sent.find((m) => m.type === 'rec_stop') as { final: Record<string, number>; completed: boolean };
    expect(end.final.frames_recorded).toBe(1000); expect(end.final.frames_missed).toBe(0); expect(end.completed).toBe(true);
    expect(rec.state).toBe('idle');
  });

  it('detects missing and duplicate frames, and writes a system event for the gap', async () => {
    const clock = { t: 0 };
    const { link, rec } = await startSession(clock);
    const conv = new PoseConverter(NAMES.length), model = new SkeletonModel(NAMES, PARENTS), pipe = new MotionPipeline();
    const feed = (seq: number) => {
      clock.t += 7;
      const r = rec.observeFrame(seq);
      if (r.accept) rec.addFrame({ ...sampleFor(seq, pipe, model, conv), missedBefore: r.missedBefore });
    };
    [1, 2, 3, 7, 7, 8].forEach(feed);
    rec.flush();
    expect([rec.seq.frames, rec.seq.missed, rec.seq.duplicates]).toEqual([5, 3, 1]);
    const rows = link.of('original_motion.csv').trimEnd().split('\n').map((l) => l.split(','));
    expect(rows.map((r) => r[0])).toEqual(['1', '2', '3', '7', '8']);
    expect(rows[3][6]).toBe('3'); expect(rows[4][6]).toBe('0'); // frames_missed_before
    expect(link.of('events.csv')).toContain('frames_missed');
  });

  it('events are stamped with the elapsed time and the latest frame id; the last frame id is empty before any frame', async () => {
    const clock = { t: 10_000 };
    const { link, rec } = await startSession(clock);
    clock.t += 250;
    rec.addEvent({ source: 'user', type: 'marker', label: 'Baseline Start' });
    const conv = new PoseConverter(NAMES.length), model = new SkeletonModel(NAMES, PARENTS), pipe = new MotionPipeline();
    rec.observeFrame(77); rec.addFrame(sampleFor(77, pipe, model, conv));
    clock.t += 500;
    rec.addEvent({ source: 'auto', type: 'modification_param_changed', label: 'offset', value: '12', details: { from: 0, to: 12 } });
    rec.flush();
    const ev = parseCsv(link.of('events.csv'));
    expect(ev[0][4]).toBe('user'); expect(ev[0][2]).toBe('250.000'); expect(ev[0][3]).toBe('');
    expect(ev[1][3]).toBe('77'); expect(ev[1][2]).toBe('750.000'); expect(ev[1][8]).toBe('{"from":0,"to":12}');
    expect(rec.recent[0].type).toBe('modification_param_changed');
  });

  it('keeps recording when the Participant View side channel is silent; presentation rows go to their own file', async () => {
    const clock = { t: 0 };
    const { link, rec } = await startSession(clock);
    rec.addRenderReports([{ index: 1, epochMs: 5, frameId: 3, newFrame: true, frameAgeMs: 1, intervalMs: 16, content: 'modified', skeletonVisible: true, cameraMode: 'auto',
      azimuthDeg: 1, elevationDeg: 2, distanceM: 3, lookAtHeightM: 1, width: 10, height: 10, fullscreen: false }]);
    rec.flush();
    expect(link.of('presentation_frames.csv').trim().split('\n').length).toBe(1);
    expect(link.of('original_motion.csv')).toBe('');
  });

  it('ignores render reports from before the recording started', async () => {
    const clock = { t: 10_000 };
    const { link, rec } = await startSession(clock);
    const row = (epochMs: number) => ({ index: 1, epochMs, frameId: 3, newFrame: true, frameAgeMs: 1, intervalMs: 16, content: 'modified', skeletonVisible: true, cameraMode: 'auto',
      azimuthDeg: 1, elevationDeg: 2, distanceM: 3, lookAtHeightM: 1, width: 10, height: 10, fullscreen: false });
    rec.addRenderReports([row(9_000), row(10_500)]);
    rec.flush();
    expect(link.of('presentation_frames.csv').trim().split('\n').length).toBe(1);
  });

  it('reports a write error from the bridge as an event and an error message', async () => {
    const { rec, link } = await startSession({ t: 0 });
    rec.onBridgeStatus({ files: { 'original_motion.csv': { rows: 5, bytes: 100 } }, error: 'OSError: [Errno 28] No space left on device', free_bytes: 0, queued_bytes: 0, dropped_rows: 12, warnings: [] });
    expect(rec.error).toMatch(/No space left/);
    rec.flush();
    expect(link.of('events.csv')).toContain('write_error');
    expect(rec.bridge?.dropped).toBe(12);
  });

  it('flags a write backlog and survives a lost connection (the bridge closes the files as interrupted)', async () => {
    const { rec, link } = await startSession({ t: 0 });
    link.buffered = 32 * 1024 * 1024;
    rec.addEvent({ source: 'user', type: 'm' }); rec.flush();
    expect(rec.backlog).toBe(true);
    rec.onLinkLost();
    expect(rec.state).toBe('idle'); expect(rec.error).toMatch(/interrupted/);
    expect(rec.addEvent({ source: 'user', type: 'm' })).toBeNull();
  });
});
