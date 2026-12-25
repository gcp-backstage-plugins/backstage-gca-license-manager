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
  holdsReservation,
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
import {
  CredentialsError,
  MembershipLister,
  UNTOLD_ACCESS,
  WHOLE_ACCESS,
} from './credentials';
import { errorText } from './logText';
import type { NoticeOutbox } from './noticeOutbox';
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
   * The request was refused while others got through, earlier and again now: a refusal that may be about one person
   * ends it.
   */
  endIfAboutOne?: boolean;
  /** Claim the request only while it is in one of these statuses. */
  from?: RequestStatus[];
  /**
   * Google already licenses the user, on this order (read just before): the license is only recorded, whatever the
   * last check and whether the access can be given. Another order current by then: `OrderChangedError`.
   */
  knownLicensed?: string;
  /** With `knownLicensed`: the directory does not confirm the person, who is not given the access. */
  withholdAccess?: WithheldBecause;
  /** The claim the caller already holds on the request: kept for it when the order changed. */
  held?: Date;
  /** Written with the record of the license, in its transaction. */
  recordAudit?: Parameters<AuditLog['append']>[0];
  /** Written with the claim, in one transaction: the decision of whoever asked for this run. */
  claimAudit?: Parameters<AuditLog['append']>[0];
}

/** Why a directory did not confirm a person: it answered and did not, or it did not answer. */
export type WithheldBecause = 'refused' | 'unanswered';

/** How long a worker's claim on a request lasts (a crashed worker frees it after this). */
export const CLAIM_TTL_MS = 2 * 60 * 1000;

/** The statuses a fulfilment may leave; any transition is guarded by them. */
const FULFILLABLE: RequestStatus[] = [
  'DRAFT',
  'PENDING_ADMIN',
  'QUEUED',
  'BUFFERED',
];

/** The current order changed under a fulfilment: nothing was recorded, it starts again on the new one. */
const ORDER_SWITCHED = Symbol('order switched');
/** Switches a single fulfilment follows before it goes to the buffer. */
const ORDER_ATTEMPTS = 3;

/** The request is not ready, or another worker holds it. */
export class RequestClaimError extends Error {
  constructor(requestId: number) {
    super(
      `request ${requestId} cannot be fulfilled in its current status or is being processed`,
    );
    this.name = 'RequestClaimError';
  }
}

/** Another order is current than the one Google was asked about: it is to be asked again. */
export class OrderChangedError extends Error {}

/**
 * A license Google gave, or may have given, cannot be recorded: the duration of the request has no number of days
 * anymore. The request is kept as it is.
 */
export class UnknownDurationError extends Error {
  constructor(readonly duration: string) {
    super(`unknown duration ${duration}`);
  }
}

export type FulfilOutcome = 'ASSIGNED' | 'QUEUED' | 'BUFFERED' | 'FAILED';
export type BufferStage = 'CREDENTIALS' | 'LICENSE';

export interface FulfilResult {
  outcome: FulfilOutcome;
  requestId: number;
  message: string;
  assignmentId?: number;
  /** Recorded as Google gave it, without the access: `subscription-refresh` gives it. */
  accessPending?: boolean;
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
  /**
   * This attempt made both the group write and the license assignment, and both went through: the only proof that a
   * refusal of another request is about its person.
   */
  provesAccess?: boolean;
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
  /** Where the administrators are told of a refused access; without it, only the error log. */
  adminAlerts?: Pick<NoticeOutbox, 'alert'>;
  /**
   * Asks the directory about the person of a request that keeps `access_withheld` (`RequestService.accessAnswer`);
   * without it the state is kept.
   */
  accessAnswer?: (requestId: number) => Promise<'confirmed' | WithheldBecause>;
  /** Whether Google already licenses the user on the order (pool snapshot); unknown = false. */
  isLicensed?: (subscriptionId: string, email: string) => Promise<boolean>;
}

interface RequestRow {
  license_ended_at?: Date | null;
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
  processing_until: Date | null;
  reserved_at: Date | null;
  reserved_order: string | null;
  /** Kept from the license record this request replaces. */
  access_withheld: boolean;
  credentials_at: Date | null;
  access_added: string[] | null;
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

  /** The current order, and whether Google licenses this user on it. */
  async licensedNow(
    email: string,
    api: 'ADMIN' | 'UX' | 'JOB',
  ): Promise<{ order: string | undefined; licensed: boolean }> {
    const current = await this.knex('subscriptions')
      .where({ is_current: true })
      .first('id');
    if (!current) return { order: undefined, licensed: false };
    const users = await this.options.procurement.enumerateLicensedUsers(
      current.id,
      api,
    );
    return { order: current.id, licensed: users.some(u => u.email === email) };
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
    const req = await this.claim(requestId, opts);
    if (!req) throw new RequestClaimError(requestId);
    let keepClaim = false;
    try {
      this.checkTarget(req, opts.actor);
      // The last barrier of every path that assigns: the callers check again before they get here.
      if (!this.options.shadowMode && !opts.knownLicensed && needsNewCheck(req))
        throw new UncheckedRequestError(requestId);
      for (let i = 0; i < ORDER_ATTEMPTS; i++) {
        const result = await this.fulfil(req, opts);
        if (result !== ORDER_SWITCHED) return result;
      }
      return await this.toBuffer(
        req,
        this.firstPendingStage(req),
        new Error('the current order kept changing'),
      );
    } catch (e) {
      keepClaim = e instanceof OrderChangedError && !!opts.held;
      throw e;
    } finally {
      // Only its own claim: another worker may have taken the request since.
      if (!keepClaim)
        await this.knex('license_requests')
          .where({ id: requestId, processing_until: req.processing_until })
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
  private async claim(
    requestId: number,
    opts: SubmitOptions,
  ): Promise<RequestRow | undefined> {
    const audit = opts.claimAudit;
    if (!audit) return this.claimIn(this.knex, requestId, opts);
    return this.knex.transaction(async trx => {
      const row = await this.claimIn(trx, requestId, opts);
      if (row) await auditIn(trx).append(audit);
      return row;
    });
  }

  private async claimIn(
    db: Knex,
    requestId: number,
    { from = FULFILLABLE, held, knownLicensed }: SubmitOptions,
  ): Promise<RequestRow | undefined> {
    const now = this.now();
    const rows: RequestRow[] = await db('license_requests')
      .where({ id: requestId })
      .whereIn('status', from)
      // A held request is given nothing: only a license Google already gave is recorded.
      .modify(q => {
        if (!knownLicensed) void q.whereNull('held_at');
      })
      .where(q =>
        q
          .where(w => w.where({ status: 'DRAFT', dir_outcome: 'OK' }))
          .orWhere(w =>
            w.where({ status: 'PENDING_ADMIN', decision: 'APPROVED' }),
          )
          .orWhereIn('status', ['QUEUED', 'BUFFERED']),
      )
      .where(q =>
        held
          ? q.where({ processing_until: held })
          : q
              .whereNull('processing_until')
              .orWhere('processing_until', '<', now),
      )
      .update({
        processing_until: held ?? new Date(now.getTime() + CLAIM_TTL_MS),
      })
      .returning('*');
    return rows[0];
  }

  private async mayBeLicensed(email: string): Promise<boolean> {
    try {
      return (await this.licensedNow(email, 'ADMIN')).licensed;
    } catch (e) {
      this.options.logger.warn(`licensed users not read: ${errorText(e)}`);
      return true;
    }
  }

  private async fulfil(
    req: RequestRow,
    opts: SubmitOptions,
  ): Promise<FulfilResult | typeof ORDER_SWITCHED> {
    const id = Number(req.id);
    const email = req.user_email;
    const priority = opts.priority ?? PRIORITY_NORMAL;
    const known = opts.knownLicensed;
    // Review LOT-001 finding 3: an unknown duration fails before any seat or write.
    if (!this.options.durations.some(d => d.code === req.duration_code)) {
      // Never a request ended while Google licenses its user, or cannot say: it is kept as it is (#145).
      if (
        known ||
        (req.status !== 'DRAFT' && (await this.mayBeLicensed(email)))
      )
        throw new UnknownDurationError(req.duration_code);
      return this.fail(
        req,
        this.firstPendingStage(req),
        new Error(`unknown duration ${req.duration_code}`),
      );
    }

    const current = await this.knex('subscriptions')
      .where(
        known ? { is_current: true } : { is_current: true, state: 'ACTIVE' },
      )
      .first();
    if (known && current?.id !== known) throw new OrderChangedError();
    if (!current) return this.toQueue(req, priority);
    // A seat reserved in the pool of a previous order says nothing about this one.
    if (req.reserved_order && req.reserved_order !== current.id)
      req.reserved_at = null;
    // Nor does one older than the stale delay (`holdsReservation`): the seat may be taken since, so it is asked again.
    if (req.reserved_at && !this.stillReserved(req)) req.reserved_at = null;

    let alreadyLicensed = false;
    try {
      alreadyLicensed = !!known || (await this.isLicensed(req, current.id));
    } catch (err) {
      // A refusal from an order replaced meanwhile says nothing about the new one.
      if (!isRetryable(err) && (await this.switchedFrom(current.id)))
        return ORDER_SWITCHED;
      return this.failed(req, this.firstPendingStage(req), err, opts);
    }
    if (!alreadyLicensed && !req.reserved_at) {
      let full: boolean | typeof ORDER_SWITCHED;
      try {
        full = await this.reserveSeat(req, current.id);
      } catch (err) {
        // A busy pool changes nothing: recording a buffer would itself need the lock (defect class 3).
        if (err instanceof PoolLockTimeoutError) throw err;
        if (err instanceof RequestClaimError) throw err;
        // A refusal from an order replaced meanwhile says nothing about the new one.
        if (!isRetryable(err) && (await this.switchedFrom(current.id)))
          return ORDER_SWITCHED;
        return this.failed(req, this.firstPendingStage(req), err, opts);
      }
      if (full === ORDER_SWITCHED) return ORDER_SWITCHED;
      if (full) return this.toQueue(req, priority);
      req.reserved_at = this.now();
      req.reserved_order = current.id;
    }

    // A request that replaces a record keeps its state: the directory is asked again before anything is given. With
    // `knownLicensed` the caller has just asked.
    let { withholdAccess } = opts;
    if (req.access_withheld && !known && !this.options.shadowMode) {
      const answer = (await this.options.accessAnswer?.(id)) ?? 'unanswered';
      withholdAccess = answer === 'confirmed' ? undefined : answer;
    }
    const kept: SubmitOptions = { ...opts, withholdAccess };

    // Both writes are made here, unless Google already licenses the user or the group is not written.
    const provesAccess = !alreadyLicensed && !withholdAccess;
    let stage: BufferStage = 'CREDENTIALS';
    try {
      // Asked again after the waits above: a claim lasts `CLAIM_TTL_MS`. The claim a caller holds is left as it is:
      // it only has a license recorded, and checks its claim by its value.
      if (!opts.held) await this.holdClaim(req);
      // Always granted, also after an earlier attempt did (the grant is idempotent): the member may have been removed
      // since, by the reconciliation while the request waited or by hand.
      // Shadow mode writes nothing: a grant recorded before it is left as it is.
      const grant = !withholdAccess;
      // Kept before the write: what is about to be added is what a hold takes back.
      if (grant && !this.options.shadowMode && !req.access_added)
        await this.noteAccessAdded(req);
      if (grant && (!req.credentials_at || !this.options.shadowMode)) {
        await this.write(
          'gca.credentials.grant',
          email,
          opts.actor,
          'CREDENTIALS',
          () => this.options.credentials.grantAccess(email),
        );
      }
      stage = 'LICENSE';
      if (grant && !req.credentials_at) {
        req.credentials_at = this.now();
        await this.knex('license_requests').where({ id }).update({
          credentials_at: req.credentials_at,
          updated_at: this.now(),
        });
      }
      if (!alreadyLicensed) {
        // Just before the assignment, after the wait on the group.
        await this.holdClaim(req);
        await this.write(
          'gca.license.assign',
          email,
          opts.actor,
          'LICENSE',
          () => this.options.procurement.assign(current.id, [email], 'UX'),
        );
      }
    } catch (err) {
      // Lost, or the pool busy: nothing is counted against a request another worker may hold.
      if (
        err instanceof RequestClaimError ||
        err instanceof PoolLockTimeoutError
      )
        throw err;
      if (err instanceof ShadowSkipped) stage = err.stage;
      if (err instanceof ShadowSkipped)
        return {
          ...(await this.fail(req, stage, err)),
          message: SHADOW_FAILURE_MESSAGE,
        };
      // A refusal from an order replaced meanwhile says nothing about the new one.
      if (!isRetryable(err) && (await this.switchedFrom(current.id)))
        return ORDER_SWITCHED;
      // Google licenses the user: the request never ends without its record.
      if (alreadyLicensed && (known || (await this.wouldEnd(req, err, opts))))
        return this.recordWithoutAccess(req, current.id, err, kept);
      return this.failed(req, stage, err, opts);
    }
    return this.persist(req, current.id, provesAccess, kept);
  }

  /**
   * The access the person does not hold yet. When it cannot be told, that is noted (`UNTOLD_ACCESS`): a hold then takes
   * nothing back, and the reconciliation removes what a person without a license has, as for anyone.
   */
  private async noteAccessAdded(req: RequestRow): Promise<void> {
    const { credentials, logger } = this.options;
    if (credentials.id === 'none') return;
    const email = req.user_email;
    let added: string[] | undefined;
    try {
      const groups = credentials as GcaCredentialsProvider &
        Partial<MembershipLister>;
      if (groups.groupsWithout) added = await groups.groupsWithout(email);
      else
        added = (await credentials.listPrincipals()).some(
          p => p.email === email,
        )
          ? []
          : [WHOLE_ACCESS];
    } catch (err) {
      logger.warn(`access groups not read before a grant: ${errorText(err)}`);
    }
    added ??= [UNTOLD_ACCESS];
    req.access_added = added;
    await this.knex('license_requests')
      .where({ id: Number(req.id) })
      .update({ access_added: added });
  }

  /** The licensed users of the current order, read once for a whole run. */
  async licensedOn(
    order: string,
    api: 'ADMIN' | 'UX' | 'JOB',
  ): Promise<Set<string>> {
    const users = await this.options.procurement.enumerateLicensedUsers(
      order,
      api,
    );
    return new Set(users.map(u => u.email));
  }

  /**
   * Under the pool lock: the request still carries the claim of this run, which starts again, so that nothing else
   * acts on it during the call that follows. Else another worker took it (`RequestClaimError`).
   */
  private async holdClaim(req: RequestRow): Promise<void> {
    const id = Number(req.id);
    const until = new Date(this.now().getTime() + CLAIM_TTL_MS);
    const held = await inPool(
      this.knex,
      trx =>
        trx('license_requests')
          .where({ id, processing_until: req.processing_until })
          .whereIn('status', FULFILLABLE)
          .update({ processing_until: until }),
      this.options.lockWaitMs,
    );
    if (held !== 1) throw new RequestClaimError(id);
    req.processing_until = until;
  }

  /** Whether `failed` would end the request, or only count towards it (a waiting one it would move). */
  private async wouldEnd(
    req: RequestRow,
    err: unknown,
    opts: SubmitOptions,
  ): Promise<boolean> {
    const refusal = accessRefusal(err);
    if (refusal) return !refusal.certain && !!opts.endIfAboutOne;
    if (!isRetryable(err)) return true;
    if (req.status !== 'BUFFERED') return false;
    const entry = await this.knex('buffer_entries')
      .where({ request_id: req.id, status: 'PENDING' })
      .first('attempts');
    return (entry?.attempts ?? 0) + 1 >= this.options.bufferMaxAttempts;
  }

  /**
   * The license Google gave is recorded although the access could not be given: `subscription-refresh` gives it to the
   * holders who miss it.
   */
  private async recordWithoutAccess(
    req: RequestRow,
    subscriptionId: string,
    err: unknown,
    opts: SubmitOptions,
  ): Promise<FulfilResult | typeof ORDER_SWITCHED> {
    this.options.logger.warn(
      `request ${req.id} recorded without its access: ${errorText(err)}`,
    );
    const refusal = accessRefusal(err);
    if (refusal) await this.recordRefusal(refusal, Number(req.id));
    const result = await this.persist(req, subscriptionId, false, opts);
    return result === ORDER_SWITCHED
      ? result
      : { ...result, accessPending: true };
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
    return isRetryable(err)
      ? this.toBuffer(req, stage, err)
      : this.fail(req, stage, err);
  }

  /**
   * Google refused the plugin (issue #101): the person waits, nothing is counted against the request, no seat stays
   * reserved. A new request joins the waiting list; a queued or buffered one stays where it is.
   *
   * Access already given to the group is not taken back here: the user may hold a license the database does not know.
   * The reconciliation of `subscription-refresh` spares such holders and removes the access of the others. Every
   * attempt grants it again; `credentials_at` is cleared so that nothing counts the step as standing.
   */
  private async keep(
    req: RequestRow,
    refusal: AccessRefusal,
    opts: SubmitOptions,
  ): Promise<FulfilResult> {
    const id = Number(req.id);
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
      // Only while this run holds it, or once it moved it (which frees the claim).
      trx('license_requests')
        .where({ id })
        .where(q =>
          q
            .where({ processing_until: req.processing_until })
            .orWhereNull('processing_until'),
        )
        .update({
          reserved_at: null,
          credentials_at: null,
          updated_at: this.now(),
        }),
    );
    return { ...result, message: ACCESS_REFUSED_MESSAGE, refusal };
  }

  /**
   * Records an open refusal. The administrators are alerted by the first one of its call. A request that was already
   * reported for that same call opens none again, so that one person Google refuses does not alert at every run once
   * others got through; unless the refusal is certainly the plugin's own.
   */
  private async recordRefusal(refusal: AccessRefusal, requestId: number) {
    const first = await this.knex.transaction(async trx => {
      const newForRequest = await trx('request_refusals')
        .insert({ request_id: requestId, cause: refusal.cause })
        .onConflict(['request_id', 'cause'])
        .ignore()
        .returning('cause');
      if (newForRequest.length === 0 && !refusal.certain) return false;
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
    if (first) await this.alertAdministrators(refusal, requestId);
  }

  /**
   * The one place where the administrators are alerted of a refused access, once per refused call: an error log and an
   * e-mail (the jobs also report every refused run in `job_runs`). The request is not given to the outbox as its key:
   * two calls refused at the same request are two alerts.
   */
  private async alertAdministrators(refusal: AccessRefusal, requestId: number) {
    this.options.logger.error(
      `Google refused the license manager (${refusal.cause}) at request ${requestId}: requests are kept waiting; check the permissions of its identity (docs/iam-permissions.md)`,
    );
    await this.options.adminAlerts?.alert('adminAccessRefused', {
      at: this.now(),
      refusedCall: refusal.cause,
      requestId,
    });
  }

  private stillReserved(req: RequestRow): boolean {
    return holdsReservation(
      {
        requestId: Number(req.id),
        status: req.status,
        reservedAt: new Date(req.reserved_at!),
        licenseAt: null,
      },
      this.now(),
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
    // An approval that reserved a seat and stopped there may have reached Google too, however long ago and on whatever
    // order: `reserved_order` says so also once the reservation holds nothing.
    const interrupted = req.status === 'PENDING_ADMIN' && !!req.reserved_order;
    if (req.status !== 'BUFFERED' && !interrupted) return false;
    return this.googleLicenses(subscriptionId, req.user_email);
  }

  private async googleLicenses(
    subscriptionId: string,
    email: string,
  ): Promise<boolean> {
    const users = await this.options.procurement.enumerateLicensedUsers(
      subscriptionId,
      'JOB',
    );
    return users.some(u => u.email === email);
  }

  /**
   * A request that a re-check keeps holds no seat: a retry takes one again. A buffered retry asks Google first
   * (`isLicensed`) and records an assignment already made; a waiting one does not, so it keeps its seat when Google
   * licenses the user or cannot answer.
   */
  async releaseReservation(requestId: number): Promise<void> {
    const req = await this.knex('license_requests')
      .where({ id: requestId })
      .whereNotNull('reserved_at')
      .whereNull('license_at')
      .first('status', 'user_email');
    if (!req) return;
    const current = await this.knex('subscriptions')
      .where({ is_current: true })
      .first('id');
    if (current && req.status !== 'BUFFERED') {
      try {
        if (await this.googleLicenses(current.id, req.user_email)) return;
      } catch (e) {
        this.options.logger.warn(
          `request ${requestId} keeps its seat, licensed users not read: ${errorText(
            e,
          )}`,
        );
        return;
      }
    }
    const now = this.now();
    await inPool(this.knex, trx =>
      trx('license_requests')
        .where({ id: requestId, status: req.status })
        .whereNull('license_at')
        .where(q =>
          q.whereNull('processing_until').orWhere('processing_until', '<', now),
        )
        .update({ reserved_at: null, updated_at: now }),
    );
  }

  /**
   * Guarded transition: only from a fulfillable status, else the transaction rolls back. With `claim`, only while the
   * request carries it: a worker that lost it decides nothing. The record of a license Google gave asks for none.
   */
  private async transition(
    trx: Knex.Transaction,
    id: number,
    update: Record<string, unknown>,
    claim?: Date,
  ): Promise<void> {
    const n = await trx('license_requests')
      .where(claim ? { id, processing_until: claim } : { id })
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

  /** Whether another order than this one is current (read inside `trx` when the caller holds the pool lock). */
  private async switchedFrom(
    subscriptionId: string,
    trx?: Knex.Transaction,
  ): Promise<boolean> {
    const current = await (trx ?? this.knex)('subscriptions')
      .where({ is_current: true })
      .first('id');
    return !!current && current.id !== subscriptionId;
  }

  /**
   * The critical section: true when the pool is full. Google's counter and the live reservations are read under the
   * pool lock, in the transaction that records the reservation (defect class 3). Throws a retryable error when the
   * lock stays busy.
   */
  private async reserveSeat(
    req: RequestRow,
    subscriptionId: string,
  ): Promise<boolean | typeof ORDER_SWITCHED> {
    const requestId = Number(req.id);
    return inPool(
      this.knex,
      async trx => {
        if (await this.switchedFrom(subscriptionId, trx)) return ORDER_SWITCHED;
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
        const held = await trx('license_requests')
          .where({ id: requestId, processing_until: req.processing_until })
          .update({
            reserved_at: this.now(),
            reserved_order: subscriptionId,
            updated_at: this.now(),
          });
        if (held !== 1) throw new RequestClaimError(requestId);
        return false;
      },
      this.options.lockWaitMs,
    );
  }

  private async persist(
    req: RequestRow,
    subscriptionId: string,
    provesAccess: boolean,
    { actor, recordAudit, withholdAccess }: SubmitOptions,
  ): Promise<FulfilResult | typeof ORDER_SWITCHED> {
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
      // The order switch migrates the licenses under this lock: a record written now on a replaced order would
      // never be moved (issue #46). The oracle has the same window (internal/service/fulfil.go:73-160 at 1cb8855).
      if (await this.switchedFrom(subscriptionId, trx)) return undefined;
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
          access_withheld: !!withholdAccess,
          access_unanswered: withholdAccess === 'unanswered',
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
      // Both writes went through: access works, a later refusal is a new incident.
      if (provesAccess) {
        await trx('access_refusals').del();
        for (const table of ['queue_entries', 'buffer_entries'])
          await trx(table)
            .whereNotNull('write_refused_at')
            .update({ write_refused_at: null });
      }
      if (recordAudit) await auditIn(trx).append(recordAudit);
      return aid;
    });
    if (assignmentId === undefined) return ORDER_SWITCHED;
    return {
      outcome: 'ASSIGNED',
      requestId: id,
      assignmentId,
      provesAccess,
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
        // A renewal replaced at the end of its license keeps the place of that day.
        [id, req.user_email, priority, req.license_ended_at ?? now],
      );
      await trx('buffer_entries')
        .where({ request_id: id, status: 'PENDING' })
        .update({ status: 'DONE', resolved_at: now });
      await this.transition(
        trx,
        id,
        {
          status: 'QUEUED',
          reserved_at: null,
          // Nothing keeps a waiting person in the group: the step is to be done again.
          credentials_at: null,
          queued_at: trx.raw('coalesce(queued_at, ?)', [now]),
          updated_at: now,
        },
        req.processing_until!,
      );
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
        await this.transition(
          trx,
          id,
          {
            status: 'FAILED',
            completed_at: now,
            failure_reason: `${stage}: retries exhausted after ${n} attempts (${error})`,
            updated_at: now,
          },
          req.processing_until!,
        );
      } else {
        await this.transition(
          trx,
          id,
          {
            status: 'BUFFERED',
            buffered_at: trx.raw('coalesce(buffered_at, ?)', [now]),
            updated_at: now,
          },
          req.processing_until!,
        );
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
    await this.knex.transaction(async trx => {
      await lockPool(trx);
      await this.transition(
        trx,
        id,
        {
          status: 'FAILED',
          completed_at: now,
          failure_reason: `${stage}: ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
          updated_at: now,
        },
        req.processing_until!,
      );
      await trx('buffer_entries')
        .where({ request_id: id, status: 'PENDING' })
        .update({ status: 'ABANDONED', resolved_at: now });
      await trx('queue_entries')
        .where({ request_id: id, status: 'WAITING' })
        .update({ status: 'CANCELLED', left_at: now });
    });
    if (!(cause instanceof ShadowSkipped)) {
      this.options.logger.error(
        `request ${id} failed at ${stage}: ${errorText(cause)}`,
      );
    }
    return {
      outcome: 'FAILED',
      requestId: id,
      message:
        'A technical error prevented the assignment. Please contact an administrator.',
    };
  }
}
