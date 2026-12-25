/**
 * What the look-ups of one run share: one limit in time, and one read of Google's licensed users. Nothing here is kept
 * after the run.
 */
export const LOOKUP_TIME_LIMIT_MS = 2 * 60 * 1000;

export interface ServingRun {
  until: number;
  /** The licensed users of an order, by its id, read once. */
  licensed: Map<string, Set<string>>;
}

export const servingRun = (): ServingRun => ({
  until: Date.now() + LOOKUP_TIME_LIMIT_MS,
  licensed: new Map(),
});

/** A directory that goes silent after it answered must not hold a run for long. */
export const outOfTime = (run: ServingRun): boolean => Date.now() >= run.until;
