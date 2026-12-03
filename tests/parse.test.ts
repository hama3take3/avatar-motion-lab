import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseServerMessage } from '../src/protocol/parse';
import type { FrameMsg, HierarchyMsg } from '../src/protocol/types';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/sim_messages.json', import.meta.url), 'utf-8'));
const j = (o: unknown) => JSON.stringify(o);

describe('parseServerMessage (simulated contract fixture from the Python bridge)', () => {
  it('parses the hierarchy including rest offsets', () => {
    const r = parseServerMessage(j(fixture.hierarchy));
    expect(r.ok).toBe(true);
    const h = (r as { ok: true; msg: HierarchyMsg }).msg;
    expect(h.names[0]).toBe('Hips');
    expect(h.parents[0]).toBe(-1);
    expect(h.rest?.length).toBe(h.names.length * 3);
  });

  it('parses frames into typed arrays with consistent sizes', () => {
    for (const fr of fixture.frames) {
      const r = parseServerMessage(j(fr));
      expect(r.ok).toBe(true);
      const m = (r as { ok: true; msg: FrameMsg }).msg;
      expect(m.source).toBe('simulated');
      expect(m.pos).toBeInstanceOf(Float32Array);
      expect(m.rot.length).toBe((m.pos.length / 3) * 4);
    }
  });
});

describe('parseServerMessage rejects malformed input without throwing', () => {
  const bad: [string, string][] = [
    ['not json', '{oops'],
    ['no type', j({ a: 1 })],
    ['unknown type', j({ type: 'nope' })],
    ['status bad state', j({ type: 'status', state: 'connected', source: 'mocapapi' })],
    ['frame size mismatch', j({ type: 'frame', seq: 1, tBridgeMs: 0, source: 'mocapapi', pos: [0, 0, 0], rot: [0, 0, 0, 1, 0, 0, 0, 1] })],
    ['frame non-number', j({ type: 'frame', seq: 1, tBridgeMs: 0, source: 'mocapapi', pos: [0, 'x', 0], rot: [0, 0, 0, 1] })],
    ['frame null (NaN placeholder)', j({ type: 'frame', seq: 1, tBridgeMs: 0, source: 'mocapapi', pos: [0, null, 0], rot: [0, 0, 0, 1] })],
    ['frame bad source', j({ type: 'frame', seq: 1, tBridgeMs: 0, source: 'real', pos: [], rot: [] })],
    ['parent after child', j({ type: 'hierarchy', joints: [{ name: 'a', parent: 1 }, { name: 'b', parent: -1 }] })],
    ['duplicate names', j({ type: 'hierarchy', joints: [{ name: 'a', parent: -1 }, { name: 'a', parent: 0 }] })],
    ['empty hierarchy', j({ type: 'hierarchy', joints: [] })],
  ];
  for (const [name, raw] of bad) {
    it(name, () => {
      const r = parseServerMessage(raw);
      expect(r.ok).toBe(false);
    });
  }

  it('hierarchy without rest offsets yields rest=null', () => {
    const r = parseServerMessage(j({ type: 'hierarchy', joints: [{ name: 'a', parent: -1 }, { name: 'b', parent: 0 }] }));
    expect(r.ok && r.msg.type === 'hierarchy' && r.msg.rest === null).toBe(true);
  });
});
