/**
 * An administrator closes a request that waits, in the waiting list or in the recovery buffer (issues #98 and #99).
 *
 * One decision whatever happens at the same time: the request is claimed first, as a job claims it, so that no run
 * gives it a seat meanwhile and a second administrator finds it taken; the closing is then one conditional update
 * under the pool lock, with its audit row and its e-mail. A request that reached Google's license pool is looked up
 * there before: when Google licenses its user, the license is recorded and nothing is closed, so that nobody is left
 * with a license the database does not know. The group access of the closed request is taken back after.
 *
 * Shadow mode, as for a rejection (docs/DECISIONS.md › approvals.shadow-mode): closing works, nothing is written at
 * Google and nothing is e-mailed.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type {
  CloseResult,
  GcaConfig,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { GcaCredentialsProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Knex } from 'knex';
import type { ProcurementClient } from '../procurement/client';
import { CLAIM_TTL_MS, FulfilmentService } from './fulfilment';
import { logged } from './logged';
import type { NoticeOutbox } from './noticeOutbox';
import { inPool, PoolLockTimeoutError } from './pool';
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
  requests: Pick<RequestService, 'afterFulfilment' | 'recheckRequest'>;
  procurement: ProcurementClient;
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

export async function closeEntry(
  deps: EntryDeps,
  kind: EntryKind,
  actor: string,
  id: number,
  reason: string,
): Promise<CloseResult> {
  const { knex, config } = deps;
  const now = deps.now ?? (() => new Date());
  const list = ENTRIES[kind];
  const entry = await openEntry(knex, kind, id);
  const requestId = Number(entry.request_id);
  const audit = {
    actor,
    action: list.action,
    target: entry.user_email,
    reason,
    dryRun: false,
    details: {
      requestId,
      entryId: id,
      ownRequest: entry.user_email === actor,
    },
  };

  const claimedUntil = new Date(now().getTime() + CLAIM_TTL_MS);
  const [request] = await knex('license_requests')
    .where({ id: requestId, status: list.requestStatus })
    .where(q =>
      q.whereNull('processing_until').orWhere('processing_until', '<', now()),
    )
    .update({ processing_until: claimedUntil })
    .returning(['user_email', 'reserved_order']);
  if (!request) {
    await openEntry(knex, kind, id);
    throw conflict(BEING_PROCESSED);
  }
  const release = () =>
    knex('license_requests')
      .where({ id: requestId, processing_until: claimedUntil })
      .update({ processing_until: null });

  try {
    // Only a request that had a seat once, or was delayed, may have reached Google's pool.
    if (
      (kind === 'buffer' || request.reserved_order) &&
      (await licensedAtGoogle(deps, request.user_email))
    ) {
      if (config.shadowMode)
        throw conflict(
          'Google already licenses this person, and shadow mode records nothing: the request is kept',
        );
      await release();
      return await record(deps, kind, requestId, request.user_email, audit);
    }

    const at = now();
    await inPool(knex, async trx => {
      const n = await trx('license_requests')
        .where({ id: requestId, status: list.requestStatus })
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
      const m = await trx(list.table)
        .where({ id, status: list.open })
        .update({ status: list.closed, [list.closedAt]: at });
      // The person left, or an order switch closed it, meanwhile: rolled back.
      if (n !== 1 || m !== 1) throw conflict('this request is not waiting anymore');
      await auditIn(trx).append(audit);
      await deps.notices.toRequester(
        trx,
        'requestCancelled',
        requestId,
        request.user_email,
        { at, actor, reason, delayed: kind === 'buffer' },
      );
    }).catch(e => {
      if (!(e instanceof PoolLockTimeoutError)) throw e;
      throw new GcpCoreError(
        'LOCKED',
        'Many requests are being processed: nothing was changed, try again in a minute.',
      );
    });
  } catch (e) {
    await release();
    throw e;
  }
  await takeBackAccess(deps, request.user_email, actor);
  void deps.notices.kick();
  return {
    outcome: 'CLOSED',
    message:
      kind === 'queue'
        ? 'Removed from the waiting list.'
        : 'The delayed request is closed.',
  };
}

async function licensedAtGoogle(
  deps: EntryDeps,
  email: string,
): Promise<boolean> {
  const current = await deps
    .knex('subscriptions')
    .where({ is_current: true })
    .first('id');
  if (!current) return false;
  try {
    const users = await deps.procurement.enumerateLicensedUsers(
      current.id,
      'ADMIN',
    );
    return users.some(u => u.email === email);
  } catch (e) {
    deps.logger.warn(`licensed users not read: ${logged(e)}`);
    throw new GcpCoreError(
      'UPSTREAM_UNAVAILABLE',
      'Google cannot say whether it already gave this license: nothing was changed, try again later',
    );
  }
}

/** Google already gave the license: the request is completed instead of closed. */
async function record(
  deps: EntryDeps,
  kind: EntryKind,
  requestId: number,
  email: string,
  claimAudit: Parameters<AuditLog['append']>[0],
): Promise<CloseResult> {
  let res;
  try {
    res = await deps.fulfilment.submit(requestId, {
      from: [ENTRIES[kind].requestStatus],
      knownLicensed: true,
      claimAudit: {
        ...claimAudit,
        details: { ...claimAudit.details, licensedAtGoogle: true },
      },
    });
  } catch (e) {
    if ((e as Error).name === 'RequestClaimError')
      throw conflict(BEING_PROCESSED);
    throw e;
  }
  await deps.requests.afterFulfilment(email, res, {});
  if (res.outcome === 'ASSIGNED')
    return {
      outcome: 'LICENSED',
      message:
        'Google had already given this license: it is now recorded, and nothing was closed.',
    };
  return {
    outcome: 'UNRECORDED',
    message:
      'Google has already given this license and it could not be recorded yet: the request is kept and nothing was closed.',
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
