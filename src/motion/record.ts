import type { SkeletonModel } from '../skeleton/SkeletonModel';
import type { BaselineResult } from './baseline';
import type { PipelineSnapshot } from './pipeline';

/**
 * Data model for future experiment recording (not implemented yet: no recorder is wired in).
 * Original and modified motion share ONE frame record, so they are matched by the same
 * `seq` / timestamps by construction.
 */
export interface PoseRecord {
  /** offsets used for FK (metres), 3 per joint */
  localPos: Float32Array;
  /** local rotations (x,y,z,w), 4 per joint */
  localQuat: Float32Array;
  worldPos: Float32Array;
  worldQuat: Float32Array;
}

export interface FrameRecord {
  seq: number;
  /** bridge wall clock (epoch ms) when the frame was built */
  tBridgeMs: number;
  /** browser clock (performance.now) when the frame arrived */
  tReceiveMs: number;
  source: string;
  jointNames: string[];
  original: PoseRecord;
  modified: PoseRecord;
  /** parameters of every modifier in the pipeline, keyed by modifier id */
  params: PipelineSnapshot;
  baseline: BaselineResult | null;
  /** free-form experimental condition label */
  condition: string;
}

export interface FrameRecorder {
  record(rec: FrameRecord): void;
}

export interface RecordInput {
  seq: number;
  tBridgeMs: number;
  tReceiveMs: number;
  source: string;
  model: SkeletonModel;
  /** the modified local quaternions that produced model.modifiedPos/modifiedQuat */
  modifiedLocalQuat: Float32Array;
  params: PipelineSnapshot;
  baseline: BaselineResult | null;
  condition?: string;
}

/** Build a self-contained record (all arrays are copied). */
export function buildFrameRecord(a: RecordInput): FrameRecord {
  const m = a.model;
  return {
    seq: a.seq, tBridgeMs: a.tBridgeMs, tReceiveMs: a.tReceiveMs, source: a.source,
    jointNames: [...m.names],
    original: { localPos: m.usedPos.slice(), localQuat: m.localQuat.slice(), worldPos: m.worldPos.slice(), worldQuat: m.worldQuat.slice() },
    modified: { localPos: m.usedPos.slice(), localQuat: a.modifiedLocalQuat.slice(), worldPos: m.modifiedPos.slice(), worldQuat: m.modifiedQuat.slice() },
    params: JSON.parse(JSON.stringify(a.params)) as PipelineSnapshot, baseline: a.baseline ? { ...a.baseline } : null, condition: a.condition ?? '',
  };
}
