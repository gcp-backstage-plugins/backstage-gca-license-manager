/**
 * An administrator closes a request that waits, in the waiting list or in the recovery buffer (issues #98 and #99).
 *
 * The closing is the one of `closing.ts`: one decision whatever happens at the same time, and a license Google
 * already gave is recorded instead. Here it goes with its audit row and its e-mail; the group access of the closed
 * request is taken back after.
 *
 * Shadow mode, as for a rejection (docs/DECISIONS.md › approvals.shadow-mode): closing works, nothing is written at
 * Google and nothing is e-mailed.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type {
  CloseResult,
  EntryState,
  GcaConfig,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { GcaCredentialsProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Knex } from 'knex';
import { closeUnlessLicensed, Withheld } from './closing';
import type { FulfilmentService } from './fulfilment';
import { logged } from './logged';
import type { NoticeOutbox } from './noticeOutbox';
import type { RequestService } from './requests';
import { auditIn, guardedShadowWrite } from './writes';

/** Which list an entry is in: its table, its open status and the one the closing leaves. */
export const ENTRIES = {
  queue: {
    table: 'queue_entries',
    open: 'WAITING',
    closed: 'CANCELLED',
    closedAt: 'left_at',
    requestStatus: 'QUEUED',
    action: 'queue.remove',
  },
  buffer: {
    table: 'buffer_entries',
    open: 'PENDING',
    closed: 'ABANDONED',
    closedAt: 'resolved_at',
    requestStatus: 'BUFFERED',
    action: 'buffer.abandon',
  },
} as const;
export type EntryKind = keyof typeof ENTRIES;

export const BEING_PROCESSED =
  'this request is being processed right now: nothing was changed, read the list again in a moment';
const LEFT: Record<string, string> = {
  SERVED: 'this request was already served: it has a license',
  DONE: 'this request was already processed',
  CANCELLED: 'this request was already removed from the list',
  LEFT: 'this person already left the list',
  BUFFERED: 'this request already left the list: it is being assigned',
  ABANDONED: 'this request was already closed',
};

const conflict = (message: string) => new GcpCoreError('CONFLICT', message);

export interface EntryDeps {
  knex: Knex;
  config: GcaConfig;
  fulfilment: FulfilmentService;
  requests: Pick<
    RequestService,
    'afterFulfilment' | 'recheckRequest' | 'accessAnswer'
  >;
  credentials: GcaCredentialsProvider;
  audit: AuditLog;
  notices: Pick<NoticeOutbox, 'toRequester' | 'kick'>;
  logger: LoggerService;
  now?: () => Date;
}

/** An entry that is still open, or the reason it cannot be acted on. */
export async function openEntry(knex: Knex, kind: EntryKind, id: number) {
  const { table, open } = ENTRIES[kind];
  const entry = await knex(table).where({ id }).first();
  if (!entry) throw new GcpCoreError('NOT_FOUND', 'no such entry');
  if (entry.status !== open)
    throw conflict(LEFT[entry.status] ?? 'this request is not waiting anymore');
  return entry as { id: string; request_id: string; user_email: string };
}

/** One entry as it is recorded now, whether it is still open or not. */
export async function entryState(
  knex: Knex,
  kind: EntryKind,
  id: number,
): Promise<EntryState> {
  const row = await knex(`${ENTRIES[kind].table} as e`)
    .join('license_requests as r', 'r.id', 'e.request_id')
    .where('e.id', id)
    .first(
      'e.*',
      'r.status as request_status',
      'r.closed_by',
      'r.close_reason',
    );
  if (!row) throw new GcpCoreError('NOT_FOUND', 'no such entry');
  return {
    id,
    state: row.status,
    requestStatus: row.request_status,
    closedBy: row.closed_by ?? null,
    closeReason: row.close_reason ?? null,
    ...(kind === 'buffer'
      ? {
          attempts: row.attempts,
          lastAttemptAt: row.last_attempt_at
            ? new Date(row.last_attempt_at).toISOString()
            : null,
        }
      : {}),
  };
}

/** What the administrator reads of the group access of a person the directory did not confirm. */
export function withheldSentence({ why, held }: Withheld): string {
  const cause =
    why === 'unanswered'
      ? 'this account could not be checked (no answer from the directory or an eligibility rule, or no eligibility code is allowed yet)'
      : 'the directory does not confirm this account (unknown or refused)';
  if (held === 'unmanaged')
    return ` The plugin manages no group access (credentials.mode: none), and ${cause}: check this account.`;
  const next =
    why === 'unanswered'
      ? ' The subscription refresh asks again and gives it once the directory confirms this account.'
      : ' Check it.';
  if (held === 'yes')
    return ` Nothing was given, as ${cause}, but they already hold the group access and keep it: check this account, and remove the access by hand if they should not have it.`;
  if (held === 'partial')
    return ` Nothing was given, as ${cause}, but they already hold part of the group access and keep it: check this account, and remove that part by hand if they should not have it.`;
  if (held === 'unknown')
    return ` Their group access was not given here, as ${cause}; whether they already hold it could not be read: check the groups.${next}`;
  return ` Their group access was not given: ${cause}.${next}`;
}
const ACCESS_PENDING =
  ' The project access could not be given yet: the next subscription refresh gives it.';

export async function closeEntry(
  deps: EntryDeps,
  kind: EntryKind,
  actor: string,
  id: number,
  reason: string,
): Promise<CloseResult> {
  const { knex, config } = deps;
  const list = ENTRIES[kind];
  const entry = await openEntry(knex, kind, id);
  const requestId = Number(entry.request_id);
  const email = entry.user_email;
  const details = {
    requestId,
    entryId: id,
    ownRequest: email === actor,
  };
  const audit = {
    actor,
    action: list.action,
    target: email,
    reason,
    dryRun: false,
    details,
  };

  const done = await closeUnlessLicensed(
    { ...deps, shadowMode: config.shadowMode },
    {
      requestId,
      status: list.requestStatus,
      email,
      api: 'ADMIN',
      audit: { ...audit, details: { ...details, licensedAtGoogle: true } },
      shadowRefusal:
        'Google already licenses this person, and shadow mode records nothing: the request is kept',
      busy: async () => {
        await openEntry(knex, kind, id);
        throw conflict(BEING_PROCESSED);
      },
      close: async (trx, at) => {
        await trx('license_requests')
          .where({ id: requestId })
          .update({
            status: 'ABANDONED',
            completed_at: at,
            failure_reason: `Closed by an administrator: ${reason}`,
            closed_by: actor,
            close_reason: reason,
            reserved_at: null,
            credentials_at: null,
            processing_until: null,
            updated_at: at,
          });
        await trx(list.table)
          .where({ id, status: list.open })
          .update({ status: list.closed, [list.closedAt]: at });
        await auditIn(trx).append(audit);
        await deps.notices.toRequester(
          trx,
          'requestCancelled',
          requestId,
          email,
          { at, actor, reason, delayed: kind === 'buffer' },
        );
      },
    },
  );

  if (done.kind === 'unrecorded')
    return {
      outcome: 'UNRECORDED',
      message: `Google has already given this license and it could not be recorded: ${done.why}. The request is kept and nothing was closed.`,
    };
  if (done.kind === 'recorded') {
    await deps.requests.afterFulfilment(email, done.result, {});
    return {
      outcome: 'LICENSED',
      message: `Google had already given this license: it is now recorded, and nothing was closed.${
        done.result.accessPending ? ACCESS_PENDING : ''
      }${done.withheld ? withheldSentence(done.withheld) : ''}`,
    };
  }
  await takeBackAccess(deps, email, actor);
  void deps.notices.kick();
  return {
    outcome: 'CLOSED',
    message:
      kind === 'queue'
        ? 'Removed from the waiting list.'
        : 'The delayed request is closed.',
  };
}

/**
 * The group access of a closed request, for a plain member with no license and nothing in flight (spec §7.3: an owner
 * or manager added by hand stays). Best effort: the reconciliation of `subscription-refresh` removes what stays.
 */
async function takeBackAccess(deps: EntryDeps, email: string, actor: string) {
  const { knex, credentials, logger, audit, config } = deps;
  try {
    const member = (await credentials.listPrincipals()).some(
      p => p.email === email && p.role === 'MEMBER',
    );
    if (!member) return;
    const entitled =
      (await knex('license_assignments')
        .where({ user_email: email })
        .whereNull('ended_at')
        .first('id')) ??
      (await knex('license_requests')
        .where({ user_email: email })
        .whereNotNull('reserved_at')
        .whereNull('license_at')
        .first('id'));
    if (entitled) return;
    await guardedShadowWrite({
      shadowMode: config.shadowMode,
      logger,
      audit,
      action: 'credentials.revoke',
      target: email,
      actor,
      write: () => credentials.revokeAccess(email),
    });
  } catch (e) {
    logger.warn(`access of a closed request not taken back: ${logged(e)}`);
  }
}
