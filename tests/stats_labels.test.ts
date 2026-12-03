import { describe, expect, it } from 'vitest';
import { RateCounter, RollingStat } from '../src/debug/stats';
import { axisStatusLabel, wsStatusLabel } from '../src/ui/labels';
import type { StatusMsg } from '../src/protocol/types';

describe('RateCounter', () => {
  it('counts events in the last window only', () => {
    const r = new RateCounter(1000);
    for (let i = 0; i < 60; i++) r.tick(i * 16.6);
    expect(r.rate(1000)).toBeGreaterThanOrEqual(59);
    expect(r.rate(1000)).toBeLessThanOrEqual(60);
    expect(r.rate(5000)).toBe(0);
  });
});

describe('RollingStat', () => {
  it('keeps the last N samples', () => {
    const s = new RollingStat(3);
    [1, 2, 3, 10].forEach((v) => s.push(v));
    expect(s.mean).toBeCloseTo(5);
    expect(s.max).toBe(10);
    expect(s.last).toBe(10);
  });
  it('is empty-safe', () => {
    expect(new RollingStat().mean).toBeNull();
  });
});

const st = (o: Partial<StatusMsg>): StatusMsg => ({
  type: 'status', source: 'mocapapi', state: 'idle', message: '', hint: '', framesTotal: 0, bridgeFps: 0,
  lastFrameAgeMs: null, clients: 1, bridge: 't', config: {} as StatusMsg['config'], ...o,
});

describe('connection labels never overstate the connection', () => {
  it('no bridge -> unknown/bad', () => {
    expect(axisStatusLabel('closed', st({ state: 'receiving' })).level).toBe('bad');
  });
  it('listening without data is a warning, not ok', () => {
    expect(axisStatusLabel('open', st({ state: 'listening' })).level).toBe('warn');
  });
  it('real data receiving is ok', () => {
    expect(axisStatusLabel('open', st({ state: 'receiving' })).level).toBe('ok');
  });
  it('simulated data is NEVER shown as ok / connected', () => {
    for (const state of ['idle', 'listening', 'receiving', 'stalled', 'error'] as const) {
      const l = axisStatusLabel('open', st({ source: 'simulated', state }));
      expect(l.level).not.toBe('ok');
      expect(l.text).toContain('N/A');
    }
  });
  it('stalled and error are bad', () => {
    expect(axisStatusLabel('open', st({ state: 'stalled' })).level).toBe('bad');
    expect(axisStatusLabel('open', st({ state: 'error', message: 'x' })).text).toContain('x');
  });
  it('ws label mentions how to start the bridge when closed', () => {
    expect(wsStatusLabel('closed', 'down').text).toContain('npm run bridge');
  });
});
