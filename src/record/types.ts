/** What the participant was shown / how the camera was set at the time of a motion frame. */
export interface PresentationState {
  participantConnected: boolean;
  content: 'original' | 'modified' | 'blank';
  skeletonVisible: boolean;
  rootLock: boolean;
  cameraMode: string;
  azimuthDeg: number;
  elevationDeg: number;
  distanceM: number;
  lookAtHeightM: number;
  orbitSpeedDps: number;
  orbitDirection: string;
  orbitPaused: boolean;
}

/** The modification actually applied to this frame (and the settings behind it). */
export interface ModColumns {
  enabled: boolean;
  mode: string;
  gain: number;
  baselineDeg: number | null;
  targetOffsetDeg: number;
  targetDeltaDeg: number;
  appliedDeltaDeg: number;
  clamped: boolean;
  /** 'static' now; reserved for 'ramp' | 'hold' | 'recovery' (Phase 2.7+) */
  phase: string;
  ok: boolean;
}

export interface PoseArrays {
  /** scene-frame world positions (3/joint, m) */
  pos: Float32Array;
  /** local rotations (4/joint, x y z w) */
  localQuat: Float32Array;
  /** scene-frame world rotations (4/joint) */
  worldQuat: Float32Array;
  metrics: number[];
}

export interface FrameSample {
  frameId: number;
  tBridgeMs: number;
  receivedEpochMs: number;
  elapsedMs: number;
  postureTime: number[] | null;
  missedBefore: number;
  presentation: PresentationState;
  original: PoseArrays;
  modified: PoseArrays;
  mod: ModColumns;
  experiment: ExperimentColumns;
  /** rotation difference modified vs original per joint, degrees */
  modDeltaDeg: Float32Array;
}

/** Experiment-protocol columns (Phase 2.7). Empty in Manual-mode recordings except the generic ones. */
export interface ExperimentColumns {
  conditionId: string | null;
  trialElapsedMs: number | null;
  phase: string | null;
  phaseElapsedMs: number | null;
  phaseRemainingMs: number | null;
  targetOffsetDeg: number | null;
  /** modification offset parameter actually applied to this frame (0 when the modifier is disabled) */
  appliedOffsetDeg: number;
  modificationMode: string;
  modificationEnabled: boolean;
  /** reference angle USED by the modification (Baseline Reference mode), null otherwise */
  baselineReferenceDeg: number | null;
  /** commanded visibility of the avatar in the Participant View at this frame (see presentation_frames.csv for what was rendered) */
  avatarVisible: boolean;
  participantDisplayMode: string;
  postHoldMode: string | null;
}
