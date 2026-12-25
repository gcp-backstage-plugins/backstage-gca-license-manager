/**
 * Which directory answered an eligibility check (`license_requests.dir_provider`), and whether a live plugin may
 * fulfil a request on it.
 */

import type { Knex } from 'knex';

/** `dir_provider` of a request that rests on an administrator approval carried over from an earlier request. */
export const APPROVAL_SOURCE = 'approval';

/** The ids of the plugin's own simulator and of gcp-core's. An adopter's module is recorded as `module:<id>`. */
const SIMULATED_SOURCES = new Set(['simulated', 'gcp-core:simulated']);

/** gcp-core's degraded directory, where an absent account is no proof of anything (decision directory.sources). */
export const CATALOG_SOURCE = 'gcp-core:catalog';

export const isRealSource = (source: string | null | undefined): boolean =>
  !!source && !SIMULATED_SOURCES.has(source);

type CheckRecord = {
  decision?: string | null;
  dir_provider?: string | null;
  dir_provider_at?: Date | string | null;
  dir_checked_at?: Date | string | null;
};

const time = (d: Date | string | null | undefined) =>
  d ? new Date(d).getTime() : null;

/**
 * The directory recorded for the current check: `null` when the check was written after it without one (a replica of a
 * version that does not record it).
 */
export const recordedSource = (request: CheckRecord): string | null =>
  time(request.dir_provider_at) === time(request.dir_checked_at)
    ? request.dir_provider ?? null
    : null;

/** A live plugin checks a request again unless an administrator approved it or a real directory answered. */
export const needsNewCheck = (request: CheckRecord): boolean =>
  request.decision !== 'APPROVED' && !isRealSource(recordedSource(request));

/**
 * What a check that confirms the holder of a license changes on its record: an earlier refusal of the directory
 * re-check is over, and the reconciliation gives the access again.
 */
export const confirmedByCheck = (db: Knex) => ({
  ineligible_reason: null,
  dir_check_result: db.raw("nullif(dir_check_result, 'INELIGIBLE')"),
});
