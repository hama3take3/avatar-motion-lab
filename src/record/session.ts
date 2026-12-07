import { RateCounter } from '../debug/stats';
import { EVENT_COLUMNS, type EventExperiment, MotionSchema, type RecEvent, CSV_SCHEMA_VERSION, eventHeader, eventRow, presentationHeader, presentationRow, type RenderReport } from './columns';
import type { FrameSample } from './types';

/** The part of the bridge connection the recorder needs (faked in tests). */
export interface BridgeLink {
  send(obj: Record<string, unknown>): boolean;
  /** bytes queued in the socket but not yet sent (backpressure indicator) */
  bufferedAmount(): number;
}

export type RecState = 'idle' | 'starting' | 'recording' | 'stopping';

export interface StartInfo {
  participant: string;
  session: string;
  trial: string;
  condition: string;
  notes: string;
  /** recording root directory ('' = bridge default) */
  root: string;
  /** joint names of the skeleton being recorded */
  names: string[];
  /** extra metadata merged into metadata.json (modification / camera settings at start, coordinate conventions, ...) */
  metadata: Record<string, unknown>;
}

/** Frame-number bookkeeping: gaps = frames lost between the bridge and this page, equal = duplicate. */
export class SeqTracker {
  last: number | null = null;
  frames = 0;
  missed = 0;
  duplicates = 0;
  resets = 0;
  first: number | null = null;
  observe(seq: number): { missedBefore: number; duplicate: boolean; reset: boolean } {
    if (this.last === null) { this.last = seq; this.first = seq; this.frames++; return { missedBefore: 0, duplicate: false, reset: false }; }
    if (seq === this.last) { this.duplicates++; return { missedBefore: 0, duplicate: true, reset: false }; }
    if (seq < this.last) { this.resets++; this.last = seq; this.frames++; return { missedBefore: 0, duplicate: false, reset: true }; }
    const missedBefore = seq - this.last - 1;
    this.missed += missedBefore;
    this.last = seq; this.frames++;
    return { missedBefore, duplicate: false, reset: false };
  }
}

const FLUSH_MS = 100;
const FLUSH_BYTES = 192 * 1024;
const BACKLOG_WARN = 16 * 1024 * 1024;
type FileName = 'original_motion.csv' | 'modified_motion.csv' | 'events.csv' | 'presentation_frames.csv';

/**
 * Streams the recording to the local bridge (which writes the files). Rows are formatted here,
 * buffered for at most ~100 ms and then sent, so memory stays bounded however long the recording is.
 * Everything is driven by incoming frames (WebSocket messages), not by timers or rAF, so it keeps
 * running when the window is in the background; a slow timer only flushes leftovers.
 */
export class RecordingSession {
  state: RecState = 'idle';
  path = '';
  error = '';
  startEpochMs = 0;
  readonly seq = new SeqTracker();
  readonly fps = new RateCounter(1000);
  events = 0;
  presentationRows = 0;
  recent: RecEvent[] = [];
  /** last status the bridge reported for the recording (rows / bytes actually written, errors) */
  bridge: { rows: Record<string, number>; bytes: Record<string, number>; error: string | null; freeBytes: number | null; queued: number; dropped: number; warnings: string[] } | null = null;
  backlog = false;
  /** experiment context for events / render rows (set by the trial controller) */
  eventContext: ((epochMs: number) => (Omit<EventExperiment, 'scheduledMs' | 'actualMs'> & { actualMs: number | null }) | null) | null = null;
  renderContext: ((epochMs: number) => { trialElapsedMs: number | null; phase: string }) | null = null;
  lastFrameId: number | null = null;
  private orig!: MotionSchema;
  private mod!: MotionSchema;
  private buf: Record<FileName, string[]> = { 'original_motion.csv': [], 'modified_motion.csv': [], 'events.csv': [], 'presentation_frames.csv': [] };
  private bufBytes = 0;
  private lastFlush = 0;
  private nextEventId = 1;
  private pendingStart: ((r: { ok: boolean; error?: string; path?: string }) => void) | null = null;
  private pendingStop: ((r: { ok: boolean; error?: string; rows?: Record<string, number>; completed?: boolean }) => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private reportedWriteError = false;

  constructor(private link: BridgeLink, private clock: () => number = () => performance.timeOrigin + performance.now()) {}

  get recording(): boolean { return this.state === 'recording'; }
  get frames(): number { return this.seq.frames; }
  get elapsedMs(): number { return this.state === 'recording' ? this.clock() - this.startEpochMs : 0; }
  get motionSchema(): { original: MotionSchema; modified: MotionSchema } { return { original: this.orig, modified: this.mod }; }

  async start(info: StartInfo): Promise<{ ok: boolean; error?: string; path?: string }> {
    if (this.state !== 'idle') return { ok: false, error: 'a recording is already in progress' };
    if (!info.names.length) return { ok: false, error: 'no skeleton received yet (no motion data to record)' };
    this.state = 'starting';
    this.error = '';
    this.reportedWriteError = false;
    this.orig = new MotionSchema(info.names, 'original');
    this.mod = new MotionSchema(info.names, 'modified');
    this.startEpochMs = this.clock();
    const files: Record<string, string> = {
      'original_motion.csv': this.orig.header, 'modified_motion.csv': this.mod.header,
      'events.csv': eventHeader(), 'presentation_frames.csv': presentationHeader(),
    };
    const reply = new Promise<{ ok: boolean; error?: string; path?: string }>((resolve) => {
      this.pendingStart = resolve;
      setTimeout(() => { if (this.pendingStart === resolve) { this.pendingStart = null; resolve({ ok: false, error: 'bridge did not answer (is it running a version with recording support?)' }); } }, 5000);
    });
    const sent = this.link.send({
      type: 'rec_start', root: info.root, participant: info.participant, session: info.session, trial: info.trial,
      condition: info.condition, notes: info.notes, files,
      metadata: { ...info.metadata, csv_schema_version: CSV_SCHEMA_VERSION, joint_names: info.names, joint_count: info.names.length,
        event_columns: EVENT_COLUMNS, motion_columns: this.orig.columns.length, modified_columns: this.mod.columns.length },
    });
    if (!sent) { this.pendingStart = null; this.state = 'idle'; return { ok: false, error: 'not connected to the bridge' }; }
    const r = await reply;
    if (!r.ok) { this.state = 'idle'; this.error = r.error ?? 'start failed'; return r; }
    // fresh counters
    Object.assign(this, { seq: new SeqTracker(), fps: new RateCounter(1000) });
    this.events = 0; this.presentationRows = 0; this.recent = []; this.nextEventId = 1; this.lastFrameId = null; this.bridge = null; this.backlog = false;
    this.path = r.path ?? '';
    this.lastFlush = this.clock();
    this.state = 'recording';
    this.timer = setInterval(() => this.flush(), 500); // leftovers only; frames drive the normal flushing
    return r;
  }

  /** Bridge -> page messages that concern the recording. */
  onBridgeMessage(m: { type: string; [k: string]: unknown }): void {
    if (m.type === 'rec_started' && this.pendingStart) {
      const f = this.pendingStart; this.pendingStart = null;
      f({ ok: m.ok === true, error: m.error as string | undefined, path: m.path as string | undefined });
    } else if (m.type === 'rec_stopped' && this.pendingStop) {
      const f = this.pendingStop; this.pendingStop = null;
      f({ ok: m.ok === true, error: (m.error as string | undefined) ?? undefined, rows: m.rows as Record<string, number> | undefined, completed: m.completed === true });
    }
  }

  /** `recording` part of the bridge's status message. */
  onBridgeStatus(r: Record<string, unknown> | undefined): void {
    if (!r || this.state === 'idle') return;
    const files = (r.files ?? {}) as Record<string, { rows: number; bytes: number }>;
    this.bridge = {
      rows: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.rows])),
      bytes: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.bytes])),
      error: (r.error as string | null) ?? null, freeBytes: (r.free_bytes as number | null) ?? null,
      queued: (r.queued_bytes as number) ?? 0, dropped: (r.dropped_rows as number) ?? 0, warnings: (r.warnings as string[]) ?? [],
    };
    if (this.bridge.error && !this.reportedWriteError && this.state === 'recording') {
      this.reportedWriteError = true;
      this.error = `file write error: ${this.bridge.error}`;
      this.addEvent({ source: 'system', type: 'write_error', label: 'file write error', value: this.bridge.error });
    }
  }

  /** The bridge connection dropped: the bridge finalises the files as "interrupted". */
  onLinkLost(): void {
    if (this.state === 'idle') return;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.error = 'bridge connection lost - the recording was closed as interrupted (data up to the last flush is kept)';
    this.state = 'idle';
    for (const k of Object.keys(this.buf) as FileName[]) this.buf[k] = [];
    this.bufBytes = 0;
    this.pendingStart?.({ ok: false, error: 'bridge connection lost' }); this.pendingStart = null;
    this.pendingStop?.({ ok: false, error: 'bridge connection lost' }); this.pendingStop = null;
  }

  /** Observe a motion frame number; returns false for duplicates (not recorded twice). */
  observeFrame(seq: number): { missedBefore: number; accept: boolean } {
    if (this.state !== 'recording') return { missedBefore: 0, accept: false };
    const r = this.seq.observe(seq);
    if (r.reset) this.addEvent({ source: 'system', type: 'frame_id_reset', label: 'frame id went backwards (bridge restarted?)', value: String(seq) });
    if (r.missedBefore > 0) this.addEvent({ source: 'system', type: 'frames_missed', label: 'frames lost before this one', value: String(r.missedBefore), details: { frame_id: seq } });
    return { missedBefore: r.missedBefore, accept: !r.duplicate };
  }

  addFrame(s: FrameSample): void {
    if (this.state !== 'recording') return;
    this.push('original_motion.csv', this.orig.row(s));
    this.push('modified_motion.csv', this.mod.row(s));
    this.lastFrameId = s.frameId;
    this.fps.tick(this.clock());
    this.maybeFlush();
  }

  addEvent(e: { source: RecEvent['source']; type: string; label?: string; value?: string; details?: unknown; epochMs?: number; exp?: Partial<EventExperiment> }): RecEvent | null {
    if (this.state !== 'recording' && this.state !== 'stopping') return null;
    const now = e.epochMs ?? this.clock();
    const ctx = this.eventContext ? this.eventContext(now) : null;
    const exp: EventExperiment | undefined = ctx || e.exp ? { scheduledMs: null, ...(ctx ?? {}), ...(e.exp ?? {}) } as EventExperiment : undefined;
    const ev: RecEvent = { id: this.nextEventId++, epochMs: now, elapsedMs: now - this.startEpochMs, frameId: this.lastFrameId, source: e.source,
      type: e.type, label: e.label ?? '', value: e.value ?? '', details: e.details, exp };
    this.push('events.csv', eventRow(ev));
    this.events++;
    this.recent.unshift(ev);
    if (this.recent.length > 8) this.recent.pop();
    return ev;
  }

  addRenderReports(rows: RenderReport[]): void {
    if (this.state !== 'recording') return;
    for (const r of rows) {
      if (r.epochMs < this.startEpochMs) continue; // rendered before this recording started (batches are sent every 250 ms)
      this.push('presentation_frames.csv', presentationRow(r, this.startEpochMs, this.renderContext ? this.renderContext(r.epochMs) : undefined)); this.presentationRows++;
    }
    this.maybeFlush();
  }

  private push(f: FileName, line: string): void {
    this.buf[f].push(line);
    this.bufBytes += line.length;
  }
  private maybeFlush(): void {
    if (this.bufBytes >= FLUSH_BYTES || this.clock() - this.lastFlush >= FLUSH_MS) this.flush();
  }

  flush(): void {
    this.lastFlush = this.clock();
    if (this.bufBytes === 0) return;
    for (const f of Object.keys(this.buf) as FileName[]) {
      const rows = this.buf[f];
      if (!rows.length) continue;
      this.buf[f] = [];
      if (!this.link.send({ type: 'rec_data', file: f, text: rows.join('') })) {
        this.error = 'bridge connection lost while writing';
      }
    }
    this.bufBytes = 0;
    this.backlog = this.link.bufferedAmount() > BACKLOG_WARN;
  }

  async stop(reason = 'stopped_by_user', final: Record<string, unknown> = {}): Promise<{ ok: boolean; error?: string; rows?: Record<string, number>; completed?: boolean }> {
    if (this.state !== 'recording') return { ok: false, error: 'not recording' };
    this.addEvent({ source: 'system', type: 'recording_stop', label: 'Recording stopped', value: reason });
    this.state = 'stopping';
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.flush();
    const reply = new Promise<{ ok: boolean; error?: string; rows?: Record<string, number>; completed?: boolean }>((resolve) => {
      this.pendingStop = resolve;
      setTimeout(() => { if (this.pendingStop === resolve) { this.pendingStop = null; resolve({ ok: false, error: 'bridge did not confirm the stop' }); } }, 20000);
    });
    const ok = this.link.send({
      type: 'rec_stop', completed: !this.error, reason,
      final: { frames_recorded: this.seq.frames, frames_missed: this.seq.missed, duplicate_frames_skipped: this.seq.duplicates,
        frame_id_resets: this.seq.resets, first_frame_id: this.seq.first, last_frame_id: this.seq.last, events_recorded: this.events,
        presentation_rows_recorded: this.presentationRows, elapsed_ms: this.clock() - this.startEpochMs, ...final },
    });
    const r = ok ? await reply : { ok: false, error: 'bridge connection lost' };
    this.state = 'idle';
    if (!r.ok && r.error) this.error = r.error;
    return r;
  }
}
