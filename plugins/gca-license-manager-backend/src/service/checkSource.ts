/**
 * Which directory answered an eligibility check (`license_requests.dir_provider`), and whether a live plugin may
 * fulfil a request on it.
 */

/** `dir_provider` of a request that rests on an administrator approval carried over from an earlier request. */
export const APPROVAL_SOURCE = 'approval';

/** The ids of the plugin's own simulator and of gcp-core's. An adopter's module is recorded as `module:<id>`. */
const SIMULATED_SOURCES = new Set(['simulated', 'gcp-core:simulated']);

export const isRealSource = (source: string | null | undefined): boolean =>
  !!source && !SIMULATED_SOURCES.has(source);

/** A live plugin checks a request again unless an administrator approved it or a real directory answered. */
export const needsNewCheck = (request: {
  decision?: string | null;
  dir_provider?: string | null;
}): boolean =>
  request.decision !== 'APPROVED' && !isRealSource(request.dir_provider);
