/**
 * A refusal of the plugin's own access, as opposed to a refusal about one person (issue #101). Read from what the
 * clients really throw: `ProcurementError` (operation, HTTP status) and the `GcpCoreError` of gcp-core 4be78d5
 * (auth/http.ts: 401 and 403 are FORBIDDEN, 404 NOT_FOUND, with `details` target, operation, status).
 *
 * `certain`: cannot be about one person. Not certain: a 403 or a 404, on the membership or on the assignment, can be
 * either; the jobs keep the request until it is still refused after others got through. Everything else concerns the request only.
 */
import { isGcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { AccessTokenError, ProcurementError } from '../procurement/client';

export interface AccessRefusal {
  /** The refused call and the code or status, never a person. */
  cause: string;
  certain: boolean;
}

export function accessRefusal(err: unknown): AccessRefusal | undefined {
  if (err instanceof AccessTokenError)
    return { cause: 'no Google access token', certain: true };
  if (err instanceof ProcurementError) {
    if (err.retryable) return undefined;
    const cause = `${err.operation}: HTTP ${err.status}`;
    // The pool and its users are read for the order, not for a person.
    if (err.operation !== 'licensePool.assign') return { cause, certain: true };
    if (err.status === 401) return { cause, certain: true };
    return err.status === 403 || err.status === 404
      ? { cause, certain: false }
      : undefined;
  }
  if (!isGcpCoreError(err) || err.code === 'UPSTREAM_UNAVAILABLE')
    return undefined;
  const { operation, status } = (err.details ?? {}) as {
    operation?: string;
    status?: number;
  };
  const cause = `${operation ?? 'credentials'}: ${err.code}${
    status ? ` (HTTP ${status})` : ''
  }`;
  if (
    err.code === 'CONFIG_INVALID' ||
    err.code === 'UNAUTHENTICATED' ||
    status === 401 ||
    operation === 'groups.lookup'
  )
    return { cause, certain: true };
  if (err.code === 'FORBIDDEN' || err.code === 'NOT_FOUND')
    return { cause, certain: false };
  return undefined;
}
