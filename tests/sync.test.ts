import { describe, expect, it } from 'vitest';
import { type ChannelLike, HubLink } from '../src/sync/hubLink';
import type { Heartbeat, ParticipantMessage } from '../src/sync/protocol';

class FakeChannel implements ChannelLike {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  posted: unknown[] = [];
  postMessage(m: unknown) { this.posted.push(m); }
  close() { /* noop */ }
  deliver(m: ParticipantMessage) { this.onmessage?.({ data: m }); }
}
const hb = (id: string, over: Partial<Heartbeat> = {}): Heartbeat => ({ t: 'hb', id, epochMs: 0, fps: 60, width: 1920, height: 1080, fullscreen: true,
  visibility: 'visible', lastFrameId: 42, content: 'modified', azimuthDeg: 10, stateVersion: 1, ...over });

function make() {
  const ch = new FakeChannel();
  const clock = { t: 1000 };
  const log: string[] = [];
  const rows: unknown[] = [];
  const link = new HubLink({
    onHello: (id) => log.push(`hello:${id}`),
    onConnectionChange: (c, why) => log.push(`${c ? 'up' : 'down'}:${why}`),
    onRenders: (r) => rows.push(...r),
  }, () => ch, () => clock.t);
  return { ch, clock, log, rows, link };
}

describe('HubLink (experimenter side of the BroadcastChannel)', () => {
  it('a hello makes the participant "connected" and asks for the current state', () => {
    const { ch, link, log } = make();
    ch.deliver({ t: 'hello', id: 'a', epochMs: 0 });
    expect(link.status.connected).toBe(true);
    expect(log.sort()).toEqual(['hello:a', 'up:hello']);
  });
  it('heartbeats carry fps / size / fullscreen / displayed frame and the last response time', () => {
    const { ch, clock, link } = make();
    ch.deliver({ t: 'hello', id: 'a', epochMs: 0 });
    clock.t = 1500; ch.deliver(hb('a'));
    expect(link.status).toMatchObject({ connected: true, fps: 60, width: 1920, height: 1080, fullscreen: true, lastFrameId: 42, lastResponseEpochMs: 1500, visibility: 'visible' });
  });
  it('a closing window says bye: disconnected at once', () => {
    const { ch, link, log } = make();
    ch.deliver({ t: 'hello', id: 'a', epochMs: 0 });
    ch.deliver({ t: 'bye', id: 'a' });
    expect(link.status.connected).toBe(false);
    expect(log.at(-1)).toBe('down:bye');
  });
  it('a window that stops answering is reported disconnected after the timeout, and reconnects on the next heartbeat', () => {
    const { ch, clock, link, log } = make();
    ch.deliver({ t: 'hello', id: 'a', epochMs: 0 });
    clock.t += 3000; link.poll(); expect(link.status.connected).toBe(true); // a throttled background window is tolerated
    clock.t += 1000; link.poll(); expect(link.status.connected).toBe(false);
    expect(log).toContain('down:timeout');
    expect(link.status.lastResponseEpochMs).toBe(1000); // remembered for "last response"
    clock.t += 500; ch.deliver(hb('a'));
    expect(link.status.connected).toBe(true);
  });
  it('a heartbeat from an unknown window (the experimenter page was reloaded) counts as a hello so the state is re-sent', () => {
    const { ch, log } = make();
    ch.deliver(hb('stale'));
    expect(log).toContain('hello:stale');
  });
  it('forwards render reports and ignores garbage', () => {
    const { ch, rows, link } = make();
    ch.deliver({ t: 'renders', id: 'a', rows: [{ index: 1 } as never, { index: 2 } as never] });
    expect(rows.length).toBe(2);
    ch.onmessage?.({ data: null }); ch.onmessage?.({ data: { nope: 1 } });
    expect(link.status.connected).toBe(true);
  });
  it('sends hub messages through the channel', () => {
    const { ch, link } = make();
    link.send({ t: 'close' });
    expect(ch.posted).toEqual([{ t: 'close' }]);
  });
});
