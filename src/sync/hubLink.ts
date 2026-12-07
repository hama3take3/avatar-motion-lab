import { type Heartbeat, type HubMessage, type ParticipantMessage, CHANNEL_NAME, epochNow } from './protocol';
import type { RenderReport } from '../record/columns';

export interface ChannelLike {
  postMessage(m: unknown): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

export interface ParticipantStatus {
  connected: boolean;
  /** id of the window that answered last */
  id: string | null;
  fps: number | null;
  width: number | null;
  height: number | null;
  fullscreen: boolean;
  visibility: 'visible' | 'hidden' | null;
  lastResponseEpochMs: number | null;
  lastFrameId: number | null;
  /** content the window reports (original / modified / blank) */
  content: string | null;
  /** answers received less than this long ago count as connected */
  windowCount: number;
}

const TIMEOUT_MS = 3500; // a background window's timers can slow down to ~1 Hz: be generous

export interface HubLinkHandlers {
  /** a window asks for the current state (it just opened) */
  onHello(id: string): void;
  onConnectionChange(connected: boolean, reason: 'hello' | 'bye' | 'timeout' | 'heartbeat'): void;
  onRenders(rows: RenderReport[]): void;
  /** every heartbeat (used to detect a window whose state is out of date) */
  onHeartbeat?(hb: Heartbeat): void;
}

/** Experimenter side of the BroadcastChannel: sends state / camera / pose, tracks the Participant View's health. */
export class HubLink {
  private ch: ChannelLike | null;
  private beats = new Map<string, number>(); // window id -> last response epoch
  private last: Heartbeat | null = null;
  status: ParticipantStatus = { connected: false, id: null, fps: null, width: null, height: null, fullscreen: false, visibility: null,
    lastResponseEpochMs: null, lastFrameId: null, content: null, windowCount: 0 };

  constructor(private h: HubLinkHandlers, create: (name: string) => ChannelLike = (n) => new BroadcastChannel(n) as unknown as ChannelLike,
    private now: () => number = epochNow) {
    this.ch = create(CHANNEL_NAME);
    this.ch.onmessage = (ev) => this.receive(ev.data as ParticipantMessage);
  }

  send(m: HubMessage): void {
    this.ch?.postMessage(m);
  }

  private receive(m: ParticipantMessage): void {
    if (!m || typeof m !== 'object' || typeof (m as { t?: unknown }).t !== 'string') return;
    const t = this.now();
    switch (m.t) {
      case 'hello':
        this.touch(m.id, t, 'hello');
        this.h.onHello(m.id);
        break;
      case 'hb': {
        const known = this.beats.has(m.id);
        this.last = m;
        this.touch(m.id, t, 'heartbeat');
        if (!known) this.h.onHello(m.id); // e.g. the experimenter window was reloaded while this window stayed open
        this.h.onHeartbeat?.(m);
        break;
      }
      case 'renders':
        this.touch(m.id, t, 'heartbeat');
        this.h.onRenders(m.rows);
        break;
      case 'bye':
        this.beats.delete(m.id);
        this.refresh(t, 'bye');
        break;
    }
  }

  private touch(id: string, t: number, why: 'hello' | 'heartbeat'): void {
    this.beats.set(id, t);
    this.refresh(t, why);
  }

  /** Call regularly (a timer is enough: only the 3.5 s timeout needs it). */
  poll(): void {
    this.refresh(this.now(), 'timeout');
  }

  private refresh(t: number, why: 'hello' | 'bye' | 'timeout' | 'heartbeat'): void {
    for (const [id, at] of this.beats) if (t - at > TIMEOUT_MS) this.beats.delete(id);
    const was = this.status.connected;
    const connected = this.beats.size > 0;
    let newest: string | null = null, newestAt = -Infinity;
    for (const [id, at] of this.beats) if (at > newestAt) { newest = id; newestAt = at; }
    const lastHb = this.last && this.last.id === newest ? this.last : null;
    this.status = {
      connected, id: newest, windowCount: this.beats.size,
      fps: lastHb?.fps ?? null, width: lastHb?.width ?? null, height: lastHb?.height ?? null, fullscreen: lastHb?.fullscreen ?? false,
      visibility: lastHb?.visibility ?? null, lastFrameId: lastHb?.lastFrameId ?? null, content: lastHb?.content ?? null,
      lastResponseEpochMs: connected ? newestAt : this.status.lastResponseEpochMs,
    };
    if (connected !== was) this.h.onConnectionChange(connected, why);
  }

  dispose(): void {
    this.ch?.close();
    this.ch = null;
  }
}
