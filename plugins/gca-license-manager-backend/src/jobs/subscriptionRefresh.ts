/**
 * Job `subscription-refresh` (spec §7.2, §7.4, issue #20; fork-lessons-brief §2): every 3 hours and on *Run now*.
 *
 * 1. Lists the orders of the billing account, detects the Gemini Code Assist ones at runtime (engine `isGcaOrder`)
 *    and stores every order seen, so the subscriptions history keeps offer, window, seats, last known seats,
 *    cancellation and successor. A stored order no longer detected stays, as inactive, and is never used.
 * 2. Switches to the best active order (engine `pickSubscription`) when the current one is gone or a newer one
 *    appeared, migrating the active licenses with the keep order of the rollover engine, under the pool lock; the
 *    overflow is requeued (priority 10, 15 for an admin reservation) and told its position. The switch is one
 *    transaction: a Google refusal rolls it back and the next run tries again (the Google assignments it made are
 *    then seen as already in the new pool).
 * 3. Moves the active licenses left on another order (issue #46) to the current one. With no free seat, a holder the
 *    old order still seats stays there, as a DB_ONLY deviation; one it no longer seats is requeued as at a switch.
 * 4. Reconciles the current pool with the database: deviations, last usage, pool counters, daily snapshot, and the
 *    target credentials groups (engine `reconcile`). A holder of an active license, whatever its order, is never
 *    removed from a group. Before that, the licenses recorded without their access because the directory did not
 *    answer are asked about again (issue #147): a confirmed holder is given the access, one the directory answers
 *    against stays without it and is not asked again. At most `ACCESS_ASK_BOUND` lookups per run, the least recently
 *    asked first, and none after `ACCESS_SILENCE_LIMIT` lookups in a row without an answer.
 *
 * Shadow mode (fork-lessons-brief §2, §9): the records follow the switch with their dates, nobody is assigned,
 * requeued, notified or added to / removed from a group; each skipped write is audited `shadow_skip`.
 *
 * Behavioural oracle (ADR 0003): internal/service/subscription.go:31-501 and internal/store/subscriptions.go:30-110
 * at 1cb8855.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  effectiveAvailableSeats,
  flattenOrder,
  holdsReservation,
  isGcaOrder,
  isOrderActiveAt,
  OrderDetection,
  pickSubscription,
  planCredentialsReconcile,
  planReconcile,
  planRollover,
  queuePositions,
  RequestStatus,
  SubscriptionCandidate,
  subscriptionState,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { GcaCredentialsProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import type { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import {
  LicensePool,
  ProcurementClient,
  ProcurementError,
} from '../procurement/client';
import type { MembershipLister } from '../service/credentials';
import type { Judgment } from '../service/requests';
import type { Notifier } from '../service/notifier';
import { lockPool } from '../service/pool';
import { UNASSIGN_CHUNK } from '../service/removal';
import { AUDIT_TABLE, auditIn, guardedShadowWrite } from '../service/writes';
import {
  APPROVAL_SOURCE,
  confirmedByCheck,
  recordedSource,
} from '../service/checkSource';
import type { JobFn } from './runner';

export const REFRESH_ACTOR = 'system:subscription-refresh';
export const ACCESS_ASK_BOUND = 20;
export const ACCESS_SILENCE_LIMIT = 5;
export const LEFT_OUT_ACTION = 'license.access.left_out';

type AuditEntry = Parameters<AuditLog['append']>[0];

/** An audit log that keeps the entries in memory until `flushTo`. */
function bufferedAudit(): {
  audit: AuditLog;
  flushTo(target: AuditLog, logger: LoggerService): Promise<void>;
} {
  const entries: AuditEntry[] = [];
  const audit = {
    append: async (entry: AuditEntry) => {
      entries.push(entry);
    },
  } as Partial<AuditLog> as AuditLog;
  return {
    audit,
    async flushTo(target, logger) {
      for (const entry of entries.splice(0)) {
        try {
          await target.append(entry);
        } catch (e) {
          logger.error(
            `${entry.action} on ${
              entry.target
            } done but its audit row was not written: ${String(e)}`,
          );
        }
      }
    },
  };
}
/** Audit target of the aggregated group changes (one entry per kind, not one per member). */
export const CREDENTIALS_TARGET = 'credentials groups';

export interface SubscriptionRefreshOptions {
  knex: Knex;
  procurement: ProcurementClient;
  credentials: GcaCredentialsProvider;
  notifier: Pick<Notifier, 'notify'>;
  audit: AuditLog;
  logger: LoggerService;
  /** Read at each run, so a narrowed detection applies without a restart in tests and simulations. */
  detection: () => OrderDetection;
  shadowMode: boolean;
  /** `credentials.reconcileMaxChangesPerRun`. */
  maxCredentialChanges: number;
  now?: () => Date;
  /** Asks the directory about the person of a request (`RequestService.accessAnswer`). */
  askAccess?: (
    requestId: number,
  ) => Promise<'confirmed' | 'refused' | 'unanswered'>;
  /** Judges a holder the last re-check did not confirm (`RequestService.holderAnswer`). */
  askHolder?: (assignmentId: number) => Promise<Judgment>;
  /** Tells the administrators who was left out of the access groups, once per license. */
  tellLeftOut?: (holders: string[]) => Promise<void>;
  /** Called at the end of every successful run: the queue is served with the new counters. */
  onRefreshed?: () => void;
}

/** A holder of a license the last directory re-check did not confirm. */
interface Flagged {
  assignmentId: number;
  email: string;
  askedAt: number;
}

/** What moving the licenses did; `notAssigned`: moved without being assigned (shadow mode). */
type Switched = { moved: number; requeued: Requeued[]; notAssigned: number };

/** A holder put in the waiting list, and whether their renewal request was closed with it. */
interface Requeued {
  email: string;
  renewalClosed: boolean;
}

/** What the directory answered about the holder of a license. */
interface Asked {
  assignmentId: number;
  requestId: number;
  email: string;
  answer: 'confirmed' | 'refused' | 'unanswered';
}

interface StoredSubscription {
  id: string;
  state: 'ACTIVE' | 'INACTIVE' | 'CANCELLED';
  start_time: Date | null;
  seats_total: number;
  is_current: boolean;
}

interface ActiveRow {
  id: string | number;
  user_email: string;
  assigned_at: Date;
  last_usage_at: Date | null;
  admin_reserved: boolean;
  admin_reserved_at: Date | null;
  admin_reserved_by: string | null;
  assigned_by: string | null;
  request_id: string | number | null;
  duration_code: string;
  site: string | null;
  business_unit: string | null;
  eligibility_code: string | null;
  access_withheld: boolean;
}

const toCandidate = (s: StoredSubscription): SubscriptionCandidate => ({
  id: s.id,
  start: s.start_time ? new Date(s.start_time) : null,
  seatsTotal: s.seats_total,
  state: s.state,
});

export function createSubscriptionRefreshJob(
  opts: SubscriptionRefreshOptions,
): JobFn {
  const now = opts.now ?? (() => new Date());
  const { knex, procurement, logger } = opts;

  /** Step 1: every order seen is stored (oracle: subscription.go:33-74, store/subscriptions.go:38-57). */
  async function storeOrders(at: Date) {
    const raw = await procurement.listOrders('JOB');
    const stored = new Set<string>(
      (await knex('subscriptions').pluck('id')) as string[],
    );
    const detection = opts.detection();
    const seen: string[] = [];
    let active = 0;
    for (const r of raw) {
      const order = flattenOrder(r);
      const gca = isGcaOrder(order, detection);
      if (!gca && !stored.has(order.name)) continue;
      let pool: LicensePool | null = null;
      if (gca && isOrderActiveAt(order, at)) {
        try {
          pool = await procurement.getLicensePool(order.name, 'JOB');
        } catch (e) {
          // An order without a license pool is not a Gemini Code Assist pool (oracle: subscription.go:55-57).
          if (e instanceof ProcurementError && e.outcome === 'NOT_FOUND')
            continue;
          throw e;
        }
      }
      const state = gca
        ? subscriptionState(order, pool, at)
        : subscriptionState(order, null, at);
      if (state === 'ACTIVE') active++;
      const total = pool?.total ?? 0;
      await knex.raw(
        `INSERT INTO subscriptions
           (id, display_name, offer, state, seats_total, seats_available, start_time, end_time, auto_renew,
            first_seen_at, last_seen_at, inactive_since, cancelled, seats_last_known, seats_known_at)
         VALUES (:id, :displayName, :offer, :state, :total, :available, :start, :end, :autoRenew,
            :at, :at, CASE WHEN :state <> 'ACTIVE' THEN :at::timestamptz END, :cancelled,
            CASE WHEN :total > 0 THEN :total::int END, CASE WHEN :total > 0 THEN :at::timestamptz END)
         ON CONFLICT (id) DO UPDATE SET
           display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), subscriptions.display_name),
           offer = COALESCE(NULLIF(EXCLUDED.offer, ''), subscriptions.offer),
           state = EXCLUDED.state,
           seats_total = EXCLUDED.seats_total,
           seats_available = EXCLUDED.seats_available,
           start_time = COALESCE(EXCLUDED.start_time, subscriptions.start_time),
           end_time = COALESCE(EXCLUDED.end_time, subscriptions.end_time),
           auto_renew = EXCLUDED.auto_renew,
           last_seen_at = EXCLUDED.last_seen_at,
           cancelled = EXCLUDED.cancelled,
           seats_last_known = CASE WHEN EXCLUDED.seats_total > 0 THEN EXCLUDED.seats_total
                                   ELSE subscriptions.seats_last_known END,
           seats_known_at = CASE WHEN EXCLUDED.seats_total > 0 THEN EXCLUDED.last_seen_at
                                 ELSE subscriptions.seats_known_at END,
           inactive_since = CASE WHEN EXCLUDED.state <> 'ACTIVE'
                                 THEN COALESCE(subscriptions.inactive_since, EXCLUDED.last_seen_at) END`,
        {
          id: order.name,
          displayName: order.displayName,
          offer: order.offer,
          state,
          total,
          available: pool?.available ?? 0,
          start: order.start,
          end: order.end,
          autoRenew: order.autoRenew,
          at,
          cancelled: order.cancelled,
        },
      );
      seen.push(order.name);
    }
    // Stored orders Google stopped returning stay in the history, inactive (oracle: store/subscriptions.go:59-64).
    await knex('subscriptions')
      .whereNotIn('id', seen)
      .where({ state: 'ACTIVE' })
      .update({
        state: 'INACTIVE',
        inactive_since: knex.raw('COALESCE(inactive_since, ?)', [at]),
      });
    return { orders: raw.length, gca: seen.length, active };
  }

  /** Users whose license record is about to be written: never GOOGLE_ONLY, never revoked. */
  async function inFlight(at: Date): Promise<Set<string>> {
    const out = new Set<string>(
      // One Google refused is not in flight: its access, if the group write went through, is removed (issue #101).
      (await knex('buffer_entries')
        .where({ status: 'PENDING' })
        .whereNull('write_refused_at')
        // Nor is a held one: what was given for it is not kept.
        .whereNotIn(
          'request_id',
          knex('license_requests').whereNotNull('held_at').select('id'),
        )
        .pluck('user_email')) as string[],
    );
    const reserved = await knex('license_requests')
      .whereNotNull('reserved_at')
      .whereNull('license_at')
      .select('id', 'user_email', 'status', 'reserved_at', 'license_at');
    for (const r of reserved)
      if (
        holdsReservation(
          {
            requestId: Number(r.id),
            status: r.status as RequestStatus,
            reservedAt: new Date(r.reserved_at),
            licenseAt: null,
          },
          at,
        )
      )
        out.add(r.user_email);
    return out;
  }

  /**
   * Step 2: the switch, in one transaction under the pool lock (oracle: subscription.go:91-112, 153-319). Returns
   * the users requeued, notified after the commit.
   */
  async function switchTo(
    from: string | null,
    to: string,
    at: Date,
  ): Promise<Switched> {
    return inSwitchTransaction(async (trx, audit, googleWrites) => {
      let result: Switched = { moved: 0, requeued: [], notAssigned: 0 };
      if (from !== null)
        result = await moveLicenses(trx, googleWrites, to, at, from);
      await trx('subscriptions')
        .where({ is_current: true })
        .whereNot({ id: to })
        .update({ is_current: false });
      if (from !== null && from !== to)
        await trx('subscriptions')
          .where({ id: from })
          .update({ replaced_by: to });
      await trx('subscriptions').where({ id: to }).update({ is_current: true });
      await audit.append({
        actor: REFRESH_ACTOR,
        action: 'subscription.switch',
        target: to,
        dryRun: false,
        details: { previous: from },
      });
      return result;
    });
  }

  /**
   * A transaction under the pool lock. The audit rows of the Google writes are written once it ends, committed or
   * not: a Google write happened even if it rolls back, and writing them from inside would need a second connection
   * while the transaction holds one (the job lock holds a third).
   */
  async function inSwitchTransaction<T>(
    fn: (
      trx: Knex.Transaction,
      audit: AuditLog,
      googleWrites: AuditLog,
    ) => Promise<T>,
  ): Promise<T> {
    const googleWrites = bufferedAudit();
    try {
      return await knex.transaction(async trx => {
        await lockPool(trx);
        return fn(trx, auditIn(trx), googleWrites.audit);
      });
    } finally {
      await googleWrites.flushTo(opts.audit, logger);
    }
  }

  /**
   * Moves every active license that is not on `to` there, whatever order it is on (issue #46). `from` is the order
   * being replaced: the licenses that do not fit are then requeued (spec §7.2). Without it (a repair of records left
   * behind) a license that does not fit stays while its order still seats the holder, and is requeued once it does
   * not; an expired one is left to the purge.
   */
  async function moveLicenses(
    trx: Knex.Transaction,
    googleWrites: AuditLog,
    to: string,
    at: Date,
    from?: string,
  ): Promise<Switched> {
    let moved = 0;
    const requeued: Requeued[] = [];
    const active: Array<ActiveRow & { subscription_id: string }> = await trx(
      'license_assignments',
    )
      .whereNot({ subscription_id: to })
      .whereNull('ended_at')
      .orderBy('id')
      .select(
        'id',
        'user_email',
        'assigned_at',
        'last_usage_at',
        'admin_reserved',
        'admin_reserved_at',
        'admin_reserved_by',
        'assigned_by',
        'request_id',
        'duration_code',
        'site',
        'business_unit',
        'eligibility_code',
        'access_withheld',
        'subscription_id',
      );
    // Freshest usage known: Google on the previous orders, best effort (oracle: subscription.go:161-174).
    const previous = new Set(active.map(a => a.subscription_id));
    const { usage: googleUsage, users } = await usageOn(previous);
    const pool = await procurement.getLicensePool(to, 'JOB');
    const already = new Set(
      (await procurement.enumerateLicensedUsers(to, 'JOB')).map(u => u.email),
    );
    const plan = planRollover(
      active.map(a => ({
        ...a,
        id: Number(a.id),
        userEmail: a.user_email,
        assignedAt: new Date(a.assigned_at),
        lastUsageAt: a.last_usage_at ? new Date(a.last_usage_at) : null,
        adminReserved: a.admin_reserved,
        adminReservedAt: a.admin_reserved_at
          ? new Date(a.admin_reserved_at)
          : null,
      })),
      googleUsage,
      {
        available:
          from === undefined
            ? effectiveAvailableSeats(
                pool.available,
                await reservations(trx),
                at,
              )
            : pool.available,
        alreadyInNewPool: already,
      },
      opts.shadowMode,
    );
    if (plan.shadowPending.length > 0) {
      // The other tool moves these licenses at its own pace: the skipped assignment is audited.
      await guardedShadowWrite({
        shadowMode: true,
        logger,
        audit: googleWrites,
        action: 'license.assign',
        target: to,
        actor: REFRESH_ACTOR,
        details: { users: plan.shadowPending },
        write: async () => undefined,
      });
      logger.warn(
        `${plan.shadowPending.length} licenses were not assigned on the new order (shadow mode): their records moved; the tool that still owns the licenses has to move them, and whoever it does not is an open DB_ONLY deviation`,
      );
    }
    const keep = [...plan.keep];
    for (let i = 0; i < plan.toAssign.length; i += UNASSIGN_CHUNK) {
      const chunk = plan.toAssign.slice(i, i + UNASSIGN_CHUNK);
      await guardedShadowWrite({
        shadowMode: opts.shadowMode,
        logger,
        audit: googleWrites,
        action: 'license.assign',
        target: to,
        actor: REFRESH_ACTOR,
        reason: 'subscription rollover',
        details: { users: chunk.length },
        write: () =>
          procurement.assign(
            to,
            chunk.map(l => l.userEmail),
            'JOB',
          ),
      });
      keep.push(...chunk);
    }
    if (keep.length > 0) {
      // The dates stay; `migrated_at` restarts the idle counter (Google's usage does not survive the switch).
      moved = await trx('license_assignments')
        .whereIn(
          'id',
          keep.map(l => l.id),
        )
        .whereNull('ended_at')
        .update({ subscription_id: to, migrated_at: at });
    }
    let displaced = plan.requeue;
    if (from === undefined && displaced.length > 0) {
      const serving = new Set<string>(
        await trx('subscriptions')
          .whereIn('id', [...previous])
          .where({ state: 'ACTIVE' })
          .pluck('id'),
      );
      // A list that could not be read proves nothing: the record stays.
      const seated = (l: ActiveRow & { subscription_id: string }) =>
        serving.has(l.subscription_id) &&
        (users.get(l.subscription_id)?.has(l.user_email) ?? true);
      const expiry: Array<{ id: string; expires_at: Date }> = await trx(
        'license_assignments',
      )
        .where('expires_at', '>', at)
        .whereNull('ended_at')
        .select('id', 'expires_at');
      const running = new Set(expiry.map(e => Number(e.id)));
      displaced = displaced.filter(
        d => !seated(d.license) && running.has(d.license.id),
      );
    }
    for (const { license, priority } of displaced) {
      const renewalClosed = await requeue(trx, license, priority, at);
      requeued.push({ email: license.userEmail, renewalClosed });
    }
    const reservedRequeued = displaced
      .filter(d => d.license.adminReserved)
      .map(d => d.license.userEmail);
    if (reservedRequeued.length > 0)
      logger.warn(
        `${reservedRequeued.length} admin reservation(s) requeued: they exceed the new pool`,
      );
    // A repair that could move nobody says nothing: it is tried again at every run.
    if (from !== undefined || moved + requeued.length > 0)
      await auditIn(trx).append({
        actor: REFRESH_ACTOR,
        action: 'subscription.migrate',
        target: to,
        dryRun: false,
        details: {
          from: from ?? [...new Set(active.map(a => a.subscription_id))],
          moved,
          requeued: requeued.length,
          ...(reservedRequeued.length > 0
            ? { requeued_admin_reserved: reservedRequeued }
            : {}),
        },
      });
    return { moved, requeued, notAssigned: plan.shadowPending.length };
  }

  /**
   * Google's users of the given orders and their last usage, the most recent per user; an order it cannot read is
   * skipped, and absent from `users`.
   */
  async function usageOn(orders: Set<string>) {
    const usage = new Map<string, Date>();
    const users = new Map<string, Set<string>>();
    for (const order of orders) {
      try {
        const list = await procurement.enumerateLicensedUsers(order, 'JOB');
        users.set(order, new Set(list.map(u => u.email)));
        for (const u of list)
          if (
            u.recentUsageTime &&
            u.recentUsageTime > (usage.get(u.email) ?? new Date(0))
          )
            usage.set(u.email, u.recentUsageTime);
      } catch (e) {
        logger.warn(
          `usage of a previous order not read, stored usage only: ${String(e)}`,
        );
      }
    }
    return { usage, users };
  }

  async function reservations(trx: Knex.Transaction) {
    const rows = await trx('license_requests')
      .whereNotNull('reserved_at')
      .whereNull('license_at')
      .select('id', 'status', 'reserved_at');
    return rows.map(r => ({
      requestId: Number(r.id),
      status: r.status as RequestStatus,
      reservedAt: new Date(r.reserved_at),
      licenseAt: null,
    }));
  }

  /** Records left on another order than the current one (issue #46). Never fails the run. */
  async function repair(
    current: string,
    at: Date,
  ): Promise<Record<string, unknown>> {
    const stranded = () =>
      knex('license_assignments')
        .whereNot({ subscription_id: current })
        .whereNull('ended_at');
    if (!(await stranded().first('id'))) return {};
    try {
      const { moved, requeued } = await inSwitchTransaction(
        (trx, _audit, googleWrites) =>
          moveLicenses(trx, googleWrites, current, at),
      );
      await afterRequeue(requeued, at);
      return {
        repaired: moved,
        repairRequeued: requeued.length,
        stranded: (await stranded()).length,
      };
    } catch (e) {
      logger.warn(
        `licenses left on a previous order were not moved: ${String(e)}`,
      );
      return { repairFailed: true };
    }
  }

  /**
   * A license that does not fit in the new pool: ended, and its holder queued with a MIGRATION request; an admin
   * reservation stays one, of the same administrator, without a new decision date (oracle: subscription.go:289-319).
   * An open request of the holder (which the one-open-request rule allows only through an admin path) is closed so
   * that the requeue keeps its priority. Returns whether it was a renewal request.
   */
  async function requeue(
    trx: Knex.Transaction,
    license: { id: number } & ActiveRow,
    priority: number,
    at: Date,
  ) {
    await trx('license_assignments')
      .where({ id: license.id })
      .whereNull('ended_at')
      .update({
        ended_at: at,
        end_reason: 'SUBSCRIPTION_ENDED',
        ended_by: REFRESH_ACTOR,
      });
    const open = await trx('license_requests')
      .where({ user_email: license.user_email })
      .whereIn('status', [
        'DRAFT',
        'DIRECTORY_KO',
        'PENDING_ADMIN',
        'QUEUED',
        'BUFFERED',
      ])
      .select('id', 'renewal_of');
    if (open.length > 0) {
      const ids = open.map(o => o.id);
      await trx('license_requests').whereIn('id', ids).update({
        status: 'ABANDONED',
        completed_at: at,
        failure_reason: 'Replaced by the requeue of a subscription rollover',
        updated_at: at,
      });
      await trx('queue_entries')
        .whereIn('request_id', ids)
        .where({ status: 'WAITING' })
        .update({ status: 'CANCELLED', left_at: at });
    }
    const reservedBy = license.admin_reserved
      ? license.admin_reserved_by || license.assigned_by || null
      : null;
    // The check of the request that got the license still grounds the new one.
    const origin = license.request_id
      ? await trx('license_requests')
          .where({ id: license.request_id })
          .first(
            'decision',
            'dir_provider',
            'dir_provider_at',
            'dir_checked_at',
            'form_answers_json',
          )
      : undefined;
    const [req] = await trx('license_requests')
      .insert({
        dir_provider:
          origin?.decision === 'APPROVED'
            ? APPROVAL_SOURCE
            : origin && recordedSource(origin),
        user_email: license.user_email,
        status: 'QUEUED',
        origin: 'MIGRATION',
        // The record's state goes with it, and the answers the directory check of the access needs.
        access_withheld: license.access_withheld,
        ...(license.access_withheld && origin?.form_answers_json
          ? { form_answers_json: JSON.stringify(origin.form_answers_json) }
          : {}),
        duration_code: license.duration_code,
        queued_at: at,
        created_at: at,
        updated_at: at,
        dir_snapshot_json: JSON.stringify({
          site: license.site ?? undefined,
          businessUnit: license.business_unit ?? undefined,
          eligibilityCode: license.eligibility_code ?? undefined,
        }),
        admin_reservation: reservedBy !== null,
        decision: reservedBy !== null ? 'APPROVED' : null,
        decision_by: reservedBy,
      })
      .returning('id');
    await trx('queue_entries').insert({
      request_id: req.id,
      user_email: license.user_email,
      priority,
      enqueued_at: at,
    });
    return open.some(o => o.renewal_of !== null);
  }

  /** After the commit: roles revoked (best effort) and the position told (oracle: subscription.go:155, 296). */
  async function afterRequeue(requeued: Requeued[], at: Date) {
    if (requeued.length === 0) return;
    const users = requeued.map(r => r.email);
    // An owner or manager added by hand stays (spec §7.3). Roles unknown: nobody is removed here, the reconciliation
    // removes the members left without a license.
    let members: string[] = [];
    try {
      const privileged = new Set(
        (await opts.credentials.listPrincipals())
          .filter(p => p.role !== 'MEMBER')
          .map(p => p.email),
      );
      members = users.filter(email => !privileged.has(email));
    } catch (e) {
      logger.warn(`group roles not read after a requeue: ${String(e)}`);
    }
    for (const email of members) {
      // Served again since the switch committed: their access stays.
      if (await entitled(email)) continue;
      try {
        await guardedShadowWrite({
          shadowMode: opts.shadowMode,
          logger,
          audit: opts.audit,
          action: 'credentials.revoke',
          target: email,
          actor: REFRESH_ACTOR,
          write: () => opts.credentials.revokeAccess(email),
        });
      } catch (e) {
        logger.warn(
          `credentials revocation after a requeue failed: ${String(e)}`,
        );
      }
    }
    const waiting = await knex('queue_entries')
      .where({ status: 'WAITING' })
      .select('id', 'user_email', 'priority', 'enqueued_at', 'request_id');
    const { positions } = queuePositions(
      waiting.map(w => ({
        id: Number(w.id),
        userEmail: w.user_email,
        priority: w.priority,
        enqueuedAt: new Date(w.enqueued_at),
      })),
    );
    for (const { email, renewalClosed } of requeued) {
      const entry = waiting.find(w => w.user_email === email);
      await opts.notifier.notify(
        'removedSubscription',
        {
          email,
          at,
          queuePosition: positions.get(email),
          ...(renewalClosed ? { renewal: true } : {}),
        },
        entry ? Number(entry.request_id) : undefined,
      );
    }
  }

  /** The withheld licenses the directory did not answer about (live only: shadow mode gives nobody anything). */
  async function askWithheld(): Promise<Asked[]> {
    const ask = opts.askAccess;
    if (!ask || opts.shadowMode) return [];
    const due: Array<{
      id: string;
      user_email: string;
      request_id: string | null;
    }> = await knex('license_assignments')
      .whereNull('ended_at')
      .where({ access_withheld: true, access_unanswered: true })
      .whereNotNull('request_id')
      .orderByRaw('access_asked_at nulls first, id')
      .limit(ACCESS_ASK_BOUND)
      .select('id', 'user_email', 'request_id');
    const asked: Asked[] = [];
    let silent = 0;
    for (const a of due) {
      const answer = await ask(Number(a.request_id));
      asked.push({
        assignmentId: Number(a.id),
        requestId: Number(a.request_id),
        email: a.user_email,
        answer,
      });
      silent = answer === 'unanswered' ? silent + 1 : 0;
      if (silent >= ACCESS_SILENCE_LIMIT) break;
    }
    return asked;
  }

  /** Stores what the directory answered; how many were confirmed. */
  async function storeAnswers(asked: Asked[], at: Date) {
    let confirmed = 0;
    for (const a of asked) {
      const given = await knex.transaction(async trx => {
        // Renewed or ended meanwhile: nothing left to decide.
        const n = await trx('license_assignments')
          .where({ id: a.assignmentId, access_withheld: true })
          .whereNull('ended_at')
          .update({
            access_asked_at: at,
            access_unanswered: a.answer === 'unanswered',
            access_withheld: a.answer !== 'confirmed',
            ...(a.answer === 'confirmed' ? confirmedByCheck(trx) : {}),
          });
        if (n !== 1 || a.answer !== 'confirmed') return false;
        await auditIn(trx).append({
          actor: REFRESH_ACTOR,
          action: 'license.access.confirmed',
          target: a.email,
          dryRun: false,
          details: {
            assignmentId: a.assignmentId,
            requestId: a.requestId,
          },
        });
        return true;
      });
      if (given) confirmed++;
    }
    return asked.length === 0 ? {} : { accessConfirmed: confirmed };
  }

  /** Step 3 (oracle: subscription.go:327-406). */
  async function reconcile(current: string, at: Date) {
    // Asked before Google is read: a license given while the directory answers would else read as missing there.
    // Stored once Google has been read: a failed read leaves no answer behind.
    const answers = await askWithheld();
    const pool = await procurement.getLicensePool(current, 'JOB');
    const users = await procurement.enumerateLicensedUsers(current, 'JOB');
    const asked = await storeAnswers(answers, at);
    // Every active license, whatever its order: a holder never loses the group for being on the wrong one, and one
    // the current pool does not have is a DB_ONLY deviation.
    const active: Array<{
      id: string;
      user_email: string;
      last_usage_at: Date | null;
      subscription_id: string;
      access_withheld: boolean;
      dir_check_result: string | null;
      ineligible_reason: string | null;
      access_asked_at: Date | null;
    }> = await knex('license_assignments')
      .whereNull('ended_at')
      .select(
        'id',
        'user_email',
        'last_usage_at',
        'subscription_id',
        'access_withheld',
        'dir_check_result',
        'ineligible_reason',
        'access_asked_at',
      );
    const flight = await inFlight(at);
    const plan = planReconcile({
      google: users,
      active: active.map(a => ({
        id: Number(a.id),
        userEmail: a.user_email,
        lastUsageAt: a.last_usage_at ? new Date(a.last_usage_at) : null,
      })),
      inFlight: flight,
    });
    const open = (email: string, kind: 'GOOGLE_ONLY' | 'DB_ONLY') =>
      knex.raw(
        `INSERT INTO deviations (user_email, subscription_id, kind, detected_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_email, subscription_id, kind) WHERE resolved_at IS NULL
         DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
        [email, current, kind, at, at],
      );
    for (const e of plan.googleOnly) await open(e, 'GOOGLE_ONLY');
    for (const e of plan.dbOnly) await open(e, 'DB_ONLY');
    // Deviations not observed in this run converged (oracle: store/subscriptions.go:104-109; decided on the
    // observed sets rather than on `last_seen_at < now`, so two runs within the same clock tick stay correct).
    const selfHealed = await knex('deviations')
      .where({ subscription_id: current })
      .whereNull('resolved_at')
      .where(q =>
        q
          .where(k =>
            k
              .where({ kind: 'GOOGLE_ONLY' })
              .whereNotIn('user_email', plan.googleOnly),
          )
          .orWhere(k =>
            k.where({ kind: 'DB_ONLY' }).whereNotIn('user_email', plan.dbOnly),
          ),
      )
      .update({ resolved_at: at, resolution: 'SELF_HEALED' });
    for (const u of plan.usage)
      await knex('license_assignments')
        .where({ id: u.id })
        .update({ last_usage_at: u.at });
    await knex('subscriptions')
      .where({ id: current })
      .update({
        seats_total: pool.total,
        seats_available: pool.available,
        seats_last_known: knex.raw(
          'CASE WHEN ?::int > 0 THEN ?::int ELSE seats_last_known END',
          [pool.total, pool.total],
        ),
        seats_known_at: knex.raw(
          'CASE WHEN ?::int > 0 THEN ?::timestamptz ELSE seats_known_at END',
          [pool.total, at],
        ),
      });
    // Daily pool snapshot, UTC day (spec §7.4).
    await knex('daily_stats')
      .insert({
        day: at.toISOString().slice(0, 10),
        seats_total: pool.total,
        seats_assigned: pool.total - pool.available,
      })
      .onConflict('day')
      .merge(['seats_total', 'seats_assigned']);
    // A license still on another order is seated there: its holder gets the group back too.
    const seated = new Set(users.map(u => u.email));
    const elsewhere = active.filter(a => a.subscription_id !== current);
    for (const order of new Set(elsewhere.map(a => a.subscription_id))) {
      try {
        const there = new Set(
          (await procurement.enumerateLicensedUsers(order, 'JOB')).map(
            u => u.email,
          ),
        );
        for (const a of elsewhere)
          if (a.subscription_id === order && there.has(a.user_email))
            seated.add(a.user_email);
      } catch (e) {
        logger.warn(`a previous order was not read: ${String(e)}`);
      }
    }
    const credentials = await reconcileCredentials(
      new Set(active.map(a => a.user_email)),
      seated,
      flight,
      new Set(active.filter(a => a.access_withheld).map(a => a.user_email)),
      // Whom the last re-check that answered did not confirm: a failed lookup keeps the reason of the one before it.
      active
        .filter(
          a =>
            !a.access_withheld &&
            (a.dir_check_result === 'INELIGIBLE' ||
              a.ineligible_reason !== null),
        )
        .map(a => ({
          assignmentId: Number(a.id),
          email: a.user_email,
          askedAt: a.access_asked_at
            ? new Date(a.access_asked_at).getTime()
            : 0,
        })),
    );
    return {
      reconcile: {
        google: users.length,
        db: active.length,
        googleOnly: plan.googleOnly.length,
        dbOnly: plan.dbOnly.length,
        selfHealed,
      },
      credentials,
      ...asked,
    };
  }

  /** Whether the user holds a license now, or a fulfilment is about to give them one. */
  async function entitled(email: string): Promise<boolean> {
    const at = now();
    const holds = await knex('license_assignments')
      .where({ user_email: email })
      .whereNull('ended_at')
      .first('id');
    if (holds) return true;
    const claimed = await knex('license_requests')
      .where({ user_email: email })
      .where('processing_until', '>', at)
      .first('id');
    return !!claimed || (await inFlight(at)).has(email);
  }

  /**
   * Who of the flagged holders stays without the access: every one the directory, asked again, refuses; also those it
   * did not answer about or not asked in this run, whose last re-check stands. At most `ACCESS_ASK_BOUND` are asked a
   * run, the least recently asked first, none after `ACCESS_SILENCE_LIMIT` without an answer. Shadow mode asks nobody.
   * The ones refused are told to the administrators once.
   */
  async function judgeFlagged(flagged: Flagged[]): Promise<Set<string>> {
    const leftOut = new Set(flagged.map(f => f.email));
    const ask = opts.askHolder;
    if (!ask || opts.shadowMode) return leftOut;
    const refused: Flagged[] = [];
    let silent = 0;
    for (const f of [...flagged]
      .sort((a, b) => a.askedAt - b.askedAt || a.assignmentId - b.assignmentId)
      .slice(0, ACCESS_ASK_BOUND)) {
      const judged = await ask(f.assignmentId);
      await knex('license_assignments')
        .where({ id: f.assignmentId })
        .update({ access_asked_at: now() });
      silent = judged === 'unanswered' ? silent + 1 : 0;
      if (silent >= ACCESS_SILENCE_LIMIT) break;
      if (judged === 'refused') refused.push(f);
      else if (judged !== 'unanswered') leftOut.delete(f.email);
    }
    await tellOnce(refused);
    return leftOut;
  }

  /** The audit row of a license left out is what says that the administrators were told. */
  async function tellOnce(refused: Flagged[]) {
    if (refused.length === 0) return;
    const rows: { id: string }[] = await knex(AUDIT_TABLE)
      .where({ action: LEFT_OUT_ACTION })
      .whereRaw(`details_json->>'assignmentId' = ANY(?)`, [
        refused.map(f => String(f.assignmentId)),
      ])
      .select(knex.raw(`details_json->>'assignmentId' as id`));
    const told = new Set(rows.map(r => Number(r.id)));
    const news = refused.filter(f => !told.has(f.assignmentId));
    for (const f of news)
      await opts.audit.append({
        actor: REFRESH_ACTOR,
        action: LEFT_OUT_ACTION,
        target: f.email,
        dryRun: false,
        details: { assignmentId: f.assignmentId },
      });
    if (news.length > 0)
      await opts.tellLeftOut?.(news.map(f => f.email).sort());
  }

  /** Best effort: a failure shows in the summary, never fails the run (oracle: subscription.go:440-501). */
  async function reconcileCredentials(
    licensedInDb: Set<string>,
    licensedInGoogle: Set<string>,
    flight: Set<string>,
    withheld: Set<string>,
    flagged: Flagged[],
  ): Promise<Record<string, unknown>> {
    if (opts.credentials.id === 'none') return { unmanaged: true };
    let principals;
    // A provider of several groups also says who misses one of them.
    let partial: ReadonlyMap<string, () => Promise<void>> = new Map();
    try {
      const provider = opts.credentials as GcaCredentialsProvider &
        Partial<MembershipLister>;
      if (provider.listMemberships)
        ({ principals, partial } = await provider.listMemberships());
      else principals = await provider.listPrincipals();
    } catch (e) {
      logger.error(`credentials groups not listed: ${String(e)}`);
      return { error: true };
    }
    // The flagged holders who would be given something: the others are not asked about.
    const members = new Set(principals.map(p => p.email));
    const leftOut = await judgeFlagged(
      flagged.filter(
        f =>
          licensedInGoogle.has(f.email) &&
          (!members.has(f.email) || partial.has(f.email)),
      ),
    );
    const plan = planCredentialsReconcile({
      principals,
      licensedInDb,
      licensedInGoogle,
      inFlight: flight,
      partial: new Set(partial.keys()),
      withheld: new Set([...withheld, ...leftOut]),
      maxChanges: opts.maxCredentialChanges,
    });
    if (opts.shadowMode) {
      // The other tool owns the groups: one audit entry per kind instead of one skipped call per member.
      for (const [action, list] of [
        ['credentials.revoke', plan.revoke],
        ['credentials.grant', plan.grant],
      ] as const) {
        if (list.length === 0) continue;
        await guardedShadowWrite({
          shadowMode: true,
          logger,
          audit: opts.audit,
          action,
          target: CREDENTIALS_TARGET,
          actor: REFRESH_ACTOR,
          details: { users: list },
          write: async () => undefined,
        });
      }
      return {
        members: principals.length,
        revoked: 0,
        granted: 0,
        shadowSkipped: plan.revoke.length + plan.grant.length,
        leftOut: leftOut.size,
      };
    }
    const revoke = (email: string) => () =>
      opts.credentials.revokeAccess(email);
    const grant = (email: string) => () => opts.credentials.grantAccess(email);
    const call = async (
      action: 'credentials.revoke' | 'credentials.grant',
      email: string,
      write: () => Promise<void>,
    ) => {
      try {
        await guardedShadowWrite({
          shadowMode: false,
          logger,
          audit: opts.audit,
          action,
          target: email,
          actor: REFRESH_ACTOR,
          reason: 'credentials reconciliation',
          write,
        });
        return true;
      } catch {
        return false;
      }
    };
    let revoked = 0;
    let granted = 0;
    // The plan rests on lists read before (issue #113): each removal looks again, right before and right after.
    let kept = 0;
    for (const e of plan.revoke) {
      if (await entitled(e)) kept++;
      else if (await call('credentials.revoke', e, revoke(e))) {
        revoked++;
        // Served between the look and the removal: the access is given back.
        if (await entitled(e)) await call('credentials.grant', e, grant(e));
      }
    }
    for (const e of plan.grant) {
      // The license may have ended while the calls above waited.
      if (!(await entitled(e))) kept++;
      // A member of some groups is added to the ones they miss, and to those alone.
      else if (await call('credentials.grant', e, partial.get(e) ?? grant(e)))
        granted++;
    }
    return {
      members: principals.length,
      revoked,
      granted,
      failed: plan.revoke.length + plan.grant.length - kept - revoked - granted,
      leftOut: leftOut.size,
    };
  }

  return async () => {
    const at = now();
    const counts = await storeOrders(at);
    const rows: StoredSubscription[] = await knex('subscriptions').select(
      'id',
      'state',
      'start_time',
      'seats_total',
      'is_current',
    );
    const current = rows.find(r => r.is_current);
    const decision = pickSubscription(
      rows.filter(r => r.state === 'ACTIVE').map(toCandidate),
      current ? toCandidate(current) : null,
    );
    const summary: Record<string, unknown> = {
      ...counts,
      noActiveSubscription: decision.noActiveSubscription,
    };
    if (decision.switchTo) {
      const from = current?.id ?? null;
      const r = await switchTo(from, decision.switchTo, at);
      logger.info(
        `current subscription switched from ${from ?? 'none'} to ${
          decision.switchTo
        }`,
      );
      summary.switched = { from, to: decision.switchTo };
      summary.migrated = r.moved;
      summary.requeued = r.requeued.length;
      if (r.notAssigned > 0) summary.notAssigned = r.notAssigned;
      await afterRequeue(r.requeued, at);
    } else if (decision.noActiveSubscription) {
      logger.error(
        `no active Gemini Code Assist subscription; the current one (${current?.id}) is kept`,
      );
    }
    const cur = await knex('subscriptions')
      .where({ is_current: true, state: 'ACTIVE' })
      .first('id');
    if (cur) {
      Object.assign(summary, await repair(cur.id, at));
      Object.assign(summary, await reconcile(cur.id, at));
    }
    opts.onRefreshed?.();
    return summary;
  };
}
