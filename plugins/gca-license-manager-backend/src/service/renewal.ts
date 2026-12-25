/**
 * A renewal that could not be accepted at once is a request with `renewal_of` (issue #95, docs/DECISIONS.md ›
 * renewal.checks). It is about one license record, and only while that record is active: once it ended and no
 * administrator had answered, the renewal is closed and a new request takes its place (decision renewal.ended-license,
 * `requeueEndedRenewals`).
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { Knex } from 'knex';
import { auditIn } from './writes';
import type { NoticeOutbox } from './noticeOutbox';
import { inPool } from './pool';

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

const RENEWALS_ACTOR = 'system:renewals';
const ENDED = 'The license ended while this renewal waited';

/** What the request that replaces a renewal keeps of it: the person's answers, the check and the escalation. */
const KEPT = [
  'user_email',
  'origin',
  'training_ack',
  'duration_code',
  'form_answers_json',
  'dir_outcome',
  'dir_checked_at',
  'dir_snapshot_json',
  'dir_reason_code',
  'dir_reason',
  'dir_provider',
  'dir_provider_at',
  'escalated_at',
  'escalation_org_unit',
  'escalation_project',
  'escalation_reason',
  'escalation_comment',
  'ticket_ref',
].join(', ');

/**
 * Closes as expired every renewal no administrator answered whose license ended, and puts in its place one request
 * that waits for that answer, with a place in the waiting list as of the end of the license. That request holds no
 * queue entry until it is approved, so it is never served without the approval and nobody waits behind it. Every way a
 * license ends is covered by reading the records; safe to run twice, and on two replicas.
 */
export async function requeueEndedRenewals(options: {
  knex: Knex;
  notices: Pick<NoticeOutbox, 'toRequester' | 'kick'>;
  now?: () => Date;
  /** With it, a request that cannot be moved is logged and left for the next run; without it, the error is thrown. */
  logger?: LoggerService;
}): Promise<number> {
  const { knex, notices } = options;
  const due = await knex('license_requests as r')
    .join('license_assignments as a', 'a.id', 'r.renewal_of')
    .where('r.status', 'PENDING_ADMIN')
    .whereNull('r.decision')
    .whereNotNull('a.ended_at')
    // Licensed again meanwhile: nothing to wait for, and the approval says so.
    .whereNotExists(
      knex('license_assignments as b')
        .whereRaw('b.user_email = r.user_email')
        .whereNull('b.ended_at'),
    )
    .orderBy('a.ended_at')
    .select('r.id', 'a.ended_at', 'a.end_reason');
  let moved = 0;
  for (const d of due) {
    const done = await inPool(knex, async trx => {
      const at = options.now?.() ?? new Date();
      const [row] = await trx('license_requests')
        .where({ id: d.id, status: 'PENDING_ADMIN' })
        .whereNull('decision')
        .update({
          status: 'EXPIRED',
          completed_at: at,
          failure_reason: ENDED,
          updated_at: at,
        })
        .returning('user_email');
      if (!row) return false;
      const { rows } = await trx.raw(
        `INSERT INTO license_requests (${KEPT}, status, license_ended_at, created_at, updated_at)
         SELECT ${KEPT}, 'PENDING_ADMIN', ?, ?, ? FROM license_requests WHERE id = ? RETURNING id`,
        [d.ended_at, at, at, d.id],
      );
      const requestId = Number(rows[0].id);
      await auditIn(trx).append({
        actor: RENEWALS_ACTOR,
        action: 'request.expire',
        target: row.user_email,
        reason: ENDED,
        dryRun: false,
        details: { requestId: Number(d.id), replacedBy: requestId },
      });
      // The one e-mail about the end: the purge sends none of its own to this person.
      await notices.toRequester(
        trx,
        d.end_reason === 'UNUSED' ? 'removedUnused' : 'removedExpired',
        requestId,
        row.user_email,
        { at, licenseEndedAt: new Date(d.ended_at) },
      );
      return true;
    }).catch(e => {
      if (!options.logger) throw e;
      options.logger.error(
        `renewal ${d.id} not replaced: ${(e as Error).message}`,
      );
      return false;
    });
    if (done) moved++;
  }
  if (moved > 0) void notices.kick();
  return moved;
}

/** Of these people, those whose renewal was replaced: told of the end of their license by that e-mail. */
export async function replacedRenewals(
  db: Knex,
  emails: string[],
): Promise<Set<string>> {
  const rows: { user_email: string }[] = await db('license_requests')
    .where({ status: 'PENDING_ADMIN' })
    .whereNotNull('license_ended_at')
    .whereIn('user_email', emails)
    .select('user_email');
  return new Set(rows.map(r => r.user_email));
}
