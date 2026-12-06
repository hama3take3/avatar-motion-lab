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
  /** rotation difference modified vs original per joint, degrees */
  modDeltaDeg: Float32Array;
}
