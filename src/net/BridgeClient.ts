import { parseServerMessage } from '../protocol/parse';
import type { BridgeConfig, ErrorMsg, FrameMsg, HelloMsg, HierarchyMsg, RecReplyMsg, StatusMsg } from '../protocol/types';
import { PROTOCOL_VERSION } from '../protocol/types';

export type WsState = 'connecting' | 'open' | 'closed';

export interface BridgeHandlers {
  onWsState(state: WsState, detail: string): void;
  onHello(m: HelloMsg): void;
  onStatus(m: StatusMsg): void;
  onHierarchy(m: HierarchyMsg): void;
  /** Called for every frame that arrives. The app keeps only the newest one. */
  onFrame(m: FrameMsg): void;
  onBridgeError(m: ErrorMsg): void;
  /** replies to recording commands */
  onRecMessage?(m: RecReplyMsg): void;
  onParseError(error: string): void;
}

/** WebSocket client with automatic reconnect. Holds no frame queue by design. */
export class BridgeClient {
  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private wanted = false;
  url = '';

  constructor(private h: BridgeHandlers) {}

  connect(url: string): void {
    this.url = url;
    this.wanted = true;
    this.open();
  }

  disconnect(): void {
    this.wanted = false;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
    this.ws = null;
    this.h.onWsState('closed', 'disconnected by user');
  }

  send(obj: Record<string, unknown>): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  /** Bytes queued in the socket and not yet sent (0 when closed). */
  get bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  configure(config: Partial<BridgeConfig>, persist = false): boolean {
    return this.send({ type: 'configure', config, persist });
  }

  private open(): void {
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      this.h.onWsState('closed', `invalid URL: ${(e as Error).message}`);
      return;
    }
    this.ws = ws;
    this.h.onWsState('connecting', this.url);
    ws.onopen = () => {
      this.attempt = 0;
      this.h.onWsState('open', this.url);
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      const r = parseServerMessage(ev.data);
      if (!r.ok) return this.h.onParseError(r.error);
      const m = r.msg;
      switch (m.type) {
        case 'hello':
          if (m.protocol !== PROTOCOL_VERSION) {
            this.h.onParseError(`protocol mismatch: bridge=${m.protocol}, app=${PROTOCOL_VERSION}`);
          }
          return this.h.onHello(m);
        case 'status': return this.h.onStatus(m);
        case 'hierarchy': return this.h.onHierarchy(m);
        case 'frame': return this.h.onFrame(m);
        case 'error': return this.h.onBridgeError(m);
        case 'rec_started': case 'rec_stopped': case 'rec_opened': case 'rec_summary': return this.h.onRecMessage?.(m);
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      const delay = Math.min(3000, 250 * 2 ** this.attempt++);
      this.h.onWsState('closed', `closed (code ${ev.code}); ${this.wanted ? `retry in ${delay} ms` : ''}`);
      if (this.wanted) this.timer = setTimeout(() => this.open(), delay);
    };
    ws.onerror = () => { /* onclose follows with details */ };
  }
}
