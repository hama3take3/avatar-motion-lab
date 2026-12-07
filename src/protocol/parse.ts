import type { ParseResult, ServerMessage, SourceKind, TrackState } from './types';

const STATES: TrackState[] = ['idle', 'listening', 'receiving', 'stalled', 'error'];
const SOURCES: SourceKind[] = ['mocapapi', 'simulated'];

const fail = (error: string): ParseResult => ({ ok: false, error });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function floats(v: unknown, what: string): Float32Array | string {
  if (!Array.isArray(v)) return `${what} must be an array`;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) {
    const x = v[i];
    if (typeof x !== 'number' || !Number.isFinite(x)) return `${what}[${i}] is not a finite number`;
    out[i] = x;
  }
  return out;
}

/** Parse and validate one JSON text message from the bridge. Never throws. */
export function parseServerMessage(raw: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return fail(`invalid JSON: ${(e as Error).message}`);
  }
  if (!isObj(data) || typeof data.type !== 'string') return fail('message has no "type"');

  switch (data.type) {
    case 'hello': {
      if (typeof data.protocol !== 'number') return fail('hello.protocol missing');
      if (!SOURCES.includes(data.source as SourceKind)) return fail('hello.source invalid');
      return { ok: true, msg: data as unknown as ServerMessage };
    }
    case 'status': {
      if (!STATES.includes(data.state as TrackState)) return fail(`status.state invalid: ${String(data.state)}`);
      if (!SOURCES.includes(data.source as SourceKind)) return fail('status.source invalid');
      return { ok: true, msg: data as unknown as ServerMessage };
    }
    case 'error':
      return { ok: true, msg: { type: 'error', message: String(data.message ?? '') } };
    case 'hierarchy': {
      if (!Array.isArray(data.joints) || data.joints.length === 0) return fail('hierarchy.joints empty');
      const names: string[] = [];
      const parents: number[] = [];
      let hasRest = true;
      const rest: number[] = [];
      for (let i = 0; i < data.joints.length; i++) {
        const j = data.joints[i];
        if (!isObj(j) || typeof j.name !== 'string' || typeof j.parent !== 'number') return fail(`hierarchy.joints[${i}] malformed`);
        if (j.parent !== -1 && !(Number.isInteger(j.parent) && j.parent >= 0 && j.parent < i)) {
          return fail(`hierarchy.joints[${i}].parent must precede the joint`);
        }
        names.push(j.name);
        parents.push(j.parent);
        if (Array.isArray(j.rest) && j.rest.length === 3 && j.rest.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          rest.push(...(j.rest as number[]));
        } else hasRest = false;
      }
      if (new Set(names).size !== names.length) return fail('hierarchy joint names are not unique');
      return {
        ok: true,
        msg: {
          type: 'hierarchy',
          avatarName: typeof data.avatarName === 'string' ? data.avatarName : '',
          names,
          parents,
          rest: hasRest ? Float32Array.from(rest) : null,
        },
      };
    }
    case 'frame': {
      if (typeof data.seq !== 'number' || typeof data.tBridgeMs !== 'number') return fail('frame.seq/tBridgeMs missing');
      if (!SOURCES.includes(data.source as SourceKind)) return fail('frame.source invalid');
      const pos = floats(data.pos, 'frame.pos');
      if (typeof pos === 'string') return fail(pos);
      const rot = floats(data.rot, 'frame.rot');
      if (typeof rot === 'string') return fail(rot);
      if (pos.length % 3 !== 0 || rot.length !== (pos.length / 3) * 4) {
        return fail(`frame array sizes inconsistent (pos=${pos.length}, rot=${rot.length})`);
      }
      const pt = Array.isArray(data.postureTime) ? (data.postureTime as number[]) : null;
      return {
        ok: true,
        msg: { type: 'frame', seq: data.seq, tBridgeMs: data.tBridgeMs, postureTime: pt, source: data.source as SourceKind, pos, rot },
      };
    }
    case 'rec_started':
    case 'rec_stopped':
    case 'rec_opened':
    case 'rec_summary':
      return { ok: true, msg: data as unknown as ServerMessage };
    default:
      return fail(`unknown message type "${data.type}"`);
  }
}
