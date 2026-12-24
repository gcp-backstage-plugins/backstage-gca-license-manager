/**
 * The user side of the request lifecycle (spec §4, §9.2 `/v1/me/*`, issue #17): status of *My License*, directory
 * check, escalation, withdrawal, submission, renewal, leaving the waiting list. Every rule is enforced here; the UI
 * only renders `MeStatus`.
 *
 * Behavioural oracle (ADR 0003): internal/service/request.go:45-378 and internal/service/home.go:74-211 at 1cb8855.
 * Additions of the spec: training attestation, configurable durations, renewal within `policy.renewalWindowDays`.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  allDoneSteps,
  DAY_MS,
  DirectoryCheckBody,
  EligibilityDecision,
  EscalateBody,
  evaluateEligibility,
  eligibilityCodeForms,
  ExternalRecognition,
  GcaConfig,
  recogniseExternal,
  lastActivity,
  MeStatus,
  newSteps,
  queuePositions,
  RenewBody,
  RequestResult,
  RequestStatus,
  StepRequest,
  stepsFor,
  userState,
  validateAnswers,
  EXTERNAL_ACCOUNT_MESSAGE,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type {
  GcaApprovalHook,
  GcaDirectoryProvider,
  GcaEligibilityRule,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import type { AccessHealth } from './accessHealth';
import {
  CATALOG_SOURCE,
  isRealSource,
  needsNewCheck,
  recordedSource,
} from './checkSource';
import {
  externalAccountPolicy,
  externalSnapshot,
  ExternalValueWarnings,
} from './externalAccounts';
import {
  directoryActivity,
  DirectoryUnavailableError,
  lookupWithTimeout,
} from './directory';
import {
  FulfilmentService,
  FulfilResult,
  RequestClaimError,
  SHADOW_FAILURE_MESSAGE,
} from './fulfilment';
import type { NoticeOutbox } from './noticeOutbox';
import type { Notifier } from './notifier';
import { inPool, lockPool, PoolLockTimeoutError } from './pool';
import { countingCodes } from './allowlist';
import { auditIn } from './writes';

// oracle: internal/service/request.go:145-147
export const DIRECTORY_UNAVAILABLE_MESSAGE =
  'The enterprise directory is unavailable. Your request was not sent: please try again in a few minutes.';
const TECHNICAL_FAILURE_MESSAGE =
  'A technical error prevented the assignment. Please contact an administrator.';
export const EXPIRED_MESSAGE =
  'Your last request expired: no administrator decided on it in time. You can submit a new one.';
const CORRECT_RECORD =
  'Have your directory record corrected, then check your eligibility again.';
/** The outcome of the new check a job makes before it serves a request. */
export interface Recheck {
  /**
   * `ready`: serve it. `refused`: closed. `unchecked`: the check failed, the request is kept. `no-code`: kept, no
   * eligibility code is allowed yet. `busy`: changed by another worker.
   */
  result: 'ready' | 'refused' | 'unchecked' | 'no-code' | 'busy';
  /** A directory lookup was answered during this check. */
  answered: boolean;
}

/** A directory validation older than this must be done again (oracle: internal/service/request.go:336-338). */
export const DIRECTORY_CHECK_VALIDITY_MS = 60 * 60 * 1000;
const HISTORY_ROWS = 10;

const iso = (d: Date | string | null | undefined) =>
  d ? new Date(d).toISOString() : null;
const conflict = (message: string, details?: Record<string, unknown>) =>
  new GcpCoreError('CONFLICT', message, details);

export interface RequestServiceOptions {
  knex: Knex;
  config: GcaConfig;
  fulfilment: FulfilmentService;
  directory: GcaDirectoryProvider;
  /** What `dir_provider` records for this directory (default: its id). */
  directorySource?: string;
  rules: GcaEligibilityRule[];
  hooks: GcaApprovalHook[];
  notifier: Notifier;
  adminAlerts?: Pick<NoticeOutbox, 'escalated' | 'kick'>;
  audit: AuditLog;
  logger: LoggerService;
  now?: () => Date;
  /** Without it the state of the target credentials is unknown. */
  access?: AccessHealth;
}

type Row = Record<string, any>;

const NOT_IN_CATALOG_REASON =
  'Your account was not found in the catalog. Your request is kept until it is found again or an administrator decides.';

interface Assessment {
  outcome: 'OK' | 'FUNCTIONAL_KO' | 'TECHNICAL_KO';
  decision: EligibilityDecision;
  account: Awaited<ReturnType<GcaDirectoryProvider['lookupUser']>>;
  /** TECHNICAL_KO because this account has no status, not because the directory failed. */
  unknownStatus?: boolean;
  /** The recognition of an external account, when the check reached a verdict. */
  external?: ExternalRecognition;
}

export function stepRequest(r: Row): StepRequest {
  return {
    origin: r.origin,
    status: r.status,
    dirOutcome: r.dir_outcome ?? null,
    dirReason: r.dir_reason ?? null,
    escalated: r.escalated_at !== null && r.escalated_at !== undefined,
    decision: r.decision ?? null,
    credentialsDone: !!r.credentials_at,
    licenseDone: !!r.license_at,
    emailDone: !!r.email_at,
    failureReason: r.failure_reason ?? null,
  };
}

/**
 * What the check found, `at` only when an account answered. No account: nothing old stays as current, save what the
 * address alone says of an external one. An outage keeps the last answer, with its date.
 */
function snapshotColumn(a: Assessment, now: Date) {
  const { account } = a;
  if (account || a.external?.status === 'external')
    return {
      dir_snapshot_json: JSON.stringify({
        status: account?.status,
        site: account?.site,
        businessUnit: account?.businessUnit,
        eligibilityCode: account?.eligibilityCode,
        division: account?.division,
        ...(a.external ? externalSnapshot(a.external) : {}),
        at: account ? now : undefined,
      }),
    };
  return a.outcome === 'TECHNICAL_KO' ? {} : { dir_snapshot_json: null };
}

export class RequestService {
  private readonly knex: Knex;
  private readonly now: () => Date;
  private readonly externalWarnings: ExternalValueWarnings;

  constructor(private readonly options: RequestServiceOptions) {
    this.knex = options.knex;
    this.now = options.now ?? (() => new Date());
    this.externalWarnings = new ExternalValueWarnings(options.logger, this.now);
  }

  private get policy() {
    return this.options.config.policy;
  }

  private trainingRequired() {
    return this.policy.eligibility.requireTrainingAttestation;
  }

  // ------------------------------------------------------------------ status

  async status(email: string, opts: { isAdmin: boolean }): Promise<MeStatus> {
    const { knex } = this;
    const now = this.now();
    const cfg = this.options.config;
    const active = await knex('license_assignments')
      .where({ user_email: email })
      .whereNull('ended_at')
      .first();
    const buffer = await knex('buffer_entries')
      .where({ user_email: email, status: 'PENDING' })
      .first();
    const open = await knex('license_requests')
      .where({ user_email: email })
      .whereIn('status', [
        'DRAFT',
        'DIRECTORY_KO',
        'PENDING_ADMIN',
        'QUEUED',
        'BUFFERED',
      ])
      .first();
    const latest = await knex('license_requests')
      .where({ user_email: email })
      .orderBy([
        { column: 'created_at', order: 'desc' },
        { column: 'id', order: 'desc' },
      ])
      .first();
    const state = userState({
      licensed: !!active,
      buffered: !!buffer,
      open: open?.status as RequestStatus | undefined,
      latest: latest?.status as RequestStatus | undefined,
    });

    const pool = await this.poolCounters();
    const counts = await knex('license_requests')
      .where({ user_email: email })
      .select(
        knex.raw('count(*)::int as requests'),
        knex.raw(
          "count(*) filter (where decision = 'REJECTED')::int as rejections",
        ),
      )
      .first();

    const out: MeStatus = {
      email,
      state,
      shadowMode: opts.isAdmin && cfg.shadowMode,
      isAdmin: opts.isAdmin,
      pool,
      steps: newSteps({ trainingRequired: this.trainingRequired() }),
      counts: {
        requests: Number(counts?.requests ?? 0),
        rejections: Number(counts?.rejections ?? 0),
      },
      rejections: [],
      previousLicenses: [],
      lastFailure: null,
      form: {
        durations: this.policy.durations,
        defaultDuration: this.policy.defaultDuration,
        questions: this.policy.questions,
        trainingRequired: this.trainingRequired(),
        codeLabel: this.policy.eligibility.codeLabel,
        renewalWindowDays: this.policy.renewalWindowDays,
      },
      links: { ...cfg.links },
    };

    const shown: Row | undefined =
      buffer &&
      (await knex('license_requests').where({ id: buffer.request_id }).first())
        ? await knex('license_requests')
            .where({ id: buffer.request_id })
            .first()
        : open ??
          (state === 'REJECTED' || latest?.status === 'FAILED'
            ? latest
            : undefined);
    if (shown) out.request = this.requestView(shown);

    if (active) {
      const req = active.request_id
        ? await knex('license_requests')
            .where({ id: active.request_id })
            .first()
        : undefined;
      out.steps = allDoneSteps(req ? stepRequest(req) : null);
      const expiresAt = new Date(active.expires_at);
      const opensAt = new Date(
        expiresAt.getTime() - this.policy.renewalWindowDays * DAY_MS,
      );
      const last = lastActivity({
        assignedAt: new Date(active.assigned_at),
        expiresAt,
        migratedAt: active.migrated_at ? new Date(active.migrated_at) : null,
        lastUsageAt: active.last_usage_at
          ? new Date(active.last_usage_at)
          : null,
        adminReserved: active.admin_reserved,
      });
      const access =
        (await this.options.access?.(email, new Date(active.assigned_at))) ??
        'UNKNOWN';
      out.activeLicense = {
        assignedAt: iso(active.assigned_at)!,
        expiresAt: iso(expiresAt)!,
        lastUsageAt: iso(active.last_usage_at),
        idleRemovalAt: active.admin_reserved
          ? null
          : iso(new Date(last.getTime() + this.policy.unusedDays * DAY_MS)),
        adminReserved: active.admin_reserved,
        durationCode: active.duration_code,
        renewable: now.getTime() >= opensAt.getTime(),
        renewalOpensAt: opensAt.toISOString(),
        // `OK` when unmanaged, as before the flag: a page that ignores it reads the same.
        credentials: access === 'UNMANAGED' ? 'OK' : access,
        credentialsManaged: access !== 'UNMANAGED',
      };
      return out;
    }

    const history = await knex('license_assignments')
      .where({ user_email: email })
      .whereNotNull('ended_at')
      .orderBy('ended_at', 'desc')
      .limit(HISTORY_ROWS);
    out.previousLicenses = history.map(h => ({
      assignedAt: iso(h.assigned_at)!,
      endedAt: iso(h.ended_at)!,
      durationCode: h.duration_code,
      endReason: h.end_reason,
    }));
    const rejected = await knex('license_requests')
      .where({ user_email: email, decision: 'REJECTED' })
      .orderBy('decided_at', 'desc')
      .limit(HISTORY_ROWS);
    out.rejections = rejected.map(r => ({
      decidedAt: iso(r.decided_at),
      escalationReason: r.escalation_reason,
      decidedBy: r.decision_by,
      reason: r.decision_reason,
    }));

    if (buffer) {
      const pending = await knex('buffer_entries')
        .where({ status: 'PENDING' })
        .orderBy([{ column: 'created_at' }, { column: 'id' }])
        .pluck('user_email');
      out.buffer = {
        stage: buffer.stage,
        attempts: buffer.attempts,
        createdAt: iso(buffer.created_at)!,
        position: pending.indexOf(email) + 1,
        total: pending.length,
      };
      if (shown)
        out.steps = stepsFor(stepRequest(shown), buffer, this.stepOpts());
      return out;
    }
    if (open) {
      out.steps = stepsFor(stepRequest(open), null, this.stepOpts());
      if (open.status === 'QUEUED') {
        const waiting = await knex('queue_entries')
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
        const mine = waiting.find(w => w.user_email === email);
        out.queue = {
          position: positions.get(email) ?? depth,
          total: depth,
          enqueuedAt: iso(mine?.enqueued_at ?? open.queued_at)!,
          requestedAt: iso(open.created_at)!,
        };
      }
      return out;
    }
    if (latest && (latest.status === 'REJECTED' || latest.status === 'FAILED'))
      out.steps = stepsFor(stepRequest(latest), null, this.stepOpts());
    if (latest?.status === 'FAILED')
      out.lastFailure = /shadow mode/.test(latest.failure_reason ?? '')
        ? SHADOW_FAILURE_MESSAGE
        : TECHNICAL_FAILURE_MESSAGE;
    if (latest?.status === 'EXPIRED') out.lastFailure = EXPIRED_MESSAGE;
    return out;
  }

  private stepOpts() {
    return { trainingRequired: this.trainingRequired() };
  }

  private requestView(r: Row): NonNullable<MeStatus['request']> {
    return {
      id: Number(r.id),
      status: r.status,
      createdAt: iso(r.created_at)!,
      durationCode: r.duration_code,
      answers: r.form_answers_json ?? {},
      trainingAck: r.training_ack,
      dirReasonCode: r.dir_reason_code ?? null,
      dirReason: r.dir_reason ?? null,
      dirOutcome: r.dir_outcome ?? null,
      dirValidUntil:
        r.dir_outcome === 'OK' &&
        r.dir_checked_at &&
        (this.options.config.shadowMode || !needsNewCheck(r))
          ? new Date(
              new Date(r.dir_checked_at).getTime() +
                DIRECTORY_CHECK_VALIDITY_MS,
            ).toISOString()
          : null,
      canEscalate: this.canEscalate(r),
      escalation: r.escalated_at
        ? {
            orgUnit: r.escalation_org_unit ?? null,
            project: r.escalation_project ?? null,
            reason: r.escalation_reason ?? null,
          }
        : null,
      failureReason: r.failure_reason ?? null,
    };
  }

  /** Google counters of the current order minus the live reservations; `null` when Google cannot answer. */
  async poolCounters(): Promise<MeStatus['pool']> {
    const current = await this.knex('subscriptions')
      .where({ is_current: true })
      .first('id');
    if (!current) return null;
    try {
      const snap = await this.options.fulfilment.poolSnapshot(current.id);
      const depth = await this.knex('queue_entries')
        .where({ status: 'WAITING' })
        .count({ n: '*' })
        .first();
      return {
        assigned: snap.total - snap.available,
        total: snap.total,
        effectiveAvailable: snap.effective,
        exhausted: snap.effective <= 0,
        nextPosition: Number(depth?.n ?? 0) + 1,
      };
    } catch (e) {
      this.options.logger.warn(
        `pool counters unavailable: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      return null;
    }
  }

  // ------------------------------------------------------------------ directory check

  /** Steps 1-5 (oracle: internal/service/request.go:45-140). */
  async directoryCheck(
    email: string,
    body: DirectoryCheckBody,
  ): Promise<RequestResult> {
    await this.ensureCanRequest(email);
    if (this.trainingRequired() && !body.trainingAck)
      throw new GcpCoreError(
        'INVALID_REQUEST',
        'The required training must be completed first.',
        { field: 'trainingAck' },
      );
    if (!this.policy.durations.some(d => d.code === body.duration))
      throw new GcpCoreError(
        'INVALID_REQUEST',
        'Please select a valid duration.',
        {
          field: 'duration',
        },
      );
    const v = validateAnswers(this.policy.questions, body.answers);
    if (!v.answers)
      throw new GcpCoreError('INVALID_REQUEST', v.error!, { field: 'answers' });

    const now = this.now();
    const fields = {
      training_ack: body.trainingAck,
      duration_code: body.duration,
      form_answers_json: JSON.stringify(v.answers),
      admin_reservation: false,
      updated_at: now,
    };
    const open = await this.knex('license_requests')
      .where({ user_email: email })
      .whereIn('status', [
        'DRAFT',
        'DIRECTORY_KO',
        'PENDING_ADMIN',
        'QUEUED',
        'BUFFERED',
      ])
      .first();
    let id: number;
    if (!open) {
      try {
        const [row] = await inPool(this.knex, trx =>
          trx('license_requests')
            .insert({
              user_email: email,
              status: 'DRAFT',
              origin: 'FORM',
              ...fields,
            })
            .returning('id'),
        );
        id = Number(row.id);
      } catch (e) {
        if ((e as { code?: string }).code === '23505')
          throw conflict(
            'A request is already in progress, please refresh the page.',
          );
        throw e;
      }
    } else if (open.status === 'DRAFT' || open.status === 'DIRECTORY_KO') {
      id = Number(open.id);
    } else {
      throw conflict('A request is already in progress.', {
        requestId: Number(open.id),
      });
    }

    const checked = await this.assess(email, v.answers, body.trainingAck);
    const { outcome, decision } = checked;
    await inPool(this.knex, trx =>
      trx('license_requests')
        .where({ id })
        .whereIn('status', ['DRAFT', 'DIRECTORY_KO'])
        .update({
          ...fields,
          ...this.checkColumns(checked, now),
          status: outcome === 'FUNCTIONAL_KO' ? 'DIRECTORY_KO' : 'DRAFT',
        }),
    );
    if (outcome === 'TECHNICAL_KO')
      return {
        requestId: id,
        outcome: 'DIRECTORY_UNAVAILABLE',
        message: DIRECTORY_UNAVAILABLE_MESSAGE,
      };
    if (outcome === 'FUNCTIONAL_KO')
      return {
        requestId: id,
        outcome: 'DIRECTORY_KO',
        message: [
          decision.message ?? 'You are not eligible for automatic approval.',
          ...(this.departed(
            decision.reasonCode,
            checked.account?.status,
            this.directorySource,
          )
            ? [CORRECT_RECORD]
            : []),
        ].join(' '),
      };
    return {
      requestId: id,
      outcome: 'DRAFT',
      message: 'The directory validated your request: you can submit it.',
    };
  }

  /** One lookup and the rules on its answer: a directory that cannot answer is never a refusal. */
  private async assess(
    email: string,
    answers: Record<string, string>,
    trainingCompleted: boolean,
  ): Promise<Assessment> {
    // oracle: internal/service/request.go:92-99 (never auto-approved, no directory dependency)
    const byEmail = this.recognise(email);
    if (byEmail.status === 'external')
      return {
        outcome: 'FUNCTIONAL_KO',
        decision: {
          eligible: false,
          reasonCode: 'EXTERNAL_ACCOUNT',
          message: EXTERNAL_ACCOUNT_MESSAGE,
        },
        account: null,
        external: byEmail,
      };
    let account: Assessment['account'] = null;
    try {
      account = await lookupWithTimeout(
        this.options.directory,
        email,
        this.options.config.directory.timeoutMs,
      );
      if (
        account &&
        directoryActivity(
          account.status,
          this.policy.eligibility.allowedAccountStatuses,
        ) === 'unknown'
      ) {
        // Defect class 1: an unknown activity is a finding, never a refusal.
        this.options.logger.warn(
          'directory account without a status: check directory.fieldMapping.status',
        );
        throw new DirectoryUnavailableError('account status unknown');
      }
      let decision = await this.eligibility(
        email,
        account,
        answers,
        trainingCompleted,
      );
      // The external rule speaks first: an inactive account is told that, since it decides what comes next.
      if (
        account &&
        decision.reasonCode === 'EXTERNAL_ACCOUNT' &&
        this.departed(undefined, account.status, this.directorySource)
      )
        decision = {
          eligible: false,
          reasonCode: 'ACCOUNT_STATUS',
          message: `Your directory account status is ${JSON.stringify(
            account.status,
          )}.`,
        };
      return {
        outcome: decision.eligible ? 'OK' : 'FUNCTIONAL_KO',
        decision,
        account,
        external: this.recognise(email, account),
      };
    } catch (e) {
      if (!(e instanceof DirectoryUnavailableError)) throw e;
      this.options.logger.warn(
        `enterprise directory unavailable: ${e.diagnosis}`,
      );
      return {
        outcome: 'TECHNICAL_KO',
        decision: { eligible: true },
        account,
        unknownStatus: e.message === 'account status unknown',
      };
    }
  }

  /**
   * Whether a real directory says this person has left or is inactive (decisions approvals.inactive-account and
   * directory.confirmed-leaver): no administrator can give them a license, so there is nothing to escalate. A catalog
   * or a simulator proves neither; an outage or a missing status never gets here.
   */
  private departed(
    reasonCode: string | undefined,
    status: string | undefined,
    source: string,
  ): boolean {
    if (source === CATALOG_SOURCE || !isRealSource(source)) return false;
    return (
      reasonCode === 'ACCOUNT_NOT_FOUND' ||
      directoryActivity(
        status,
        this.policy.eligibility.allowedAccountStatuses,
      ) === 'inactive'
    );
  }

  /** Whether the user may send this request to the administrators, on what its check found. */
  private canEscalate(r: Row): boolean {
    return (
      r.status === 'DIRECTORY_KO' &&
      !this.departed(
        r.dir_reason_code ?? undefined,
        r.dir_snapshot_json?.status,
        recordedSource(r) ?? this.directorySource,
      )
    );
  }

  /** The columns of a check, with the directory that answered it. */
  private checkColumns(a: Assessment, now: Date) {
    return {
      dir_outcome: a.outcome,
      dir_provider: this.directorySource,
      dir_provider_at: now,
      dir_checked_at: now,
      dir_reason_code: a.decision.reasonCode ?? null,
      dir_reason:
        a.outcome === 'TECHNICAL_KO'
          ? DIRECTORY_UNAVAILABLE_MESSAGE
          : a.decision.message ?? null,
      ...snapshotColumn(a, now),
    };
  }

  /**
   * Before a job serves a waiting or buffered request on a live plugin: a check that no real directory answered is
   * done again. Refused: the request is closed with its reason, leaves the list and the user is told. Otherwise the
   * request and its place are kept, also when the check itself fails, but no seat stays reserved for it.
   */
  async recheckRequest(id: number): Promise<Recheck> {
    const res = await this.checkAgain(id);
    if (res.result === 'unchecked' || res.result === 'no-code')
      await this.options.fulfilment.releaseReservation(id);
    return res;
  }

  private async checkAgain(id: number): Promise<Recheck> {
    const kept = (result: Recheck['result'], answered = false): Recheck => ({
      result,
      answered,
    });
    if (this.options.config.shadowMode) return kept('ready');
    const r: Row | undefined = await this.knex('license_requests')
      .where({ id })
      .whereIn('status', ['QUEUED', 'BUFFERED'])
      .first();
    if (!r || !needsNewCheck(r)) return kept('ready');
    // With an empty list everyone would be refused: the operator has not finished going live.
    if (!(await this.allowedCodes().first())) return kept('no-code');
    const external = this.recognise(r.user_email).status === 'external';
    const failed = (why: string, answered: boolean) => {
      this.options.logger.warn(`request ${id} could not be checked: ${why}`);
      return kept('unchecked', answered);
    };
    let checked: Assessment;
    try {
      checked = await this.assess(
        r.user_email,
        r.form_answers_json ?? {},
        // A holder moved to a new order attested the training with the request that got the license.
        r.origin === 'MIGRATION' || r.training_ack,
      );
    } catch (e) {
      // An adopter rule that throws concerns this request only. Its message may name the user: not logged.
      return failed(
        `the eligibility check threw ${(e as Error)?.name}`,
        !external,
      );
    }
    if (checked.outcome === 'TECHNICAL_KO')
      return checked.unknownStatus
        ? failed('its account has no status', true)
        : failed('the directory lookup failed', false);
    const answered = !external;
    const now = this.now();
    const refused = checked.outcome === 'FUNCTIONAL_KO';
    // docs/DECISIONS.md `directory.sources`: the catalog cannot confirm a departure, an administrator decides.
    if (
      this.directorySource === 'gcp-core:catalog' &&
      checked.decision.reasonCode === 'ACCOUNT_NOT_FOUND'
    ) {
      // The outcome and its source stay as they were: the request is checked again at the next run.
      // Told once, when the request is first flagged: every run of both jobs finds it again.
      if (r.dir_reason_code === 'ACCOUNT_NOT_FOUND')
        return kept('unchecked', answered);
      await this.knex('license_requests')
        .where({ id, status: r.status })
        .update({
          dir_reason_code: 'ACCOUNT_NOT_FOUND',
          dir_reason: NOT_IN_CATALOG_REASON,
          updated_at: now,
        });
      return failed(
        'its account is not in the catalog: kept for an administrator to decide',
        answered,
      );
    }
    const changed = await inPool(this.knex, async trx => {
      const n = await trx('license_requests')
        .where({ id, status: r.status })
        .where(q =>
          q.whereNull('processing_until').orWhere('processing_until', '<', now),
        )
        .update({
          ...this.checkColumns(checked, now),
          updated_at: now,
          ...(refused
            ? {
                status: 'DIRECTORY_KO',
                reserved_at: null,
                credentials_at: null,
              }
            : {}),
        });
      if (n !== 1 || !refused) return n === 1;
      await trx('queue_entries')
        .where({ request_id: id, status: 'WAITING' })
        .update({ status: 'CANCELLED', left_at: now });
      await trx('buffer_entries')
        .where({ request_id: id, status: 'PENDING' })
        .update({ status: 'ABANDONED', resolved_at: now });
      return true;
    });
    // Changed by someone else meanwhile: left for the next run.
    if (!changed) return kept('busy', answered);
    if (!refused) return kept('ready', answered);
    await this.options.notifier.notify(
      'requestRejected',
      {
        email: r.user_email,
        at: now,
        reason: checked.decision.message,
      },
      id,
    );
    return kept('refused', answered);
  }

  /** Whether the directory answers a lookup, whatever it says of the account. */
  async directoryAnswers(email: string): Promise<boolean> {
    try {
      await lookupWithTimeout(
        this.options.directory,
        email,
        this.options.config.directory.timeoutMs,
      );
      return true;
    } catch (e) {
      if (e instanceof DirectoryUnavailableError) return false;
      throw e;
    }
  }

  /**
   * The eligibility of a current holder on today's directory values, for the directory re-check (spec §7.4): the
   * same rules as a request, with the training considered attested (it was, at the request).
   */
  async recheckEligibility(
    email: string,
    account: Awaited<ReturnType<GcaDirectoryProvider['lookupUser']>>,
  ): Promise<EligibilityDecision> {
    return this.eligibility(email, account, {}, true);
  }

  /** Built-in rules, then the adopter's rules by ascending order (spec §8.2). */
  private async eligibility(
    email: string,
    account: Awaited<ReturnType<GcaDirectoryProvider['lookupUser']>>,
    answers: Record<string, string>,
    trainingCompleted: boolean,
  ): Promise<EligibilityDecision> {
    const code = account?.eligibilityCode?.trim().toLowerCase() ?? '';
    const allowed = code !== '' && (await this.codeAllowed(code));
    this.externalWarnings.report(this.recognise(email, account));
    const builtIn = evaluateEligibility(
      {
        ...externalAccountPolicy(this.options.config),
        allowedAccountStatuses: this.policy.eligibility.allowedAccountStatuses,
        codePattern: this.policy.eligibility.codePattern,
        allowedBusinessUnits: this.policy.eligibility.allowedBusinessUnits,
        requireTrainingAttestation: this.trainingRequired(),
      },
      { email, account, codeAllowed: allowed, trainingCompleted },
    );
    if (!builtIn.eligible) return builtIn;
    for (const rule of this.options.rules) {
      const d = await rule.evaluate({
        email,
        account,
        formAnswers: answers,
        trainingCompleted,
      });
      if (!d.eligible) return d;
    }
    return builtIn;
  }

  private recognise(
    email: string,
    account?: Awaited<ReturnType<GcaDirectoryProvider['lookupUser']>>,
  ) {
    return recogniseExternal(
      externalAccountPolicy(this.options.config),
      email,
      account,
    );
  }

  private get directorySource() {
    return this.options.directorySource ?? this.options.directory.id;
  }

  private allowedCodes() {
    return countingCodes(this.knex, {
      shadowMode: this.options.config.shadowMode,
      directorySource: this.directorySource,
    });
  }

  private async codeAllowed(code: string): Promise<boolean> {
    return !!(await this.allowedCodes()
      .whereIn('code', eligibilityCodeForms(code))
      .first());
  }

  /** oracle: internal/service/request.go:203-215 */
  private async ensureCanRequest(email: string) {
    if (
      await this.knex('license_assignments')
        .where({ user_email: email })
        .whereNull('ended_at')
        .first()
    )
      throw conflict('You already hold a Gemini Code Assist license.');
    if (
      await this.knex('buffer_entries')
        .where({ user_email: email, status: 'PENDING' })
        .first()
    )
      throw conflict(
        'Your previous request is being processed, please come back later.',
      );
  }

  private async owned(email: string, id: number): Promise<Row> {
    const r = await this.knex('license_requests').where({ id }).first();
    if (!r) throw new GcpCoreError('NOT_FOUND', 'Request not found.');
    if (r.user_email !== email)
      throw new GcpCoreError(
        'FORBIDDEN',
        'This request belongs to another user.',
      );
    return r;
  }

  // ------------------------------------------------------------------ escalate / withdraw

  /** oracle: internal/service/request.go:264-306 */
  async escalate(
    email: string,
    id: number,
    body: EscalateBody,
  ): Promise<RequestResult> {
    await this.owned(email, id);
    const now = this.now();
    const n = await inPool(this.knex, async trx => {
      // Read and written under the row lock: a check made meanwhile is the one that counts.
      const r = await trx('license_requests').where({ id }).forUpdate().first();
      if (r.status === 'DIRECTORY_KO' && !this.canEscalate(r))
        throw conflict(
          `This request cannot be sent to an administrator. ${CORRECT_RECORD}`,
        );
      const changed = await trx('license_requests')
        .where({ id, status: 'DIRECTORY_KO' })
        .update({
          status: 'PENDING_ADMIN',
          escalated_at: now,
          escalation_reason: body.reason,
          escalation_org_unit: body.orgUnit,
          escalation_project: body.project,
          escalation_comment: body.comment || null,
          updated_at: now,
        });
      // Recorded with the escalation, sent after the answer.
      if (changed === 1) await this.options.adminAlerts?.escalated(trx, id);
      return changed;
    });
    if (n !== 1) throw conflict('This request cannot be escalated anymore.');
    await this.options.notifier.notify(
      'requestEscalated',
      { email, at: now },
      id,
    );
    void this.options.adminAlerts?.kick();
    await this.hook('onEscalated', {
      requestId: id,
      userEmail: email,
      actor: email,
      reason: body.reason,
      at: now,
    });
    return {
      requestId: id,
      outcome: 'PENDING_ADMIN',
      message: 'Your request was sent to the administrators.',
    };
  }

  /** oracle: internal/service/request.go:309-323 */
  async withdraw(email: string, id: number): Promise<RequestResult> {
    await this.owned(email, id);
    const now = this.now();
    const n = await inPool(this.knex, trx =>
      trx('license_requests')
        .where({ id })
        .whereIn('status', ['DRAFT', 'DIRECTORY_KO'])
        .update({
          status: 'ABANDONED',
          completed_at: now,
          failure_reason: 'Closed by the user after the directory validation',
          updated_at: now,
        }),
    );
    if (n !== 1) throw conflict('This request cannot be closed anymore.');
    return {
      requestId: id,
      outcome: 'ABANDONED',
      message: 'Your request is closed.',
    };
  }

  // ------------------------------------------------------------------ submit

  /** Steps 7-9 within the UX budget (oracle: internal/service/request.go:328-342). */
  async submit(email: string, id: number): Promise<RequestResult> {
    const r = await this.owned(email, id);
    if (r.status !== 'DRAFT' || r.dir_outcome !== 'OK')
      throw conflict(
        'This request is not ready for submission, please refresh the page.',
      );
    if (
      !r.dir_checked_at ||
      this.now().getTime() - new Date(r.dir_checked_at).getTime() >
        DIRECTORY_CHECK_VALIDITY_MS ||
      (!this.options.config.shadowMode && needsNewCheck(r)) ||
      // A pattern set since the check: a new one refuses it, with the way to the administrators.
      this.recognise(email).status === 'external'
    )
      throw conflict(
        'The directory validation is too old, please validate again.',
      );
    let res: FulfilResult;
    try {
      res = await this.options.fulfilment.submit(id, { actor: email });
    } catch (e) {
      if (e instanceof RequestClaimError)
        throw conflict('This request is already being processed.');
      if (e instanceof PoolLockTimeoutError)
        throw new GcpCoreError(
          'LOCKED',
          'Many requests are being processed: please submit again in a minute.',
        );
      throw e;
    }
    await this.afterFulfilment(email, res, {});
    return this.toResult(res);
  }

  /** Notifications and hooks of a pipeline outcome (oracle: internal/service/notify.go:170-195). */
  async afterFulfilment(
    email: string,
    res: FulfilResult,
    opts: { approvedBy?: string },
  ): Promise<void> {
    const now = this.now();
    if (res.outcome === 'ASSIGNED') {
      await this.sendAssigned(res.requestId);
      await this.hook('onAssigned', {
        requestId: res.requestId,
        userEmail: email,
        actor: opts.approvedBy ?? email,
        at: now,
      });
    } else if (opts.approvedBy) {
      // Not active at once: the notice outbox sends `requestApproved`, and tries again after a failure.
    } else if (res.outcome === 'QUEUED' && res.newly) {
      await this.options.notifier.notify(
        'queued',
        { email, at: now, queuePosition: res.queuePosition },
        res.requestId,
      );
    } else if (res.outcome === 'BUFFERED' && res.newly) {
      await this.options.notifier.notify(
        'buffered',
        { email, at: now, stage: res.bufferStage },
        res.requestId,
      );
    }
  }

  /**
   * Step 9: the confirmation; `email_at` is set once sent, else the buffer job retries (notify.go:220-241). An
   * UNREACHABLE confirmation (live, nobody to reach) is not the e-mail step done either: retried at the next pass, the
   * administrators alerted by the notifier (decision notifications.unreachable-confirmation).
   */
  async sendAssigned(requestId: number): Promise<boolean> {
    const req = await this.knex('license_requests')
      .where({ id: requestId })
      .first();
    if (!req?.assignment_id) return false;
    const a = await this.knex('license_assignments')
      .where({ id: req.assignment_id })
      .first();
    if (!a || a.ended_at) return false;
    const label = this.policy.durations.find(
      d => d.code === a.duration_code,
    )?.label;
    const status = await this.options.notifier.notify(
      a.admin_reserved ? 'licenseReserved' : 'licenseAssigned',
      {
        email: req.user_email,
        at: this.now(),
        expiresAt: new Date(a.expires_at),
        durationLabel: label,
        unusedDays: a.admin_reserved ? undefined : this.policy.unusedDays,
        actor: a.assigned_by ?? undefined,
      },
      requestId,
    );
    // A disabled event or shadow mode is final: nothing to retry. A failed or unreachable delivery is retried.
    if (status === 'FAILED' || status === 'UNREACHABLE') return false;
    await this.knex('license_requests')
      .where({ id: requestId })
      .update({ email_at: this.now() });
    return true;
  }

  private toResult(res: FulfilResult): RequestResult {
    return {
      requestId: res.requestId,
      outcome: res.outcome,
      message: res.message,
      ...(res.queuePosition !== undefined
        ? { queuePosition: res.queuePosition, queueTotal: res.queueTotal }
        : {}),
    };
  }

  // ------------------------------------------------------------------ renew / leave queue

  /** spec §4.3 *Active*: renew within `policy.renewalWindowDays` before the planned end; the new period starts there. */
  async renew(email: string, body: RenewBody): Promise<RequestResult> {
    const a = await this.knex('license_assignments')
      .where({ user_email: email })
      .whereNull('ended_at')
      .first();
    if (!a) throw conflict('You do not hold an active license.');
    const code = body.duration ?? a.duration_code;
    const duration = this.policy.durations.find(d => d.code === code);
    if (!duration)
      throw new GcpCoreError(
        'INVALID_REQUEST',
        'Please select a valid duration.',
        { field: 'duration' },
      );
    const now = this.now();
    const expiresAt = new Date(a.expires_at);
    const opensAt =
      expiresAt.getTime() - this.policy.renewalWindowDays * DAY_MS;
    if (now.getTime() < opensAt)
      throw conflict(
        `Renewal opens on ${new Date(opensAt).toISOString().slice(0, 10)}.`,
      );
    const next = new Date(expiresAt.getTime() + duration.days * DAY_MS);
    // The extension and its audit row commit together (defect class 2).
    await inPool(this.knex, async trx => {
      const n = await trx('license_assignments')
        .where({ id: a.id, expires_at: a.expires_at })
        .whereNull('ended_at')
        .update({ expires_at: next, duration_code: code });
      if (n !== 1)
        throw conflict(
          'The license changed meanwhile, please refresh the page.',
        );
      await auditIn(trx).append({
        actor: email,
        action: 'license.renew',
        target: email,
        dryRun: false,
        details: {
          assignmentId: Number(a.id),
          from: expiresAt.toISOString(),
          to: next.toISOString(),
          duration: code,
        },
      });
    });
    return {
      requestId: Number(a.request_id ?? 0),
      outcome: 'RENEWED',
      message: `Your license now ends on ${next.toISOString().slice(0, 10)}.`,
    };
  }

  /** oracle: internal/service/request.go:345-363 */
  async leaveQueue(email: string): Promise<RequestResult> {
    const now = this.now();
    return this.knex.transaction(async trx => {
      await lockPool(trx);
      const req = await trx('license_requests')
        .where({ user_email: email, status: 'QUEUED' })
        .forUpdate()
        .first();
      if (!req) throw conflict('You are not in the waiting list.');
      await trx('queue_entries')
        .where({ request_id: req.id, status: 'WAITING' })
        .update({ status: 'LEFT', left_at: now });
      await trx('license_requests')
        .where({ id: req.id, status: 'QUEUED' })
        .update({
          status: 'ABANDONED',
          completed_at: now,
          failure_reason: 'Left the waiting list',
          updated_at: now,
        });
      return {
        requestId: Number(req.id),
        outcome: 'LEFT_QUEUE' as const,
        message: 'You left the waiting list.',
      };
    });
  }

  private async hook(
    name: 'onEscalated' | 'onAssigned',
    event: Parameters<NonNullable<GcaApprovalHook['onAssigned']>>[0],
  ) {
    for (const h of this.options.hooks) {
      try {
        await h[name]?.(event);
      } catch (e) {
        // A hook's message may name the user: only the class of its error is logged.
        this.options.logger.warn(
          `approval hook ${h.id}.${name} failed: ${(e as Error)?.name}`,
        );
      }
    }
  }
}
