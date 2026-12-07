import { METRIC_NAMES } from '../analysis/metrics';
import { bool01, iso, jointKeys, num, postureTimeText, text } from './format';
import type { FrameSample, PoseArrays } from './types';

/** Bump when the column layout changes (written to metadata.json). */
export const CSV_SCHEMA_VERSION = 2;

const POS = 6, QUAT = 7, ANG = 4;

export const BASE_COLUMNS = ['frame_id', 'timestamp_utc', 'elapsed_ms', 'source_frame_id', 'source_timestamp', 'received_utc', 'frames_missed_before'];
export const PRESENTATION_COLUMNS = [
  'pv_connected', 'pv_content', 'pv_skeleton_visible', 'root_lock', 'pv_camera_mode', 'pv_camera_azimuth_deg',
  'pv_camera_elevation_deg', 'pv_camera_distance_m', 'pv_lookat_height_m', 'pv_orbit_speed_dps', 'pv_orbit_direction', 'pv_orbit_paused',
];
export const EXPERIMENT_COLUMNS = [
  'condition_id', 'trial_elapsed_ms', 'phase', 'phase_elapsed_ms', 'phase_remaining_ms', 'target_offset_deg', 'applied_offset_deg',
  'actual_angular_difference_deg', 'modification_mode', 'modification_enabled', 'baseline_reference_deg', 'avatar_visible',
  'participant_display_mode', 'post_hold_mode',
];
/** index of trunk_lean_rel_pelvis_deg in METRIC_NAMES (the angle the modifier manipulates) */
const REL_PELVIS = METRIC_NAMES.indexOf('trunk_lean_rel_pelvis_deg');
export const MOD_COLUMNS = [
  'mod_enabled', 'mod_mode', 'mod_gain', 'mod_baseline_deg', 'mod_trunk_target_offset_deg', 'mod_trunk_target_delta_deg',
  'mod_trunk_applied_delta_deg', 'mod_clamped', 'mod_phase', 'mod_ok',
];

/**
 * Wide-format layout, one row per motion frame:
 *   base | per joint: position xyz, local quaternion xyzw, world quaternion xyzw | metrics | presentation
 *   [modified only: mod_* parameters | per joint <joint>_mod_delta_deg]
 * original_motion.csv and modified_motion.csv share every column except the trailing modification block.
 */
export class MotionSchema {
  readonly keys: string[];
  readonly columns: string[];
  constructor(readonly names: string[], readonly kind: 'original' | 'modified') {
    this.keys = jointKeys(names);
    const c: string[] = [...BASE_COLUMNS];
    for (const k of this.keys) {
      c.push(`${k}_position_x`, `${k}_position_y`, `${k}_position_z`);
      c.push(`${k}_local_quaternion_x`, `${k}_local_quaternion_y`, `${k}_local_quaternion_z`, `${k}_local_quaternion_w`);
      c.push(`${k}_world_quaternion_x`, `${k}_world_quaternion_y`, `${k}_world_quaternion_z`, `${k}_world_quaternion_w`);
    }
    c.push(...METRIC_NAMES, ...PRESENTATION_COLUMNS, ...EXPERIMENT_COLUMNS);
    if (kind === 'modified') {
      c.push(...MOD_COLUMNS);
      for (const k of this.keys) c.push(`${k}_mod_delta_deg`);
    }
    this.columns = c;
  }

  get header(): string {
    return this.columns.join(',');
  }

  /** One CSV line (with trailing "\n"). */
  row(s: FrameSample): string {
    const pose: PoseArrays = this.kind === 'original' ? s.original : s.modified;
    const p: string[] = [
      String(s.frameId), iso(s.tBridgeMs), num(s.elapsedMs, 3), '' /* source_frame_id: not provided by MocapApi */,
      postureTimeText(s.postureTime), iso(s.receivedEpochMs), String(s.missedBefore),
    ];
    const n = this.names.length;
    for (let i = 0; i < n; i++) {
      p.push(num(pose.pos[3 * i], POS), num(pose.pos[3 * i + 1], POS), num(pose.pos[3 * i + 2], POS));
      for (let k = 0; k < 4; k++) p.push(num(pose.localQuat[4 * i + k], QUAT));
      for (let k = 0; k < 4; k++) p.push(num(pose.worldQuat[4 * i + k], QUAT));
    }
    for (const m of pose.metrics) p.push(num(m, ANG));
    const v = s.presentation;
    p.push(bool01(v.participantConnected), v.content, bool01(v.skeletonVisible), bool01(v.rootLock), v.cameraMode, num(v.azimuthDeg, 3),
      num(v.elevationDeg, 3), num(v.distanceM, 4), num(v.lookAtHeightM, 4), num(v.orbitSpeedDps, 1), v.orbitDirection, bool01(v.orbitPaused));
    const x = s.experiment;
    const diff = s.modified.metrics[REL_PELVIS] - s.original.metrics[REL_PELVIS]; // measured angular difference, modified - original
    p.push(text(x.conditionId ?? ''), num(x.trialElapsedMs, 3), x.phase ?? '', num(x.phaseElapsedMs, 3), num(x.phaseRemainingMs, 3), num(x.targetOffsetDeg, 3),
      num(x.appliedOffsetDeg, 4), num(diff, 4), x.modificationMode, bool01(x.modificationEnabled), num(x.baselineReferenceDeg, 4), bool01(x.avatarVisible),
      x.participantDisplayMode, x.postHoldMode ?? '');
    if (this.kind === 'modified') {
      const m = s.mod;
      p.push(bool01(m.enabled), m.mode, num(m.gain, 3), num(m.baselineDeg, 4), num(m.targetOffsetDeg, 3), num(m.targetDeltaDeg, 4),
        num(m.appliedDeltaDeg, 4), bool01(m.clamped), m.phase, bool01(m.ok));
      for (let i = 0; i < n; i++) p.push(num(s.modDeltaDeg[i], ANG + 1));
    }
    return p.join(',') + '\n';
  }
}

// ---------------------------------------------------------------- events.csv
export const EVENT_COLUMNS = ['event_id', 'timestamp_utc', 'elapsed_ms', 'frame_id', 'source', 'event_type', 'label', 'value', 'details_json',
  'scheduled_trial_elapsed_ms', 'actual_trial_elapsed_ms', 'phase', 'condition_id', 'target_offset_deg', 'applied_offset_deg', 'avatar_visible'];
/** Experiment context of an event (Phase 2.7). Scheduled = planned by the protocol; actual = when it really happened. */
export interface EventExperiment {
  scheduledMs: number | null;
  actualMs: number | null;
  phase: string;
  conditionId: string;
  targetOffsetDeg: number | null;
  appliedOffsetDeg: number | null;
  avatarVisible: boolean | null;
}
export interface RecEvent {
  id: number;
  epochMs: number;
  elapsedMs: number;
  /** latest motion frame processed when the event happened (empty before the first frame) */
  frameId: number | null;
  /** 'user' = pressed by the experimenter, 'auto' = logged automatically, 'system' = recorder/connection */
  source: 'user' | 'auto' | 'system';
  type: string;
  label: string;
  value: string;
  details: unknown;
  exp?: EventExperiment;
}
export const eventHeader = (): string => EVENT_COLUMNS.join(',');
export function eventRow(e: RecEvent): string {
  const x = e.exp;
  return [String(e.id), iso(e.epochMs), num(e.elapsedMs, 3), e.frameId === null ? '' : String(e.frameId), e.source, text(e.type), text(e.label),
    text(e.value), text(e.details === undefined || e.details === null ? '' : JSON.stringify(e.details)),
    num(x?.scheduledMs, 3), num(x?.actualMs, 3), x?.phase ?? '', text(x?.conditionId ?? ''), num(x?.targetOffsetDeg, 3), num(x?.appliedOffsetDeg, 4), bool01(x?.avatarVisible)].join(',') + '\n';
}

// ---------------------------------------------------------------- presentation_frames.csv
export const PRESENTATION_FRAME_COLUMNS = [
  'render_index', 'render_time_utc', 'elapsed_ms', 'displayed_frame_id', 'new_frame', 'frame_age_ms', 'render_interval_ms',
  'content', 'skeleton_visible', 'camera_mode', 'camera_azimuth_deg', 'camera_elevation_deg', 'camera_distance_m', 'lookat_height_m',
  'viewport_width_px', 'viewport_height_px', 'fullscreen', 'trial_elapsed_ms', 'phase',
];
/** One rendered browser frame of the Participant View (raw values as reported by that window). */
export interface RenderReport {
  index: number;
  epochMs: number;
  frameId: number | null;
  newFrame: boolean;
  /** render time minus the time this window received that motion frame */
  frameAgeMs: number | null;
  intervalMs: number | null;
  content: string;
  skeletonVisible: boolean;
  cameraMode: string;
  azimuthDeg: number;
  elevationDeg: number;
  distanceM: number;
  lookAtHeightM: number;
  width: number;
  height: number;
  fullscreen: boolean;
}
export const presentationHeader = (): string => PRESENTATION_FRAME_COLUMNS.join(',');
export function presentationRow(r: RenderReport, startEpochMs: number, ctx?: { trialElapsedMs: number | null; phase: string }): string {
  return [String(r.index), iso(r.epochMs), num(r.epochMs - startEpochMs, 3), r.frameId === null ? '' : String(r.frameId), bool01(r.newFrame),
    num(r.frameAgeMs, 2), num(r.intervalMs, 2), r.content, bool01(r.skeletonVisible), r.cameraMode, num(r.azimuthDeg, 3), num(r.elevationDeg, 3),
    num(r.distanceM, 4), num(r.lookAtHeightM, 4), String(r.width), String(r.height), bool01(r.fullscreen), num(ctx?.trialElapsedMs, 3), ctx?.phase ?? ''].join(',') + '\n';
}
