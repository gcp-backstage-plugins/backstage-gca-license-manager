/**
 * When a waiting escalation expires (issue #41, decision approvals.expiry-delay): after
 * `policy.escalationTimeoutDays`, counted from the escalation and never from before the expiry started to run.
 */
import { DAY_MS } from './domain';

/** What the expiry job recorded; absent until it first runs live. */
export interface ExpiryState {
  since: Date;
  /** The delay the job last ran with. */
  timeoutDays: number;
}

/**
 * The date from which the job closes the request; `null` when none can be given: it never expires, the job has not
 * run yet, or the delay was shortened since its last run, so that the count starts again at the next one.
 */
export function escalationExpiresAt(
  escalatedAt: Date,
  timeoutDays: number,
  state: ExpiryState | undefined,
): Date | null {
  if (timeoutDays === 0 || !state || state.timeoutDays > timeoutDays)
    return null;
  const from = Math.max(escalatedAt.getTime(), state.since.getTime());
  return new Date(from + timeoutDays * DAY_MS);
}
