/** Bridge -> browser messages (protocol v1). See docs/PROTOCOL.md. */
export const PROTOCOL_VERSION = 1;

export type SourceKind = 'mocapapi' | 'simulated';
export type TrackState = 'idle' | 'listening' | 'receiving' | 'stalled' | 'error';

export interface BridgeConfig {
  ws_host: string;
  ws_port: number;
  source: SourceKind;
  transport: 'udp' | 'tcp';
  axis_ip: string;
  axis_port: number;
  bvh_rotation: string;
  bvh_transformation: 'default' | 'enable' | 'disable';
  stall_ms: number;
  no_data_hint_ms: number;
  sim_fps: number;
  /** folder recordings are written to (relative paths: from the project root) */
  recordings_dir?: string;
}

export interface HelloMsg {
  type: 'hello';
  protocol: number;
  bridge: string;
  source: SourceKind;
  config: BridgeConfig;
}

export interface StatusMsg {
  type: 'status';
  source: SourceKind;
  state: TrackState;
  message: string;
  hint: string;
  framesTotal: number;
  bridgeFps: number;
  lastFrameAgeMs: number | null;
  clients: number;
  /** diagnostics from the SDK source (e.g. position read failures) */
  notes?: string[];
  bridge: string;
  config: BridgeConfig;
  /** recording service state (see docs/PROTOCOL.md) */
  recording?: Record<string, unknown>;
}

export interface HierarchyMsg {
  type: 'hierarchy';
  avatarName: string;
  names: string[];
  /** parent index per joint, -1 for root; a parent always precedes its children */
  parents: number[];
  /** optional SDK default local position per joint (3 floats each, SDK units) */
  rest: Float32Array | null;
}

export interface FrameMsg {
  type: 'frame';
  seq: number;
  /** bridge wall clock (epoch ms) when the frame was built */
  tBridgeMs: number;
  /** SDK avatar posture time [h, m, s, ms] when provided */
  postureTime: number[] | null;
  source: SourceKind;
  /** local positions, 3 per joint, SDK units, unconverted */
  pos: Float32Array;
  /** local quaternions, 4 per joint, order x,y,z,w */
  rot: Float32Array;
}

export interface ErrorMsg {
  type: 'error';
  message: string;
}

/** Replies to the recording commands rec_start / rec_stop / rec_open. */
export interface RecReplyMsg {
  type: 'rec_started' | 'rec_stopped' | 'rec_opened' | 'rec_summary';
  ok: boolean;
  path?: string;
  error?: string;
  [k: string]: unknown;
}

export type ServerMessage = HelloMsg | StatusMsg | HierarchyMsg | FrameMsg | ErrorMsg | RecReplyMsg;

export type ParseResult =
  | { ok: true; msg: ServerMessage }
  | { ok: false; error: string };
