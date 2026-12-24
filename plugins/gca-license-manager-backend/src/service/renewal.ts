/**
 * A renewal that could not be accepted at once is a request with `renewal_of` (issue #95, docs/DECISIONS.md ›
 * renewal.checks). It is about one license record, and only while that record is active: once it ended, the request is
 * like any other, and an approval assigns a new license.
 */
import type { Knex } from 'knex';

/** The active license a request asks to extend; `undefined` for another request, or once that license ended. */
export async function renewedLicense(
  db: Knex,
  request: Record<string, any>,
): Promise<{ id: string; expires_at: Date } | undefined> {
  if (!request.renewal_of) return undefined;
  return db('license_assignments')
    .where({ id: request.renewal_of, user_email: request.user_email })
    .whereNull('ended_at')
    .first('id', 'expires_at');
}

/** What the e-mails about a request say of the license it asks to extend; nothing for another request. */
export async function renewalVars(
  db: Knex,
  request: Record<string, any>,
): Promise<{ renewal?: true; expiresAt?: Date }> {
  const license = await renewedLicense(db, request);
  return license
    ? { renewal: true, expiresAt: new Date(license.expires_at) }
    : {};
}
