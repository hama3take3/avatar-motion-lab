import type { RigSnapshot } from '../camera/rig';
import type { RenderReport } from '../record/columns';
import type { CoordSettings } from '../skeleton/coords';

/**
 * Experimenter window (the hub) <-> Participant window messages, carried by a BroadcastChannel
 * (same browser, same origin). The hub owns the single connection to the bridge, the motion
 * modification and the recording; the participant window only renders what it is told.
 */
export const CHANNEL_NAME = 'avatar-motion-lab/participant/v1';

export type ParticipantContent = 'original' | 'modified' | 'blank';

export interface ParticipantStyle {
  /** CSS colours */
  background: string;
  jointColor: string;
  boneColor: string;
  jointScale: number;
  boneScale: number;
}
export const DEFAULT_PARTICIPANT_STYLE: ParticipantStyle = {
  background: '#0b0d10', jointColor: '#f2f5f8', boneColor: '#c3ccd6', jointScale: 1, boneScale: 1,
};

/** Everything except the per-frame pose and the camera: restored whenever a Participant View opens. */
export interface ParticipantState {
  /** increases with every change (a window can tell which state is newer) */
  version: number;
  content: ParticipantContent;
  style: ParticipantStyle;
  coords: CoordSettings;
  names: string[] | null;
  parents: number[] | null;
  /** body size used for the fit-to-window distance floor */
  framing: { bodyHeight: number; centerY: number } | null;
  /** never closer than needed to keep the whole body in view, whatever the window shape */
  fitToWindow: boolean;
  hideCursor: boolean;
}

export type HubMessage =
  | { t: 'state'; state: ParticipantState }
  | { t: 'camera'; cam: RigSnapshot }
  /** latest pose only: the receiver overwrites, it never queues. Arrays are model-space world positions (3 per joint). */
  | { t: 'pose'; frameId: number; epochMs: number; pos: Float32Array | null }
  | { t: 'close' };

export interface Heartbeat {
  t: 'hb';
  id: string;
  epochMs: number;
  /** render rate of the participant window */
  fps: number;
  width: number;
  height: number;
  fullscreen: boolean;
  visibility: 'visible' | 'hidden';
  lastFrameId: number | null;
  content: ParticipantContent;
  azimuthDeg: number;
  stateVersion: number;
}

export type ParticipantMessage =
  | { t: 'hello'; id: string; epochMs: number }
  | Heartbeat
  | { t: 'renders'; id: string; rows: RenderReport[] }
  | { t: 'bye'; id: string };

/** Wall clock shared by all windows of the browser (epoch ms with sub-millisecond resolution). */
export const epochNow = (): number => performance.timeOrigin + performance.now();
