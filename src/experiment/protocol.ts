/**
 * Experiment protocol (Phase 2.7): a PURE description of one trial.
 * Everything here is a function of the trial elapsed time (ms), so state transitions, the ramp, the
 * display state and the event times can be tested without waiting in real time.
 *
 *   PRE_BASELINE -> BASELINE -> RAMP -> HOLD -> AFTEREFFECT (blank) | RECOVERY (unmodified avatar)
 */
export type ConditionId = 'Control' | 'Forward' | 'Backward';
export const CONDITIONS: ConditionId[] = ['Control', 'Forward', 'Backward'];
export const CONDITION_NAMES: Record<ConditionId, string> = { Control: 'No Modification', Forward: 'Forward Lean', Backward: 'Backward Lean' };

export type PostHoldMode = 'blank' | 'unmodified';
export type ModMethod = 'fixed' | 'baseline';
export type PhaseId = 'PRE_BASELINE' | 'BASELINE' | 'RAMP' | 'HOLD' | 'AFTEREFFECT' | 'RECOVERY';
export type StatePhase = PhaseId | 'IDLE' | 'COMPLETED';

export interface ProtocolConfig {
  /** 'test' = shortened protocol for development; recorded in the metadata */
  kind: 'experiment' | 'test';
  target: 'trunk_forward_lean';
  forwardOffsetDeg: number;
  backwardOffsetDeg: number;
  preBaselineSec: number;
  baselineSec: number;
  rampSec: number;
  holdSec: number;
  postHoldSec: number;
  postHoldMode: PostHoldMode;
  rampProfile: 'linear';
  /** which existing modification algorithm is driven (the algorithm itself is unchanged) */
  modMethod: ModMethod;
  /** Baseline Reference mode only */
  gain: number;
  /** the reference posture is the mean over the LAST n seconds of Baseline */
  baselineRefSec: number;
  /** pre-baseline reference window (last n seconds), recorded separately from the baseline reference */
  preBaselineRefSec: number;
  /** monitoring only (never applied to recorded data) */
  movingAverageSec: number;
}

export const EXPERIMENT_DEFAULTS: ProtocolConfig = {
  kind: 'experiment', target: 'trunk_forward_lean', forwardOffsetDeg: 10, backwardOffsetDeg: -10,
  preBaselineSec: 30, baselineSec: 60, rampSec: 30, holdSec: 60, postHoldSec: 60, postHoldMode: 'blank', rampProfile: 'linear',
  modMethod: 'fixed', gain: 1, baselineRefSec: 30, preBaselineRefSec: 20, movingAverageSec: 3,
};
/** Short protocol for development (24 s). Clearly marked as 'test' in the metadata. */
export const TEST_DEFAULTS: ProtocolConfig = { ...EXPERIMENT_DEFAULTS, kind: 'test', preBaselineSec: 3, baselineSec: 6, rampSec: 3, holdSec: 6, postHoldSec: 6, baselineRefSec: 3, preBaselineRefSec: 2 };

export const OFFSET_LIMIT_DEG = 30;

export function validateConfig(c: ProtocolConfig): string[] {
  const e: string[] = [];
  const dur: [string, number][] = [['Pre-baseline', c.preBaselineSec], ['Baseline', c.baselineSec], ['Ramp', c.rampSec], ['Hold', c.holdSec], ['Aftereffect/Recovery', c.postHoldSec]];
  for (const [n, v] of dur) if (!Number.isFinite(v) || v <= 0 || v > 3600) e.push(`${n} の時間は 0 より大きく 3600 秒以下にしてください`);
  for (const [n, v] of [['Forward Offset', c.forwardOffsetDeg], ['Backward Offset', c.backwardOffsetDeg]] as const) {
    if (!Number.isFinite(v) || Math.abs(v) > OFFSET_LIMIT_DEG) e.push(`${n} は ±${OFFSET_LIMIT_DEG}° 以内にしてください`);
  }
  if (c.forwardOffsetDeg < 0) e.push('Forward Offset は 0 以上（前傾を増やす向き）にしてください');
  if (c.backwardOffsetDeg > 0) e.push('Backward Offset は 0 以下（前傾を減らす向き）にしてください');
  if (c.modMethod === 'baseline' && !(c.gain >= 0 && c.gain <= 2)) e.push('Gain は 0〜2 にしてください');
  if (!(c.baselineRefSec > 0)) e.push('Baseline 基準区間は 0 より大きくしてください');
  if (!(c.movingAverageSec > 0 && c.movingAverageSec <= 60)) e.push('移動平均の幅は 0 より大きく 60 秒以下にしてください');
  return e;
}

export const totalMs = (c: ProtocolConfig): number => Math.round((c.preBaselineSec + c.baselineSec + c.rampSec + c.holdSec + c.postHoldSec) * 1000);
export const totalSec = (c: ProtocolConfig): number => totalMs(c) / 1000;
export const targetOffset = (c: ProtocolConfig, cond: ConditionId): number => (cond === 'Control' ? 0 : cond === 'Forward' ? c.forwardOffsetDeg : c.backwardOffsetDeg);
export const postPhase = (c: ProtocolConfig): PhaseId => (c.postHoldMode === 'blank' ? 'AFTEREFFECT' : 'RECOVERY');

export interface PhaseSpan { id: PhaseId; startMs: number; endMs: number; avatarVisible: boolean }
export function schedule(c: ProtocolConfig): PhaseSpan[] {
  const a = Math.round(c.preBaselineSec * 1000), b = a + Math.round(c.baselineSec * 1000), r = b + Math.round(c.rampSec * 1000),
    h = r + Math.round(c.holdSec * 1000), z = h + Math.round(c.postHoldSec * 1000);
  return [
    { id: 'PRE_BASELINE', startMs: 0, endMs: a, avatarVisible: false },
    { id: 'BASELINE', startMs: a, endMs: b, avatarVisible: true },
    { id: 'RAMP', startMs: b, endMs: r, avatarVisible: true },
    { id: 'HOLD', startMs: r, endMs: h, avatarVisible: true },
    { id: postPhase(c), startMs: h, endMs: z, avatarVisible: c.postHoldMode === 'unmodified' },
  ];
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export interface ExperimentState {
  phase: StatePhase;
  phaseIndex: number;
  trialElapsedMs: number;
  totalMs: number;
  phaseStartMs: number;
  phaseElapsedMs: number;
  phaseRemainingMs: number;
  /** 0..1 inside the Ramp, otherwise 0 (or 1 after it) */
  rampProgress: number;
  /** the modification offset COMMANDED for this instant (degrees, fractional) */
  offsetDeg: number;
  /** false = the modifier passes the motion through unchanged (faithful reproduction) */
  modEnabled: boolean;
  avatarVisible: boolean;
  /** what the Participant View must show */
  display: 'modified' | 'blank';
}

/**
 * The complete commanded state at trial time `tMs`. Display state and modification are derived
 * together, so they can never disagree (e.g. an unmodified avatar can not appear at the end of Hold).
 * The modifier is enabled only while a non-zero modification is being applied (Ramp / Hold of
 * Forward / Backward): in every other phase and in the whole Control condition the motion is
 * reproduced faithfully whatever Gain / reference posture are configured.
 */
export function evaluate(c: ProtocolConfig, cond: ConditionId, tMs: number): ExperimentState {
  const total = totalMs(c);
  const base = { totalMs: total, rampProgress: 0, offsetDeg: 0, modEnabled: false, avatarVisible: false, display: 'blank' as const };
  if (tMs < 0) return { ...base, phase: 'IDLE', phaseIndex: -1, trialElapsedMs: tMs, phaseStartMs: 0, phaseElapsedMs: 0, phaseRemainingMs: 0 };
  if (tMs >= total) return { ...base, phase: 'COMPLETED', phaseIndex: 5, trialElapsedMs: tMs, phaseStartMs: total, phaseElapsedMs: 0, phaseRemainingMs: 0 };
  const spans = schedule(c);
  const idx = spans.findIndex((s) => tMs >= s.startMs && tMs < s.endMs);
  const s = spans[idx];
  const tgt = targetOffset(c, cond);
  let offset = 0, enabled = false, progress = 0;
  if (s.id === 'RAMP') {
    // progress = clamp(phaseElapsed / rampDuration, 0, 1); currentOffset = target * progress
    progress = clamp((tMs - s.startMs) / (s.endMs - s.startMs), 0, 1);
    offset = tgt * progress; enabled = tgt !== 0;
  } else if (s.id === 'HOLD') { progress = 1; offset = tgt; enabled = tgt !== 0; }
  return {
    phase: s.id, phaseIndex: idx, trialElapsedMs: tMs, totalMs: total, phaseStartMs: s.startMs, phaseElapsedMs: tMs - s.startMs, phaseRemainingMs: s.endMs - tMs,
    rampProgress: progress, offsetDeg: offset, modEnabled: enabled, avatarVisible: s.avatarVisible, display: s.avatarVisible ? 'modified' : 'blank',
  };
}

// ---------------------------------------------------------------- scheduled events
export interface ScheduledEvent {
  index: number;
  type: string;
  /** scheduled trial elapsed time */
  tMs: number;
  phase: PhaseId;
  /** instant used to look up the commanded state that belongs to this event (END events: just before the boundary) */
  evalMs: number;
}

export function scheduledEvents(c: ProtocolConfig): ScheduledEvent[] {
  const [pre, base, ramp, hold, post] = schedule(c);
  const blank = c.postHoldMode === 'blank';
  const P = post.id;
  const list: Omit<ScheduledEvent, 'index'>[] = [
    { type: 'TRIAL_START', tMs: 0, phase: 'PRE_BASELINE', evalMs: 0 },
    { type: 'PRE_BASELINE_START', tMs: 0, phase: 'PRE_BASELINE', evalMs: 0 },
    { type: 'PRE_BASELINE_END', tMs: pre.endMs, phase: 'PRE_BASELINE', evalMs: pre.endMs - 1 },
    { type: 'BASELINE_START', tMs: base.startMs, phase: 'BASELINE', evalMs: base.startMs },
    { type: 'AVATAR_SHOW', tMs: base.startMs, phase: 'BASELINE', evalMs: base.startMs },
  ];
  if (c.modMethod === 'baseline') {
    list.push({ type: 'BASELINE_REFERENCE_START', tMs: Math.max(base.startMs, base.endMs - Math.round(c.baselineRefSec * 1000)), phase: 'BASELINE', evalMs: base.endMs - 1 });
  }
  list.push(
    { type: 'BASELINE_END', tMs: base.endMs, phase: 'BASELINE', evalMs: base.endMs - 1 },
    { type: 'RAMP_START', tMs: ramp.startMs, phase: 'RAMP', evalMs: ramp.startMs },
    { type: 'RAMP_END', tMs: ramp.endMs, phase: 'RAMP', evalMs: ramp.endMs - 1 },
    { type: 'HOLD_START', tMs: hold.startMs, phase: 'HOLD', evalMs: hold.startMs },
    { type: 'HOLD_END', tMs: hold.endMs, phase: 'HOLD', evalMs: hold.endMs - 1 },
  );
  if (blank) list.push({ type: 'AVATAR_HIDE', tMs: post.startMs, phase: P, evalMs: post.startMs });
  list.push(
    { type: blank ? 'AFTEREFFECT_START' : 'RECOVERY_START', tMs: post.startMs, phase: P, evalMs: post.startMs },
    { type: 'MODIFICATION_RESET', tMs: post.startMs, phase: P, evalMs: post.startMs },
    { type: blank ? 'AFTEREFFECT_END' : 'RECOVERY_END', tMs: post.endMs, phase: P, evalMs: post.endMs - 1 },
    { type: 'TRIAL_END', tMs: post.endMs, phase: P, evalMs: post.endMs - 1 },
  );
  return list.map((e, index) => ({ ...e, index }));
}

// ---------------------------------------------------------------- analysis windows
export interface AnalysisWindow {
  id: string;
  label: string;
  phase: PhaseId;
  /** [startMs, endMs) in trial elapsed time */
  startMs: number;
  endMs: number;
  /** the nominal window was longer than what the phase provides; it is cut at the phase boundary, never filled from another phase */
  truncated: boolean;
  /** for post-hold windows: offsets relative to the time the Participant View actually rendered the hidden state (Blank mode only) */
  hideAnchor?: { startOffsetMs: number; endOffsetMs: number };
}

export function analysisWindows(c: ProtocolConfig): AnalysisWindow[] {
  const [pre, base, ramp, hold, post] = schedule(c);
  const out: AnalysisWindow[] = [];
  const last = (id: string, label: string, s: PhaseSpan, sec: number) => {
    const nominal = Math.round(sec * 1000);
    const start = Math.max(s.startMs, s.endMs - nominal);
    out.push({ id, label, phase: s.id, startMs: start, endMs: s.endMs, truncated: s.endMs - s.startMs < nominal });
  };
  last('pre_baseline_last_20s', 'Pre-baseline Last 20s', pre, 20);
  last('baseline_last_30s', 'Baseline Last 30s', base, 30);
  out.push({ id: 'ramp', label: 'Ramp', phase: 'RAMP', startMs: ramp.startMs, endMs: ramp.endMs, truncated: false });
  last('hold_last_30s', 'Hold Last 30s', hold, 30);
  const pre2 = c.postHoldMode === 'blank' ? 'aftereffect' : 'recovery';
  const Pn = c.postHoldMode === 'blank' ? 'Aftereffect' : 'Recovery';
  for (const [a, b] of [[0, 5], [5, 15], [15, 30], [30, 60]]) {
    const start = post.startMs + a * 1000;
    if (start >= post.endMs) continue; // does not exist in this protocol
    const end = Math.min(post.startMs + b * 1000, post.endMs);
    out.push({
      id: `${pre2}_${a}_${b}s`, label: `${Pn} ${a}–${b}s`, phase: post.id, startMs: start, endMs: end, truncated: post.startMs + b * 1000 > post.endMs,
      ...(c.postHoldMode === 'blank' ? { hideAnchor: { startOffsetMs: a * 1000, endOffsetMs: b * 1000 } } : {}),
    });
  }
  return out;
}

export const PHASE_LABELS: Record<StatePhase, string> = {
  IDLE: 'Idle', PRE_BASELINE: 'Pre-baseline', BASELINE: 'Baseline', RAMP: 'Ramp', HOLD: 'Hold', AFTEREFFECT: 'Aftereffect', RECOVERY: 'Recovery', COMPLETED: 'Completed',
};
