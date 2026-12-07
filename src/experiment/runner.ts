import { type ConditionId, type ExperimentState, type ProtocolConfig, type ScheduledEvent, evaluate, scheduledEvents, totalMs } from './protocol';

export type TrialStatus = 'Idle' | 'Running' | 'Completed' | 'Aborted' | 'Failed';

/** An event of the protocol, with both the scheduled and the actual trial time. */
export interface ProtocolEvent {
  type: string;
  scheduledMs: number | null;
  actualMs: number;
  phase: string;
  /** commanded state that belongs to the event (see scheduledEvents().evalMs) */
  state: ExperimentState;
  reason?: string;
}

export interface RunnerHooks {
  /**
   * Apply the commanded state: modification offset / enable AND the Participant View content together.
   * Called with ONE state per update, so a hide and a modification reset can never be seen separately.
   */
  apply(state: ExperimentState): void;
  emit(ev: ProtocolEvent): void;
  /** the trial reached a final state; called once */
  finished(status: Exclude<TrialStatus, 'Idle' | 'Running'>, reason: string, actualMs: number): void;
}

/**
 * Trial state machine. It owns no timer: whoever has a clock calls update(nowMs) (per motion frame
 * AND from a timer), and everything is derived from the monotonic time since the trial started, so
 * phases never drift and neither the render FPS nor the frame rate matters.
 */
export class TrialRunner {
  status: TrialStatus = 'Idle';
  private t0 = 0;
  private emitted = new Set<number>();
  private events: ScheduledEvent[];
  private total: number;
  last: ExperimentState | null = null;

  constructor(readonly cfg: ProtocolConfig, readonly cond: ConditionId, private hooks: RunnerHooks) {
    this.events = scheduledEvents(cfg);
    this.total = totalMs(cfg);
  }

  get startedAtMs(): number { return this.t0; }
  get running(): boolean { return this.status === 'Running'; }
  elapsed(nowMs: number): number { return nowMs - this.t0; }
  state(nowMs: number): ExperimentState { return evaluate(this.cfg, this.cond, this.elapsed(nowMs)); }

  start(nowMs: number): void {
    if (this.status !== 'Idle') return;
    this.status = 'Running';
    this.t0 = nowMs;
    this.update(nowMs);
  }

  /** Returns the state that was applied (null when not running). */
  update(nowMs: number): ExperimentState | null {
    if (this.status !== 'Running') return null;
    const el = this.elapsed(nowMs);
    const st = evaluate(this.cfg, this.cond, el);
    this.last = st;
    this.hooks.apply(st); // state first: display + modification change together ...
    for (const e of this.events) { // ... then the events, each exactly once
      if (this.emitted.has(e.index) || e.tMs > el) continue;
      this.emitted.add(e.index);
      this.hooks.emit({ type: e.type, scheduledMs: e.tMs, actualMs: el, phase: e.phase, state: evaluate(this.cfg, this.cond, e.evalMs) });
    }
    if (el >= this.total) {
      this.status = 'Completed';
      this.hooks.finished('Completed', 'trial_completed', el);
    }
    return st;
  }

  private end(status: 'Aborted' | 'Failed', type: string, reason: string, nowMs: number): void {
    if (this.status !== 'Running') return;
    const el = this.elapsed(nowMs);
    this.status = status;
    const safe = evaluate(this.cfg, this.cond, -1); // blank + no modification
    this.hooks.apply(safe);
    this.hooks.emit({ type, scheduledMs: null, actualMs: el, phase: (this.last?.phase ?? 'IDLE') as string, state: this.last ?? safe, reason });
    this.hooks.finished(status, reason, el);
  }
  abort(reason: string, nowMs: number): void { this.end('Aborted', 'TRIAL_ABORTED', reason, nowMs); }
  fail(reason: string, nowMs: number): void { this.end('Failed', 'TRIAL_FAILED', reason, nowMs); }
}
