/**
 * A renewal that could not be accepted at once is a request with `renewal_of` (issue #95, docs/DECISIONS.md ›
 * renewal.checks). It is about one license record, and only while that record is active. Once it ended and no
 * administrator had answered, the renewal is closed (`requeueEndedRenewals`): a new request takes its place (decision
 * renewal.ended-license), unless an administrator removed the license (decision
 * renewal.removed-license).
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { GcaEvent } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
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
/** `license_assignments.end_reason` of a license an administrator removed: nothing replaces its waiting renewal. */
export const REMOVED_BY_ADMINISTRATOR = 'ADMIN_REMOVAL';
/** Read by the person after "An administrator closed your last request:". */
const CLOSED_AT_REMOVAL = 'your license was removed while your renewal waited.';
const DAY = 24 * 60 * 60 * 1000;

/**
 * What the request that replaces a renewal keeps of it: the person's answers, the check and the escalation. Not
 * `escalated_at`: the administrators get the whole delay again.
 */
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
  'escalation_org_unit',
  'escalation_project',
  'escalation_reason',
  'escalation_comment',
  'ticket_ref',
].join(', ');

export interface EndedRenewalOptions {
  knex: Knex;
  notices: Pick<NoticeOutbox, 'toRequester' | 'escalated' | 'kick'>;
  /** Days an administrator has to decide on the new request, as its holder is told; 0: it never expires. */
  decisionDays: number;
  now?: () => Date;
  /** With it, a request that cannot be moved is logged and left for the next run; without it, the error is thrown. */
  logger?: LoggerService;
}

/**
 * Closes every renewal no administrator answered whose license ended. Unless an administrator removed the license, one
 * new request takes its place and waits for that answer, with a place in the waiting list as of the end of the license.
 * That request holds no queue entry until it is approved, so it is never served without the approval and nobody waits
 * behind it. Every way a license ends is covered by reading the records; safe to run twice, and on two replicas.
 */
export async function requeueEndedRenewals(
  options: EndedRenewalOptions,
): Promise<number> {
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
    .select('r.id', 'a.ended_at', 'a.end_reason', 'a.ended_by');
  let moved = 0;
  for (const d of due) {
    const done = await inPool(knex, trx => close(options, trx, d)).catch(e => {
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

/** One conditional update, as a decision takes, with everything it brings: all of it or nothing. */
async function close(
  options: EndedRenewalOptions,
  trx: Knex.Transaction,
  d: {
    id: number;
    ended_at: Date;
    end_reason: string;
    ended_by: string | null;
  },
): Promise<boolean> {
  const { notices, decisionDays } = options;
  const at = options.now?.() ?? new Date();
  const removed = d.end_reason === REMOVED_BY_ADMINISTRATOR;
  const [row] = await trx('license_requests')
    .where({ id: d.id, status: 'PENDING_ADMIN' })
    .whereNull('decision')
    .update({
      ...(removed
        ? {
            status: 'ABANDONED',
            closed_by: d.ended_by,
            close_reason: CLOSED_AT_REMOVAL,
          }
        : { status: 'EXPIRED' }),
      completed_at: at,
      failure_reason: ENDED,
      updated_at: at,
    })
    .returning('user_email');
  if (!row) return false;
  const licenseEndedAt = new Date(d.ended_at);
  let replacedBy: number | undefined;
  if (!removed) {
    const { rows } = await trx.raw(
      `INSERT INTO license_requests (${KEPT}, status, license_ended_at, escalated_at, created_at, updated_at)
       SELECT ${KEPT}, 'PENDING_ADMIN', ?, ?, ?, ? FROM license_requests WHERE id = ? RETURNING id`,
      [d.ended_at, at, at, at, d.id],
    );
    replacedBy = Number(rows[0].id);
  }
  await auditIn(trx).append({
    actor: RENEWALS_ACTOR,
    action: removed ? 'request.close' : 'request.expire',
    target: row.user_email,
    reason: ENDED,
    dryRun: false,
    details: {
      requestId: Number(d.id),
      ...(replacedBy ? { replacedBy } : {}),
    },
  });
  // An alert still to be sent about the renewal becomes one about what replaces it.
  const unsent = await trx('notification_outbox')
    .where({ event_type: 'adminNewEscalation', request_id: d.id })
    .whereNull('done_at')
    .first('id');
  if (unsent) {
    await trx('notification_outbox')
      .where({ event_type: 'adminNewEscalation', request_id: d.id })
      .whereNull('done_at')
      .delete();
    if (replacedBy) await notices.escalated(trx, replacedBy);
  }
  // The one e-mail about the end: the purge sends none of its own to this person.
  let event: GcaEvent = 'removedExpired';
  if (removed) event = 'removedAdmin';
  else if (d.end_reason === 'UNUSED') event = 'removedUnused';
  await notices.toRequester(
    trx,
    event,
    replacedBy ?? Number(d.id),
    row.user_email,
    {
      at,
      licenseEndedAt,
      ...(removed ? { actor: d.ended_by ?? undefined } : {}),
      ...(!removed && decisionDays > 0
        ? { decideBy: new Date(at.getTime() + decisionDays * DAY) }
        : {}),
    },
  );
  return true;
}

/**
 * Of these people, those told of the end of their license by the e-mail about their renewal: replaced, or still to be
 * (the next run does it).
 */
export async function replacedRenewals(
  db: Knex,
  emails: string[],
): Promise<Set<string>> {
  const rows: { user_email: string }[] = await db('license_requests as r')
    .leftJoin('license_assignments as a', 'a.id', 'r.renewal_of')
    .where('r.status', 'PENDING_ADMIN')
    .whereIn('r.user_email', emails)
    .where(q =>
      q
        .whereNotNull('r.license_ended_at')
        .orWhere(w => w.whereNull('r.decision').whereNotNull('a.ended_at')),
    )
    .select('r.user_email');
  return new Set(rows.map(r => r.user_email));
}
