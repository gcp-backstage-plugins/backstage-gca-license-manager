/**
 * Fulfilment pipeline: seat reservation, credentials, Google license, persistence (spec §4.5).
 *
 * Behavioural oracle (ADR 0003): internal/service/fulfil.go:47-362 at 1cb8855, docs/wiki/Request-Lifecycle.md.
 * The only critical section is the seat reservation (PostgreSQL advisory lock through gcp-core, a few ms and one
 * pool read): slow Google calls never run under the lock. Every external write goes through `shadowWrite()` (guarded, `writes.ts`).
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  effectiveAvailableSeats,
  PRIORITY_BUFFERED,
  PRIORITY_NORMAL,
  queuePositions,
  RequestStatus,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { GcaCredentialsProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { Knex } from 'knex';
import { ProcurementClient, ProcurementError } from '../procurement/client';
import { AccessRefusal, accessRefusal } from './accessRefusal';
import { CredentialsError } from './credentials';
import { errorText } from './logText';
import { inPool, lockPool, PoolLockTimeoutError } from './pool';
import { auditIn, guardedShadowWrite } from './writes';
import { needsNewCheck } from './checkSource';

export { POOL_LOCK } from './pool';

// oracle: internal/service/fulfil.go:216
export const SHADOW_FAILURE_MESSAGE =
  'The license manager runs in read-only shadow mode: it does not assign licenses yet. Nothing was granted and your request is closed; submit a new one once licenses are assigned.';

export const ACCESS_REFUSED_MESSAGE =
  'Google refused the access of the license manager. Your request is validated and kept: it is served once that is repaired, you have nothing to do.';

/** Actor of the administrator alert for a refused access. */
export const FULFILMENT_ACTOR = 'system:fulfilment';

export interface SubmitOptions {
  actor?: string;
  priority?: number;
  /**
   * The request was refused before and someone else got through since: a refusal that may be about one person ends it.
   */
  endIfAboutOne?: boolean;
}

/** How long a worker's claim on a request lasts (a crashed worker frees it after this). */
export const CLAIM_TTL_MS = 2 * 60 * 1000;

/** The statuses a fulfilment may leave; any transition is guarded by them. */
const FULFILLABLE: RequestStatus[] = [
  'DRAFT',
  'PENDING_ADMIN',
  'QUEUED',
  'BUFFERED',
];

/** The request is not ready, or another worker holds it. */
export class RequestClaimError extends Error {
  constructor(requestId: number) {
    super(
      `request ${requestId} cannot be fulfilled in its current status or is being processed`,
    );
    this.name = 'RequestClaimError';
  }
}

export type FulfilOutcome = 'ASSIGNED' | 'QUEUED' | 'BUFFERED' | 'FAILED';
export type BufferStage = 'CREDENTIALS' | 'LICENSE';

export interface FulfilResult {
  outcome: FulfilOutcome;
  requestId: number;
  message: string;
  assignmentId?: number;
  queuePosition?: number;
  queueTotal?: number;
  bufferStage?: BufferStage;
  /**
   * First time in the waiting list or the buffer: only then is the user told (review LOT-002 finding 1; oracle:
   * internal/service/fulfil.go:42-43,233,285 at 1cb8855). A retry that stays where it was sends nothing.
   */
  newly?: boolean;
  /**
   * Google refused the plugin's own access, or may have: the request is kept (waiting list, or buffer) with no
   * attempt counted and no seat reserved (issue #101).
   */
  refusal?: AccessRefusal;
}

export interface FulfilmentOptions {
  knex: Knex;
  procurement: ProcurementClient;
  credentials: GcaCredentialsProvider;
  audit: AuditLog;
  logger: LoggerService;
  shadowMode: boolean;
  durations: Array<{ code: string; days: number }>;
  bufferMaxAttempts: number;
  now?: () => Date;
  /** How long the seat reservation waits for the pool lock (default `POOL_LOCK_WAIT_MS`); then `PoolLockTimeoutError`. */
  lockWaitMs?: number;
  /** Whether Google already licenses the user on the order (pool snapshot); unknown = false. */
  isLicensed?: (subscriptionId: string, email: string) => Promise<boolean>;
}

interface RequestRow {
  id: string | number;
  user_email: string;
  status: RequestStatus;
  origin: string;
  duration_code: string;
  dir_outcome: string | null;
  decision: string | null;
  decision_by: string | null;
  dir_provider: string | null;
  dir_provider_at: Date | null;
  dir_checked_at: Date | null;
  admin_reservation: boolean;
  reserved_at: Date | null;
  credentials_at: Date | null;
  queued_at: Date | null;
  buffered_at: Date | null;
  dir_snapshot_json: {
    site?: string;
    businessUnit?: string;
    eligibilityCode?: string;
  } | null;
}

/** A live request whose check must be redone first (`needsNewCheck`); nothing was done. */
export class UncheckedRequestError extends Error {
  constructor(readonly requestId: number) {
    super(`request ${requestId} needs a new directory check`);
    this.name = 'UncheckedRequestError';
  }
}

class ShadowSkipped extends Error {
  constructor(readonly stage: BufferStage) {
    super(`${stage}: skipped in shadow mode`);
  }
}

/** Timeouts, network errors, 429 and 5xx are retried through the buffer; everything else fails the request. */
export function isRetryable(err: unknown): boolean {
  if (err instanceof ProcurementError || err instanceof CredentialsError)
    return err.retryable;
  if (err instanceof GcpCoreError) return err.code === 'UPSTREAM_UNAVAILABLE';
  const name = (err as Error)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

export class FulfilmentService {
  private readonly knex: Knex;
  private readonly now: () => Date;

  constructor(private readonly options: FulfilmentOptions) {
    this.knex = options.knex;
    this.now = options.now ?? (() => new Date());
  }

  /** One Google read: the pool counters and the effective availability (for *My License*). */
  async poolSnapshot(
    subscriptionId: string,
  ): Promise<{ total: number; available: number; effective: number }> {
    const pool = await this.options.procurement.getLicensePool(
      subscriptionId,
      'UX',
    );
    return {
      total: pool.total,
      available: pool.available,
      effective: effectiveAvailableSeats(
        pool.available,
        await this.reservations(),
        this.now(),
      ),
    };
  }

  /** Google's available count minus the live reservations (engine `effectiveAvailableSeats`). */
  async effectiveAvailableSeats(
    subscriptionId: string,
    excludeRequestId?: number,
    trx?: Knex.Transaction,
  ): Promise<number> {
    const pool = await this.options.procurement.getLicensePool(
      subscriptionId,
      'UX',
    );
    return effectiveAvailableSeats(
      pool.available,
      await this.reservations(trx),
      this.now(),
      excludeRequestId,
    );
  }

  private async reservations(trx?: Knex.Transaction) {
    const rows = await (trx ?? this.knex)('license_requests')
      .whereNotNull('reserved_at')
      .whereNull('license_at')
      .select('id', 'status', 'reserved_at', 'license_at');
    return rows.map(r => ({
      requestId: Number(r.id),
      status: r.status as RequestStatus,
      reservedAt: new Date(r.reserved_at),
      licenseAt: r.license_at ? new Date(r.license_at) : null,
    }));
  }

  /**
   * Runs the pipeline for a request ready to be fulfilled: DRAFT with a directory OK, approved escalation, QUEUED
   * (queue served) or BUFFERED (retry).
   */
  async submit(requestId: number, opts: SubmitOptions): Promise<FulfilResult> {
    const req = await this.claim(requestId);
    if (!req) throw new RequestClaimError(requestId);
    try {
      this.checkTarget(req, opts.actor);
      // The last barrier of every path that assigns: the callers check again before they get here.
      if (!this.options.shadowMode && needsNewCheck(req))
        throw new UncheckedRequestError(requestId);
      return await this.fulfil(req, opts);
    } finally {
      await this.knex('license_requests')
        .where({ id: requestId })
        .update({ processing_until: null });
    }
  }

  /**
   * Defect class 5: a self-service request (directory OK, no decision) is granted only to the account that asked for
   * it; granting it on someone else's behalf needs an approval. Jobs (no actor) serve requests already validated.
   */
  private checkTarget(req: RequestRow, actor: string | undefined) {
    if (actor === undefined || req.decision === 'APPROVED') return;
    if (req.status !== 'DRAFT') return;
    if (actor.trim().toLowerCase() !== req.user_email.trim().toLowerCase())
      throw new GcpCoreError(
        'FORBIDDEN',
        'a license for another account needs an administrator approval',
      );
  }

  /**
   * Claims the request for this worker (review LOT-001 finding 2): one conditional update, before any external call.
   * Ready: DRAFT with a directory OK, approved escalation, QUEUED (queue served) or BUFFERED (retry).
   */
  private async claim(requestId: number): Promise<RequestRow | undefined> {
    const now = this.now();
    const rows: RequestRow[] = await this.knex('license_requests')
      .where({ id: requestId })
      .where(q =>
        q
          .where(w => w.where({ status: 'DRAFT', dir_outcome: 'OK' }))
          .orWhere(w =>
            w.where({ status: 'PENDING_ADMIN', decision: 'APPROVED' }),
          )
          .orWhereIn('status', ['QUEUED', 'BUFFERED']),
      )
      .where(q =>
        q.whereNull('processing_until').orWhere('processing_until', '<', now),
      )
      .update({
        processing_until: new Date(now.getTime() + CLAIM_TTL_MS),
      })
      .returning('*');
    return rows[0];
  }

  private async fulfil(
    req: RequestRow,
    opts: SubmitOptions,
  ): Promise<FulfilResult> {
    const id = Number(req.id);
    const email = req.user_email;
    const priority = opts.priority ?? PRIORITY_NORMAL;
    // Review LOT-001 finding 3: an unknown duration fails before any seat or write.
    if (!this.options.durations.some(d => d.code === req.duration_code))
      return this.fail(
        req,
        this.firstPendingStage(req),
        new Error(`unknown duration ${req.duration_code}`),
      );

    const current = await this.knex('subscriptions')
      .where({ is_current: true, state: 'ACTIVE' })
      .first();
    if (!current) return this.toQueue(req, priority);

    let alreadyLicensed = false;
    try {
      alreadyLicensed = await this.isLicensed(req, current.id);
    } catch (err) {
      return this.failed(req, this.firstPendingStage(req), err, opts);
    }
    if (!alreadyLicensed && !req.reserved_at) {
      let full: boolean;
      try {
        full = await this.reserveSeat(req, current.id);
      } catch (err) {
        // A busy pool changes nothing: recording a buffer would itself need the lock (defect class 3).
        if (err instanceof PoolLockTimeoutError) throw err;
        return this.failed(req, this.firstPendingStage(req), err, opts);
      }
      if (full) return this.toQueue(req, priority);
      req.reserved_at = this.now();
    }

    try {
      if (!req.credentials_at) {
        await this.write(
          'gca.credentials.grant',
          email,
          opts.actor,
          'CREDENTIALS',
          () => this.options.credentials.grantAccess(email),
        );
        req.credentials_at = this.now();
        await this.knex('license_requests').where({ id }).update({
          credentials_at: req.credentials_at,
          updated_at: this.now(),
        });
      }
      if (!alreadyLicensed) {
        await this.write(
          'gca.license.assign',
          email,
          opts.actor,
          'LICENSE',
          () => this.options.procurement.assign(current.id, [email], 'UX'),
        );
      }
    } catch (err) {
      const stage: BufferStage =
        err instanceof ShadowSkipped ? err.stage : this.firstPendingStage(req);
      if (err instanceof ShadowSkipped)
        return {
          ...(await this.fail(req, stage, err)),
          message: SHADOW_FAILURE_MESSAGE,
        };
      return this.failed(req, stage, err, opts);
    }
    return this.persist(req, current.id, opts.actor);
  }

  /** Where a failed call leaves the request: kept, buffered for a retry, or ended. */
  private async failed(
    req: RequestRow,
    stage: BufferStage,
    err: unknown,
    opts: SubmitOptions,
  ): Promise<FulfilResult> {
    const refusal = accessRefusal(err);
    if (refusal && (refusal.certain || !opts.endIfAboutOne))
      return this.keep(req, refusal, opts);
    if (isRetryable(err)) return this.toBuffer(req, stage, err);
    // Ended after the group write: nobody keeps the access without a license.
    if (req.credentials_at) await this.withdrawAccess(req.user_email);
    return this.fail(req, stage, err);
  }

  /**
   * Google refused the plugin (issue #101): the person waits, nothing is counted against the request, no seat stays
   * reserved. A new request joins the waiting list; a queued or buffered one stays where it is.
   */
  private async keep(
    req: RequestRow,
    refusal: AccessRefusal,
    opts: SubmitOptions,
  ): Promise<FulfilResult> {
    const id = Number(req.id);
    // The group write may have gone through: nobody keeps the access without a license.
    if (req.credentials_at) await this.withdrawAccess(req.user_email);
    req.credentials_at = null;
    await this.recordRefusal(refusal, id);
    const waits = req.status === 'QUEUED' || req.status === 'BUFFERED';
    const result: FulfilResult = waits
      ? {
          outcome: req.status as 'QUEUED' | 'BUFFERED',
          requestId: id,
          message: ACCESS_REFUSED_MESSAGE,
        }
      : await this.toQueue(req, opts.priority ?? PRIORITY_NORMAL);
    await inPool(this.knex, trx =>
      trx('license_requests').where({ id }).update({
        reserved_at: null,
        credentials_at: null,
        updated_at: this.now(),
      }),
    );
    return { ...result, message: ACCESS_REFUSED_MESSAGE, refusal };
  }

  /**
   * Best effort, a plain member only (an owner or manager of a group is never removed, as in the reconciliation). What
   * stays is removed by the reconciliation of `subscription-refresh`, or by the next refused retry.
   */
  private async withdrawAccess(email: string) {
    try {
      const principals = await this.options.credentials.listPrincipals();
      if (principals.find(p => p.email === email)?.role !== 'MEMBER') return;
      await this.write(
        'gca.credentials.revoke',
        email,
        undefined,
        'CREDENTIALS',
        () => this.options.credentials.revokeAccess(email),
      );
    } catch (e) {
      this.options.logger.error(
        `access given before a refused assignment was not removed: ${errorText(
          e,
        )}`,
      );
    }
  }

  /** Records an open refusal; the administrators are alerted by the first one of its call only. */
  private async recordRefusal(refusal: AccessRefusal, requestId: number) {
    const first = await this.knex.transaction(async trx => {
      const inserted = await trx('access_refusals')
        .insert({ cause: refusal.cause, since: this.now() })
        .onConflict('cause')
        .ignore()
        .returning('cause');
      if (inserted.length === 0) return false;
      await auditIn(trx).append({
        actor: FULFILMENT_ACTOR,
        action: 'google.access.refused',
        target: refusal.cause,
        dryRun: false,
      });
      return true;
    });
    if (first) this.alertAdministrators(refusal, requestId);
  }

  /**
   * The one place where the administrators are alerted of a refused access, once per refused call. Today an error log
   * (the jobs also report every refused run in `job_runs`); no e-mail reaches them yet (#94).
   */
  private alertAdministrators(refusal: AccessRefusal, requestId: number) {
    this.options.logger.error(
      `Google refused the license manager (${refusal.cause}) at request ${requestId}: requests are kept waiting; check the permissions of its identity (docs/iam-permissions.md)`,
    );
  }

  /**
   * Idempotent retry (spec §4.5): a retry first asks Google whether the earlier, timed-out assignment succeeded. The
   * oracle reads its cached pool snapshot on every attempt (internal/service/fulfil.go:83-88); here a first attempt
   * does not pay the enumeration.
   */
  private async isLicensed(
    req: RequestRow,
    subscriptionId: string,
  ): Promise<boolean> {
    if (this.options.isLicensed)
      return this.options.isLicensed(subscriptionId, req.user_email);
    if (req.status !== 'BUFFERED') return false;
    const users = await this.options.procurement.enumerateLicensedUsers(
      subscriptionId,
      'JOB',
    );
    return users.some(u => u.email === req.user_email);
  }

  /** Guarded transition: only from a fulfillable status, else the transaction rolls back. */
  private async transition(
    trx: Knex.Transaction,
    id: number,
    update: Record<string, unknown>,
  ): Promise<void> {
    const n = await trx('license_requests')
      .where({ id })
      .whereIn('status', FULFILLABLE)
      .update({ ...update, processing_until: null });
    if (n !== 1) throw new RequestClaimError(id);
  }

  private firstPendingStage(req: RequestRow): BufferStage {
    return req.credentials_at ? 'LICENSE' : 'CREDENTIALS';
  }

  private async write(
    action: string,
    target: string,
    actor: string | undefined,
    stage: BufferStage,
    fn: () => Promise<void>,
  ) {
    const r = await guardedShadowWrite({
      shadowMode: this.options.shadowMode,
      logger: this.options.logger,
      audit: this.options.audit,
      action,
      target,
      actor: actor ?? 'system:fulfilment',
      write: fn,
    });
    if (!r.executed) throw new ShadowSkipped(stage);
  }

  /**
   * The critical section: true when the pool is full. Google's counter and the live reservations are read under the
   * pool lock, in the transaction that records the reservation (defect class 3). Throws a retryable error when the
   * lock stays busy.
   */
  private async reserveSeat(
    req: RequestRow,
    subscriptionId: string,
  ): Promise<boolean> {
    const requestId = Number(req.id);
    return inPool(
      this.knex,
      async trx => {
        // Defect class 4: while anyone waits, a free seat goes to the head of the waiting list (served by the
        // queue job), never to a newcomer. A queued or buffered request is the one being served.
        if (req.status !== 'QUEUED' && req.status !== 'BUFFERED') {
          // An entry that cannot be checked holds nobody back: it keeps its place for when it can.
          const waiting = await trx('queue_entries')
            .where({ status: 'WAITING' })
            .whereNull('check_failed_at')
            .first('id');
          if (waiting) return true;
        }
        if (
          (await this.effectiveAvailableSeats(
            subscriptionId,
            requestId,
            trx,
          )) <= 0
        )
          return true;
        await trx('license_requests')
          .where({ id: requestId })
          .update({ reserved_at: this.now(), updated_at: this.now() });
        return false;
      },
      this.options.lockWaitMs,
    );
  }

  private async persist(
    req: RequestRow,
    subscriptionId: string,
    actor?: string,
  ): Promise<FulfilResult> {
    const id = Number(req.id);
    const now = this.now();
    const days = this.options.durations.find(
      d => d.code === req.duration_code,
    )?.days;
    if (days === undefined) throw new RequestClaimError(id);
    const approved = req.decision === 'APPROVED';
    // The administrator who provides the license (oracle: internal/service/fulfil.go:133, 346-354).
    let assignedBy: string | null = null;
    if (actor && actor !== req.user_email) assignedBy = actor;
    else if (approved) assignedBy = req.decision_by;
    const assignmentId = await this.knex.transaction(async trx => {
      await lockPool(trx);
      // A stale active record (deviation) is closed first (oracle: internal/service/fulfil.go:139-145).
      await trx('license_assignments')
        .where({ user_email: req.user_email })
        .whereNull('ended_at')
        .update({
          ended_at: now,
          end_reason: 'EXTERNAL_REMOVAL',
          ended_by: 'system',
        });
      const [row] = await trx('license_assignments')
        .insert({
          user_email: req.user_email,
          subscription_id: subscriptionId,
          request_id: id,
          source: req.origin === 'ADMIN' || approved ? 'ADMIN' : 'AUTO',
          assigned_by: assignedBy,
          duration_code: req.duration_code,
          assigned_at: now,
          expires_at: new Date(now.getTime() + days * 24 * 60 * 60 * 1000),
          site: req.dir_snapshot_json?.site ?? null,
          business_unit: req.dir_snapshot_json?.businessUnit ?? null,
          eligibility_code: req.dir_snapshot_json?.eligibilityCode ?? null,
          admin_reserved: req.admin_reservation && !!assignedBy,
          admin_reserved_by: req.admin_reservation ? assignedBy : null,
          admin_reserved_at: req.admin_reservation && assignedBy ? now : null,
        })
        .returning('id');
      const aid = Number(row.id);
      await this.transition(trx, id, {
        status: 'ASSIGNED',
        license_at: now,
        completed_at: now,
        assignment_id: aid,
        updated_at: now,
      });
      await trx('buffer_entries')
        .where({ request_id: id, status: 'PENDING' })
        .update({ status: 'DONE', resolved_at: now });
      await trx('queue_entries')
        .where({ request_id: id, status: 'WAITING' })
        .update({ status: 'SERVED', left_at: now });
      // A license went through: a later refusal is a new one.
      await trx('access_refusals').del();
      for (const table of ['queue_entries', 'buffer_entries'])
        await trx(table)
          .whereNotNull('write_refused_at')
          .update({ write_refused_at: null });
      return aid;
    });
    return {
      outcome: 'ASSIGNED',
      requestId: id,
      assignmentId,
      message: 'Your Gemini Code Assist license is active.',
    };
  }

  private async toQueue(
    req: RequestRow,
    requested: number,
  ): Promise<FulfilResult> {
    const id = Number(req.id);
    const now = this.now();
    // Buffered users keep their head start (oracle: internal/service/fulfil.go:282-283).
    const priority =
      req.status === 'BUFFERED'
        ? Math.max(requested, PRIORITY_BUFFERED)
        : requested;
    const newly = !req.queued_at;
    await this.knex.transaction(async trx => {
      await lockPool(trx);
      await trx.raw(
        `INSERT INTO queue_entries (request_id, user_email, priority, enqueued_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_email) WHERE status = 'WAITING' DO NOTHING`,
        [id, req.user_email, priority, now],
      );
      await trx('buffer_entries')
        .where({ request_id: id, status: 'PENDING' })
        .update({ status: 'DONE', resolved_at: now });
      await this.transition(trx, id, {
        status: 'QUEUED',
        reserved_at: null,
        queued_at: trx.raw('coalesce(queued_at, ?)', [now]),
        updated_at: now,
      });
    });
    const waiting = await this.knex('queue_entries')
      .where({ status: 'WAITING' })
      .select('id', 'user_email', 'priority', 'enqueued_at');
    const { positions, depth } = queuePositions(
      waiting.map(w => ({
        id: Number(w.id),
        userEmail: w.user_email,
        priority: w.priority,
        enqueuedAt: new Date(w.enqueued_at),
      })),
    );
    const position = positions.get(req.user_email) ?? depth;
    return {
      outcome: 'QUEUED',
      requestId: id,
      queuePosition: position,
      queueTotal: depth,
      newly,
      message: `The license pool is exhausted. Your request is validated and you are #${position} in the waiting list.`,
    };
  }

  private async toBuffer(
    req: RequestRow,
    stage: BufferStage,
    cause: unknown,
  ): Promise<FulfilResult> {
    const id = Number(req.id);
    const now = this.now();
    const retry = req.status === 'BUFFERED';
    const newly = !req.buffered_at;
    const error = cause instanceof Error ? cause.message : String(cause);
    const attempts = await this.knex.transaction(async trx => {
      await lockPool(trx);
      const { rows } = await trx.raw(
        `INSERT INTO buffer_entries (request_id, user_email, stage, created_at, last_error, attempts, last_attempt_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_email) WHERE status = 'PENDING' DO UPDATE
         SET stage = EXCLUDED.stage, last_error = EXCLUDED.last_error,
             attempts = buffer_entries.attempts + EXCLUDED.attempts, last_attempt_at = EXCLUDED.last_attempt_at
         RETURNING attempts`,
        [id, req.user_email, stage, now, error, retry ? 1 : 0, now],
      );
      await trx('queue_entries')
        .where({ request_id: id, status: 'WAITING' })
        .update({ status: 'BUFFERED', left_at: now });
      const n = Number(rows[0].attempts);
      if (n >= this.options.bufferMaxAttempts) {
        await trx('buffer_entries')
          .where({ request_id: id, status: 'PENDING' })
          .update({ status: 'ABANDONED', resolved_at: now });
        await this.transition(trx, id, {
          status: 'FAILED',
          completed_at: now,
          failure_reason: `${stage}: retries exhausted after ${n} attempts (${error})`,
          updated_at: now,
        });
      } else {
        await this.transition(trx, id, {
          status: 'BUFFERED',
          buffered_at: trx.raw('coalesce(buffered_at, ?)', [now]),
          updated_at: now,
        });
      }
      return n;
    });
    if (attempts >= this.options.bufferMaxAttempts) {
      this.options.logger.error(
        `buffer entry abandoned: request ${id}, stage ${stage}, ${attempts} attempts`,
      );
      return {
        outcome: 'FAILED',
        requestId: id,
        message:
          // The oracle says "Administrators have been notified" (fulfil.go:267) but nobody is yet (#43).
          'The request could not be completed after many retries. Please submit a new request later or contact an administrator.',
      };
    }
    return {
      outcome: 'BUFFERED',
      requestId: id,
      bufferStage: stage,
      newly,
      message:
        'Google did not answer in time. Your request is saved with priority and retried automatically.',
    };
  }

  private async fail(
    req: RequestRow,
    stage: BufferStage,
    cause: unknown,
  ): Promise<FulfilResult> {
    const id = Number(req.id);
    const now = this.now();
    if (!(cause instanceof ShadowSkipped)) {
      this.options.logger.error(
        `request ${id} failed at ${stage}: ${errorText(cause)}`,
      );
    }
    await this.knex.transaction(async trx => {
      await lockPool(trx);
      await this.transition(trx, id, {
        status: 'FAILED',
        completed_at: now,
        failure_reason: `${stage}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        updated_at: now,
      });
      await trx('buffer_entries')
        .where({ request_id: id, status: 'PENDING' })
        .update({ status: 'ABANDONED', resolved_at: now });
      await trx('queue_entries')
        .where({ request_id: id, status: 'WAITING' })
        .update({ status: 'CANCELLED', left_at: now });
    });
    return {
      outcome: 'FAILED',
      requestId: id,
      message:
        'A technical error prevented the assignment. Please contact an administrator.',
    };
  }
}
