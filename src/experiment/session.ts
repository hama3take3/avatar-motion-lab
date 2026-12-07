import type { ConditionId } from './protocol';

/** All six counterbalancing orders of the three conditions. */
export const ORDERS: ConditionId[][] = [
  ['Control', 'Forward', 'Backward'], ['Control', 'Backward', 'Forward'],
  ['Forward', 'Control', 'Backward'], ['Forward', 'Backward', 'Control'],
  ['Backward', 'Control', 'Forward'], ['Backward', 'Forward', 'Control'],
];
export const orderLabel = (i: number): string => ORDERS[i].join(' → ');

export interface AttemptInfo {
  condition: ConditionId;
  /** position in the participant's sequence (completed trials + 1) */
  trialNumber: number;
  /** 1 for the first attempt of this condition; increases after an aborted / failed attempt */
  attempt: number;
  attemptId: string;
  /** unique per attempt, e.g. T02_Forward_A01 (also the recording folder prefix) */
  trialId: string;
}
export type AttemptStatus = 'Running' | 'Completed' | 'Aborted' | 'Failed';
export interface AttemptRecord extends AttemptInfo { status: AttemptStatus; reason?: string }

const pad = (n: number) => String(n).padStart(2, '0');

/** Progress of one participant's session (3 conditions). Pure data: persisted by the caller. */
export class ExperimentSession {
  orderIndex: number;
  /** condition shown as "next"; moves to the next unfinished condition after every completed trial */
  selected: ConditionId;
  readonly attempts: AttemptRecord[] = [];

  constructor(public participantId: string, public sessionId: string, orderIndex = 0) {
    this.orderIndex = orderIndex;
    this.selected = ORDERS[orderIndex][0];
  }

  get order(): ConditionId[] { return ORDERS[this.orderIndex]; }
  get completedConditions(): ConditionId[] { return this.order.filter((c) => this.attempts.some((a) => a.condition === c && a.status === 'Completed')); }
  get remaining(): ConditionId[] { return this.order.filter((c) => !this.completedConditions.includes(c)); }
  get finished(): boolean { return this.remaining.length === 0; }
  get trialNumber(): number { return this.completedConditions.length + 1; }
  /** true once any trial has been completed: order and protocol settings are then fixed for the session */
  get locked(): boolean { return this.completedConditions.length > 0; }
  /** the condition after the selected one (among the remaining), or null */
  get following(): ConditionId | null {
    const rem = this.remaining;
    if (rem.length <= 1) return null;
    const i = rem.indexOf(this.selected);
    return rem[(i + 1) % rem.length];
  }

  setOrder(i: number): boolean {
    if (this.locked || i < 0 || i >= ORDERS.length) return false;
    this.orderIndex = i;
    this.selected = this.remaining[0] ?? ORDERS[i][0];
    return true;
  }

  /** Allocate a NEW attempt for the selected condition. Earlier attempts are never reused. */
  beginAttempt(): AttemptRecord | null {
    if (this.finished) return null;
    const cond = this.remaining.includes(this.selected) ? this.selected : this.remaining[0];
    const attempt = this.attempts.filter((a) => a.condition === cond).length + 1;
    const rec: AttemptRecord = {
      condition: cond, trialNumber: this.trialNumber, attempt, attemptId: `A${pad(attempt)}`,
      trialId: `T${pad(this.trialNumber)}_${cond}_A${pad(attempt)}`, status: 'Running',
    };
    this.attempts.push(rec);
    return rec;
  }

  /** Completed: the condition is done and the next unfinished one becomes selected. Anything else: the same condition stays selected for a retry. */
  finish(trialId: string, status: Exclude<AttemptStatus, 'Running'>, reason?: string): void {
    const a = this.attempts.find((x) => x.trialId === trialId);
    if (!a) return;
    a.status = status; a.reason = reason;
    if (status === 'Completed') this.selected = this.remaining[0] ?? a.condition;
  }

  /** The trial could not be started at all (e.g. the recording service refused): the attempt did not happen. */
  discard(trialId: string): void {
    const i = this.attempts.findIndex((x) => x.trialId === trialId && x.status === 'Running');
    if (i >= 0) this.attempts.splice(i, 1);
  }

  /** "Next Condition": select the next unfinished condition (the skipped one stays unfinished). */
  selectNext(): ConditionId {
    const n = this.following;
    if (n) this.selected = n;
    return this.selected;
  }

  reset(): void {
    this.attempts.length = 0;
    this.selected = this.order[0];
  }

  toJSON(): unknown {
    return { participantId: this.participantId, sessionId: this.sessionId, orderIndex: this.orderIndex, selected: this.selected, attempts: this.attempts };
  }
  static fromJSON(o: unknown): ExperimentSession | null {
    try {
      const d = o as { participantId: string; sessionId: string; orderIndex: number; selected: ConditionId; attempts: AttemptRecord[] };
      if (!(d.orderIndex >= 0 && d.orderIndex < ORDERS.length)) return null;
      const s = new ExperimentSession(d.participantId, d.sessionId, d.orderIndex);
      // an attempt that was still 'Running' when the page closed did not complete
      for (const a of d.attempts) s.attempts.push({ ...a, status: a.status === 'Running' ? 'Aborted' : a.status, reason: a.status === 'Running' ? 'page closed during the trial' : a.reason });
      s.selected = s.order.includes(d.selected) ? d.selected : s.order[0];
      return s;
    } catch { return null; }
  }
}

/** Counterbalancing helper: participant "P007" -> order index 0 (cycles through the six orders). */
export function suggestOrderIndex(participantId: string): number | null {
  const m = participantId.match(/(\d+)\s*$/);
  return m ? (parseInt(m[1], 10) - 1 + 6000) % 6 : null;
}
