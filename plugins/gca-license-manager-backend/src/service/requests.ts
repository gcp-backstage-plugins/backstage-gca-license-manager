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
  OPEN_REQUEST_STATUSES,
  queuePositions,
  RenewalOutcome,
  RenewBody,
  RequestResult,
  RequestStatus,
  StepRequest,
  stepsFor,
  userState,
  validateAnswers,
  PRIORITY_NORMAL,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type {
  GcaApprovalHook,
  GcaCredentialsProvider,
  GcaDirectoryProvider,
  GcaEligibilityRule,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import {
  GcpCoreError,
  isGcpCoreError,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import type { AccessHealth } from './accessHealth';
import {
  CATALOG_SOURCE,
  isRealSource,
  needsNewCheck,
  recordedSource,
  APPROVAL_SOURCE,
  confirmedByCheck,
} from './checkSource';
import {
  externalAccountPolicy,
  externalSnapshot,
  ExternalValueWarnings,
} from './externalAccounts';
import {
  departure,
  directoryActivity,
  DirectoryUnavailableError,
  lookupWithTimeout,
} from './directory';
import {
  CLAIM_TTL_MS,
  WithheldBecause,
  FulfilmentService,
  FulfilResult,
  RequestClaimError,
  SHADOW_FAILURE_MESSAGE,
} from './fulfilment';
import {
  Closing,
  closeUnlessLicensed,
  ClosingResult,
  Withheld,
} from './closing';
import type { AlertVars, NoticeOutbox } from './noticeOutbox';
import type { Notifier } from './notifier';
import type { MembershipLister } from './credentials';
import { UNTOLD_ACCESS, WHOLE_ACCESS } from './credentials';
import { inPool, PoolLockTimeoutError } from './pool';
import { ServingRun, servingRun } from './servingRun';
import { countingCodes } from './allowlist';
import { renewalVars } from './renewal';
import { auditIn, guardedShadowWrite } from './writes';

// oracle: internal/service/request.go:145-147
export const DIRECTORY_UNAVAILABLE_MESSAGE =
  'The enterprise directory is unavailable. Your request was not sent: please try again in a few minutes.';
const TECHNICAL_FAILURE_MESSAGE =
  'A technical error prevented the assignment. Please contact an administrator.';
export const EXPIRED_MESSAGE =
  'Your last request expired: no administrator decided on it in time. You can submit a new one.';
const closedByAdministrator = (reason: string) =>
  `An administrator closed your last request: ${reason} You can submit a new one.`;
const CORRECT_RECORD =
  'Have your directory record corrected, then check your eligibility again.';
const CAN_ESCALATE = 'You can escalate your request to an administrator.';
const RENEWAL_UNAVAILABLE_MESSAGE =
  'The enterprise directory is unavailable. Your license is unchanged: please try again in a few minutes.';
const RENEWAL_EXPIRED =
  'Your license has expired: it cannot be renewed anymore. You can make a new request once it is removed.';
const RENEWAL_WAITING =
  'Your renewal is waiting for an administrator: your license is unchanged until then.';
const LICENSE_CHANGED =
  'The license changed meanwhile, please refresh the page.';
const POOL_BUSY =
  'Many requests are being processed: nothing was changed, try again in a minute.';
const OTHER_REQUEST_OPEN = 'A request of yours is already in progress.';
const CHECK_AGAIN =
  'The directory check of this request cannot be used anymore: check your eligibility again.';
/** The outcome of the new check a job makes before it serves a request. */
export interface Recheck {
  /**
   * `ready`: serve it. `held`: the directory no longer confirms the account of a request it had accepted, which is
   * kept without a license. `refused`: closed. `unchecked`: the check failed, the request is kept. `no-code`: kept, no
   * eligibility code is allowed yet. `busy`: changed by another worker. Of a refused request, asked about at Google
   * first: `licensed`, its license was given and is now recorded; `unrecorded`, given and not recorded, `unasked`,
   * Google cannot say: both keep the request.
   */
  result:
    | 'ready'
    | 'held'
    | 'refused'
    | 'unchecked'
    | 'no-code'
    | 'busy'
    | 'licensed'
    | 'unrecorded'
    | 'unasked';
  /** With `licensed`. */
  recorded?: { withheld?: Withheld };
  /** With `unrecorded`. */
  why?: string;
  /** A directory lookup was answered during this check. */
  answered: boolean;
}

/** Actor of a license recorded when a job's check refused its request. */
export const DIRECTORY_CHECK_ACTOR = 'system:directory-check';

/** A directory validation older than this must be done again (oracle: internal/service/request.go:336-338). */
export const DIRECTORY_CHECK_VALIDITY_MS = 60 * 60 * 1000;
const HISTORY_ROWS = 10;

/** What *My License* calls the state of a renewal request; a withdrawn or superseded one is not shown. */
const RENEWAL_OUTCOMES: Partial<Record<RequestStatus, RenewalOutcome>> = {
  DIRECTORY_KO: 'REFUSED',
  PENDING_ADMIN: 'PENDING_ADMIN',
  REJECTED: 'REJECTED',
  EXPIRED: 'EXPIRED',
  ASSIGNED: 'APPROVED',
};

const dayOf = (d: Date) => d.toISOString().slice(0, 10);

const iso = (d: Date | string | null | undefined) =>
  d ? new Date(d).toISOString() : null;
const conflict = (message: string, details?: Record<string, unknown>) =>
  new GcpCoreError('CONFLICT', message, details);
/** A 409 about a renewal: `details.reason` says which case, for a page that words it itself. */
const notRenewed = (reason: string, message: string) =>
  conflict(message, { reason });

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
  adminAlerts?: Pick<NoticeOutbox, 'alert' | 'escalated' | 'kick'>;
  /** Read to say whether a person not confirmed already holds the access. */
  credentials: Pick<
    GcaCredentialsProvider,
    'id' | 'listPrincipals' | 'revokeAccess'
  >;
  audit: AuditLog;
  logger: LoggerService;
  now?: () => Date;
  /** Without it the state of the target credentials is unknown. */
  access?: AccessHealth;
}

type Row = Record<string, any>;

/**
 * What became of the access added for a request held with a license Google had given. `r` is the request as it was
 * before: a grant made without noting what it added cannot be told either.
 */
function accessFate(
  r: Row,
  takenBack: boolean,
): NonNullable<AlertVars['recordedAccess']> {
  if (takenBack) return 'taken';
  const added: string[] | null = r.access_added;
  if (added?.includes(UNTOLD_ACCESS) || (!added && r.credentials_at))
    return 'manual';
  return added?.length ? 'pending' : 'none';
}

const TAKE_BACKS_A_RUN = 200;

export type Judgment =
  | 'confirmed'
  | 'refused'
  | 'unanswered'
  | 'unjudged'
  | 'unproven';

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

/** What a person who leaves the list is told when the closing did not give them the access. */
function toldWithheld({ why, held }: Withheld): string {
  if (held === 'unmanaged')
    return ' Your eligibility could not be confirmed. Contact an administrator.';
  if (held === 'yes')
    return ' Your eligibility could not be confirmed: the project access you already have is unchanged. Contact an administrator.';
  if (held === 'partial')
    return ' Your eligibility could not be confirmed: the part of the project access you already have is unchanged. Contact an administrator.';
  if (why === 'unanswered')
    return ' Your access to the projects is not given yet: your eligibility could not be checked. It is checked again automatically.';
  if (held === 'unknown')
    return ' Your eligibility could not be confirmed, so this did not give you access to the projects. Contact an administrator.';
  return ' Your access to the projects was not given: your eligibility could not be confirmed. Contact an administrator.';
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
    // The person is told to see an administrator, not why.
    if (!active && shown?.held_at) out.held = true;
    if (!active && shown?.license_ended_at)
      out.licenseEndedAt = new Date(shown.license_ended_at).toISOString();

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
      const renewal = await this.renewalView(Number(active.id), expiresAt);
      if (renewal) out.activeLicense.renewalRequest = renewal;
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
    if (latest?.status === 'ABANDONED' && latest.closed_by)
      out.lastFailure = closedByAdministrator(latest.close_reason);
    return out;
  }

  /** The last renewal request about this license, while its end is the one that request was about. */
  private async renewalView(licenseId: number, expiresAt: Date) {
    const r: Row | undefined = await this.knex('license_requests')
      .where({ renewal_of: licenseId })
      .orderBy('id', 'desc')
      .first();
    const outcome = r && RENEWAL_OUTCOMES[r.status as RequestStatus];
    if (
      !r ||
      !outcome ||
      new Date(r.renewal_expires_at).getTime() !== expiresAt.getTime()
    )
      return undefined;
    return {
      ...this.requestView(r),
      outcome,
      decidedAt: iso(r.decided_at),
      decidedBy: r.decision_by ?? null,
      decisionReason: r.decision_reason ?? null,
    };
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
      canEscalate: r.status === 'DIRECTORY_KO' && !this.escalationBlock(r),
      escalationBlocked:
        r.status === 'DIRECTORY_KO' ? this.escalationBlock(r) : null,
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
      // A refused renewal left open after its license ended is taken over by this new request.
      renewal_of: null,
      renewal_expires_at: null,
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
        const [row] = await this.inUserPool(trx =>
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
    await this.inUserPool(trx =>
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
      decision = this.explained(decision, account);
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
   * Whether a real directory says this person is absent or inactive: no administrator can give them a license, so
   * there is nothing to escalate. A catalog or a simulator proves neither; an outage never gets here.
   */
  private departed(
    reasonCode: string | undefined,
    status: string | undefined,
    source: string,
  ): boolean {
    if (!isRealSource(source) || source === CATALOG_SOURCE) return false;
    return (
      reasonCode === 'ACCOUNT_NOT_FOUND' ||
      departure(
        { status },
        source,
        this.policy.eligibility.allowedAccountStatuses,
      ) === 'inactive'
    );
  }

  /**
   * The refusal as its user and the administrators read it. The external rule speaks first in the engine: an absent
   * or inactive account is told that, since it decides what comes next. Anyone else refused on their presence or
   * status is told an administrator can still decide.
   */
  private explained(
    decision: EligibilityDecision,
    account: Assessment['account'],
  ): EligibilityDecision {
    const source = this.directorySource;
    let out = decision;
    if (
      out.reasonCode === 'EXTERNAL_ACCOUNT' &&
      this.departed(
        account ? undefined : 'ACCOUNT_NOT_FOUND',
        account?.status,
        source,
      )
    )
      out = account
        ? {
            eligible: false,
            reasonCode: 'ACCOUNT_STATUS',
            message: `Your directory account status is ${JSON.stringify(
              account.status,
            )}.`,
          }
        : {
            eligible: false,
            reasonCode: 'ACCOUNT_NOT_FOUND',
            message: 'Your account was not found in the enterprise directory.',
          };
    const about =
      out.reasonCode === 'ACCOUNT_STATUS' ||
      out.reasonCode === 'ACCOUNT_NOT_FOUND';
    if (!about || this.departed(out.reasonCode, account?.status, source))
      return out;
    // Live, a simulated check is never escalated.
    if (!this.options.config.shadowMode && !isRealSource(source)) return out;
    return { ...out, message: `${out.message} ${CAN_ESCALATE}` };
  }

  /** Why a refused request cannot be sent to the administrators, on what its check found. */
  private escalationBlock(r: Row): 'record' | 'new-check' | null {
    // Live, only a check a real directory answered counts, as for a submission.
    if (!this.options.config.shadowMode && needsNewCheck(r)) return 'new-check';
    return this.departed(
      r.dir_reason_code ?? undefined,
      r.dir_snapshot_json?.status,
      recordedSource(r) ?? this.directorySource,
    )
      ? 'record'
      : null;
  }

  /** The refusal of an escalation, saying which case it is. */
  private refuseEscalation(r: Row) {
    const block = this.escalationBlock(r);
    if (!block) return;
    throw conflict(
      block === 'new-check'
        ? CHECK_AGAIN
        : `This request cannot be sent to an administrator. ${CORRECT_RECORD}`,
    );
  }

  /**
   * The lookup at the escalation: whoever a real directory has lost or names inactive since the check is refused, and
   * the request says so from then on. A directory that does not answer changes nothing.
   */
  private async lookUpBeforeEscalating(email: string, r: Row) {
    const source = this.directorySource;
    if (!isRealSource(source) || source === CATALOG_SOURCE) return;
    let account: Assessment['account'];
    try {
      account = await lookupWithTimeout(
        this.options.directory,
        email,
        this.options.config.directory.timeoutMs,
      );
    } catch (e) {
      if (!(e instanceof DirectoryUnavailableError)) throw e;
      this.options.logger.warn(
        `enterprise directory unavailable: ${e.diagnosis}`,
      );
      throw new GcpCoreError(
        'UPSTREAM_UNAVAILABLE',
        DIRECTORY_UNAVAILABLE_MESSAGE,
      );
    }
    const gone = departure(
      account,
      source,
      this.policy.eligibility.allowedAccountStatuses,
    );
    if (!gone) return;
    const now = this.now();
    const found: Assessment = {
      outcome: 'FUNCTIONAL_KO',
      decision:
        gone === 'absent'
          ? {
              eligible: false,
              reasonCode: 'ACCOUNT_NOT_FOUND',
              message:
                'Your account was not found in the enterprise directory.',
            }
          : {
              eligible: false,
              reasonCode: 'ACCOUNT_STATUS',
              message: `Your directory account status is ${JSON.stringify(
                account!.status,
              )}.`,
            },
      account,
      external: this.recognise(email, account),
    };
    // A check recorded meanwhile is newer than this lookup's subject: it is left as it is.
    await this.inUserPool(trx =>
      trx('license_requests')
        .where({
          id: r.id,
          status: 'DIRECTORY_KO',
          dir_checked_at: r.dir_checked_at,
        })
        .update({ ...this.checkColumns(found, now), updated_at: now }),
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
  async recheckRequest(
    id: number,
    /** Written with the closing of a refused request, when someone asked for this check. */
    refusalAudit?: Parameters<AuditLog['append']>[0],
    run: ServingRun = servingRun(),
  ): Promise<Recheck> {
    const res = await this.checkAgain(id, run, refusalAudit);
    if (res.result === 'unchecked' || res.result === 'no-code')
      await this.options.fulfilment.releaseReservation(id);
    return res;
  }

  private async checkAgain(
    id: number,
    run: ServingRun,
    refusalAudit?: Parameters<AuditLog['append']>[0],
  ): Promise<Recheck> {
    const kept = (result: Recheck['result'], answered = false): Recheck => ({
      result,
      answered,
    });
    if (this.options.config.shadowMode) return kept('ready');
    const r: Row | undefined = await this.knex('license_requests')
      .where({ id })
      .where(q =>
        q
          .whereIn('status', ['QUEUED', 'BUFFERED'])
          // Approved and not processed yet, which a job resumes.
          .orWhere({ status: 'PENDING_ADMIN', decision: 'APPROVED' }),
      )
      .first();
    if (!r) return kept('ready');
    if (!needsNewCheck(r)) return this.stillThere(r, run);
    // With an empty list everyone would be refused: the operator has not finished going live.
    if (!(await this.allowedCodes().first())) return kept('no-code');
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
      return failed(`the eligibility check threw ${(e as Error)?.name}`, true);
    }
    if (checked.outcome === 'TECHNICAL_KO')
      return checked.unknownStatus
        ? failed('its account has no status', true)
        : failed('the directory lookup failed', false);
    const answered = true;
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
    if (refused) return this.closeRefused(r, checked, refusalAudit);
    const changed = await inPool(this.knex, trx =>
      trx('license_requests')
        .where({ id, status: r.status })
        .where(q =>
          q.whereNull('processing_until').orWhere('processing_until', '<', now),
        )
        .update({ ...this.checkColumns(checked, now), updated_at: now }),
    );
    // Changed by someone else meanwhile: left for the next run.
    return kept(changed === 1 ? 'ready' : 'busy', answered);
  }

  /**
   * The rule before a license is given to a request accepted or approved earlier (operator decision of 2026-12-25):
   * the directory is asked now, whatever was answered before, and whoever it no longer confirms is held. Confirmed as
   * after an administrator's approval (`judge`): a code or a rule changed since does not undo the acceptance, the
   * catalog not listing someone proves nothing, and no answer keeps the place for the next run.
   */
  private async stillThere(r: Row, run: ServingRun): Promise<Recheck> {
    const id = Number(r.id);
    const asked = this.now();
    // An administrator's approval also stands for an account without a status (decision approvals.no-status).
    const automatic =
      r.decision !== 'APPROVED' && r.dir_provider !== APPROVAL_SOURCE;
    const judged = await this.judge(r.user_email, {}, true, true, automatic);
    if (judged === 'unanswered' || judged === 'unjudged') {
      this.options.logger.warn(
        `request ${id} could not be checked: ${
          judged === 'unjudged'
            ? 'its account has no status'
            : 'the directory lookup failed'
        }`,
      );
      // What a held request was given is taken back whatever the directory says today.
      if (r.held_at) await this.takeBack(id);
      return { result: 'unchecked', answered: judged === 'unjudged' };
    }
    if (judged === 'refused') return this.hold(r, run);
    // A hold written since this lookup was asked is newer than its answer, and stays.
    await this.knex('license_requests')
      .where({ id })
      .where('held_at', '<', asked)
      .update({ held_at: null, updated_at: this.now() });
    return { result: 'ready', answered: true };
  }

  /**
   * Keeps a request without a license: it waits, is passed over, and is asked about again. One approved and not yet
   * processed goes to the waiting list, where an administrator can remove it. Unless Google already licenses the user
   * (`closing.ts`): the license is then recorded without the access. The administrators are told the first time.
   */
  private async hold(r: Row, run: ServingRun): Promise<Recheck> {
    const id = Number(r.id);
    const email: string = r.user_email;
    let first = false;
    const done = await this.unlessLicensed(r, {
      api: 'JOB',
      run,
      // Nothing is sent to the person (proposed): they are not confirmed.
      tell: false,
      audit: {
        actor: DIRECTORY_CHECK_ACTOR,
        action: 'request.record',
        target: email,
        dryRun: false,
        details: { requestId: id, licensedAtGoogle: true },
      },
      close: async (trx, at) => {
        const row = await trx('license_requests')
          .where({ id })
          .first('held_at', 'status', 'decided_at', 'license_ended_at');
        first = !row.held_at;
        const approved = row.status === 'PENDING_ADMIN';
        await trx('license_requests')
          .where({ id })
          .update({
            held_at: row.held_at ?? at,
            // No seat stays reserved for it.
            reserved_at: null,
            ...(approved ? { status: 'QUEUED', queued_at: at } : {}),
            updated_at: at,
          });
        if (approved)
          await trx('queue_entries')
            .insert({
              request_id: id,
              user_email: email,
              priority: PRIORITY_NORMAL,
              enqueued_at: row.license_ended_at ?? row.decided_at ?? at,
            })
            .onConflict()
            .ignore();
        // Passed over like an account that cannot be checked, and retried with them.
        await trx('queue_entries')
          .where({ request_id: id, status: 'WAITING' })
          .update({ check_failed_at: at });
        if (first)
          await auditIn(trx).append({
            actor: DIRECTORY_CHECK_ACTOR,
            action: 'request.hold',
            target: email,
            dryRun: false,
            details: { requestId: id },
          });
      },
    });
    const recorded = done !== 'closed' && done.result === 'licensed';
    if (done !== 'closed' && !recorded) return done;
    if (recorded) first = await this.holdRecorded(id, email);
    const takenBack = await this.takeBack(id);
    if (first)
      await this.options.adminAlerts?.alert(
        'adminRequestHeld',
        {
          at: this.now(),
          requester: email,
          requestId: id,
          ...(recorded ? { recordedAccess: accessFate(r, takenBack) } : {}),
        },
        id,
      );
    return done === 'closed' ? { result: 'held', answered: true } : done;
  }

  /**
   * The license Google had given is recorded without the access: the request is marked held too, so that what was
   * given for it is taken back, and its confirmation e-mail is never sent.
   */
  private async holdRecorded(id: number, email: string): Promise<boolean> {
    const at = this.now();
    return this.knex.transaction(async trx => {
      const n = await trx('license_requests')
        .where({ id })
        .whereNull('held_at')
        .update({ held_at: at, email_at: at, updated_at: at });
      if (n === 1)
        await auditIn(trx).append({
          actor: DIRECTORY_CHECK_ACTOR,
          action: 'request.hold',
          target: email,
          dryRun: false,
          details: { requestId: id, licensedAtGoogle: true },
        });
      return n === 1;
    });
  }

  /**
   * Tries again the removals that did not go through, for the requests nobody looks at anymore: recorded, or closed
   * since they were held.
   */
  async takeBackPending(): Promise<void> {
    if (this.options.config.shadowMode) return;
    const ids = await this.knex('license_requests')
      .whereNotNull('held_at')
      .whereRaw('cardinality(access_added) > 0')
      // Nothing to try for those whose access could not be told.
      .whereRaw('not (? = any(access_added))', [UNTOLD_ACCESS])
      .orderBy('updated_at')
      .limit(TAKE_BACKS_A_RUN)
      .pluck('id');
    for (const id of ids) await this.takeBack(Number(id));
  }

  /**
   * Takes back the access that was given for a held request (`access_added`: what the person did not hold then), unless
   * a license or another request of theirs gives it. Kept on the request until it is done, and tried again at each
   * look at it.
   */
  private async takeBack(id: number): Promise<boolean> {
    const { credentials, logger } = this.options;
    const r: Row | undefined = await this.knex('license_requests')
      .where({ id })
      .whereNotNull('held_at')
      .first('user_email', 'access_added');
    if (!r?.access_added?.length || r.access_added.includes(UNTOLD_ACCESS))
      return false;
    const email: string = r.user_email;
    // A license recorded without the access gives none.
    const elsewhere =
      (await this.knex('license_assignments')
        .where({ user_email: email, access_withheld: false })
        .whereNull('ended_at')
        .first('id')) ??
      (await this.knex('license_requests')
        .where({ user_email: email })
        .whereNot({ id })
        .whereNull('held_at')
        .where('processing_until', '>', this.now())
        .first('id'));
    if (elsewhere) return false;
    const groups = credentials as typeof credentials &
      Partial<MembershipLister>;
    try {
      await guardedShadowWrite({
        shadowMode: this.options.config.shadowMode,
        logger,
        audit: this.options.audit,
        action: 'credentials.revoke',
        target: email,
        actor: DIRECTORY_CHECK_ACTOR,
        write: () =>
          groups.removeFrom && !r.access_added.includes(WHOLE_ACCESS)
            ? groups.removeFrom(email, r.access_added)
            : credentials.revokeAccess(email),
      });
    } catch (e) {
      logger.warn(
        `request ${id}: the access given for it is not taken back yet, ${
          (e as Error)?.name
        }`,
      );
      return false;
    }
    await this.knex('license_requests')
      .where({ id })
      .update({ access_added: null, credentials_at: null });
    return true;
  }

  /**
   * A waiting or delayed request the directory now refuses is closed, unless Google already licenses its user: the
   * license is then recorded without the access (the shared rule of `closing.ts`, issue #145).
   */
  private async closeRefused(
    r: Row,
    checked: Assessment,
    refusalAudit?: Parameters<AuditLog['append']>[0],
  ): Promise<Recheck> {
    const id = Number(r.id);
    const email: string = r.user_email;
    const now = this.now();
    const done = await this.unlessLicensed(r, {
      api: refusalAudit ? 'ADMIN' : 'JOB',
      audit: {
        ...(refusalAudit ?? {
          actor: DIRECTORY_CHECK_ACTOR,
          action: 'request.record',
          target: email,
          dryRun: false,
        }),
        details: {
          ...((refusalAudit?.details as Record<string, unknown>) ?? {
            requestId: id,
          }),
          ...(refusalAudit ? { outcome: 'recorded' } : {}),
          licensedAtGoogle: true,
        },
      },
      close: async (trx, at) => {
        await trx('license_requests')
          .where({ id })
          .update({
            ...this.checkColumns(checked, at),
            status: 'DIRECTORY_KO',
            reserved_at: null,
            credentials_at: null,
            processing_until: null,
            updated_at: at,
          });
        await trx('queue_entries')
          .where({ request_id: id, status: 'WAITING' })
          .update({ status: 'CANCELLED', left_at: at });
        await trx('buffer_entries')
          .where({ request_id: id, status: 'PENDING' })
          .update({ status: 'ABANDONED', resolved_at: at });
        if (refusalAudit) await auditIn(trx).append(refusalAudit);
      },
    });
    if (done !== 'closed') return done;
    await this.options.notifier.notify(
      'requestRejected',
      { email, at: now, reason: checked.decision.message },
      id,
    );
    return { result: 'refused', answered: true };
  }

  /**
   * `closing.ts` for a request the directory does not confirm: `close` runs under its claim and the pool lock unless
   * Google already licenses the user; anything else is what became of the request.
   */
  private async unlessLicensed(
    r: Row,
    {
      run,
      tell = true,
      ...opts
    }: Pick<Closing, 'api' | 'audit' | 'close'> & {
      run?: ServingRun;
      /** Whether the person is told of a license recorded here. */
      tell?: boolean;
    },
  ): Promise<Recheck | 'closed'> {
    const id = Number(r.id);
    const email: string = r.user_email;
    const kept = (
      result: Recheck['result'],
      more: Partial<Recheck> = {},
    ): Recheck => ({ result, answered: true, ...more });
    let done: ClosingResult;
    try {
      done = await closeUnlessLicensed(
        {
          knex: this.knex,
          shadowMode: false,
          fulfilment: run ? this.readingOnce(run) : this.options.fulfilment,
          // Just answered: not asked twice.
          requests: { accessAnswer: async () => 'refused' },
          credentials: this.options.credentials,
          logger: this.options.logger,
          now: this.options.now,
        },
        {
          ...opts,
          requestId: id,
          status: r.status as Closing['status'],
          email,
          shadowRefusal: 'shadow mode records nothing',
          busy: async () => {
            throw new RequestClaimError(id);
          },
        },
      );
    } catch (e) {
      if (e instanceof RequestClaimError) return kept('busy');
      if (!isGcpCoreError(e)) throw e;
      if (e.code === 'UPSTREAM_UNAVAILABLE') return kept('unasked');
      if (e.code === 'CONFLICT' || e.code === 'LOCKED') return kept('busy');
      throw e;
    }
    if (done.kind === 'unrecorded')
      return kept('unrecorded', { why: done.why });
    if (done.kind === 'recorded') {
      if (tell) await this.afterFulfilment(email, done.result, {});
      return kept('licensed', { recorded: { withheld: done.withheld } });
    }
    return 'closed';
  }

  /** The fulfilment as a run sees it: Google's licensed users are read once for every request it holds. */
  private readingOnce(run: ServingRun) {
    const { fulfilment } = this.options;
    return {
      submit: fulfilment.submit.bind(fulfilment),
      licensedNow: async (email: string, api: 'ADMIN' | 'UX' | 'JOB') => {
        const current = await this.knex('subscriptions')
          .where({ is_current: true })
          .first('id');
        if (!current) return { order: undefined, licensed: false };
        let users = run.licensed.get(current.id);
        if (!users) {
          users = await fulfilment.licensedOn(current.id, api);
          run.licensed.set(current.id, users);
        }
        return { order: current.id as string, licensed: users.has(email) };
      },
    };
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
    const before = await this.owned(email, id);
    // No lookup for what cannot be escalated anyway, and none under the row lock.
    if (before.status === 'DIRECTORY_KO' && !this.escalationBlock(before))
      await this.lookUpBeforeEscalating(email, before);
    const now = this.now();
    const n = await this.inUserPool(async trx => {
      // Read and written under the row lock: a check made meanwhile is the one that counts.
      const r = await trx('license_requests').where({ id }).forUpdate().first();
      if (r.status === 'DIRECTORY_KO') this.refuseEscalation(r);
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
      { email, at: now, ...(await renewalVars(this.knex, before)) },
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
    const n = await this.inUserPool(trx =>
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

  /** The account of a person, on the directory asked now. */
  private async presence(
    email: string,
  ): Promise<Pick<Assessment, 'outcome' | 'account' | 'unknownStatus'>> {
    try {
      const account = await lookupWithTimeout(
        this.options.directory,
        email,
        this.options.config.directory.timeoutMs,
      );
      return { outcome: 'OK', account };
    } catch (e) {
      if (!(e instanceof DirectoryUnavailableError)) throw e;
      this.options.logger.warn(
        `enterprise directory unavailable: ${e.diagnosis}`,
      );
      return { outcome: 'TECHNICAL_KO', account: null };
    }
  }

  /**
   * The one judgment of a person who is to be given, or given back, the access, on the directory asked now. It writes
   * nothing.
   * - `confirmed`: a check accepts them, or, once an administrator approved them, an account it still knows and does
   *   not name inactive;
   * - `unanswered`: no answer from the directory, or an adopter's rule threw;
   * - `unjudged`: no eligibility code is allowed yet, for an account it has and does not name inactive;
   * - `unproven`: gcp-core's catalog does not list them, which proves nothing (decision directory.sources);
   * - `refused`: every other case.
   */
  private async judge(
    email: string,
    answers: Record<string, string>,
    trainingCompleted: boolean,
    approved: boolean,
    /** An account the directory gives no status for is not judged: it is asked again. */
    needsStatus = false,
  ): Promise<Judgment> {
    // For an approved person only the account counts: neither the codes nor the adopter's rules are asked.
    const checked = approved
      ? await this.presence(email)
      : await this.assess(email, answers, trainingCompleted);
    const stays =
      !!checked.account &&
      !departure(
        checked.account,
        this.directorySource,
        this.policy.eligibility.allowedAccountStatuses,
      );
    const noStatus =
      needsStatus &&
      !!checked.account &&
      directoryActivity(
        checked.account.status,
        this.policy.eligibility.allowedAccountStatuses,
      ) === 'unknown';
    if (noStatus) return 'unjudged';
    if (approved ? stays : checked.outcome === 'OK') return 'confirmed';
    if (checked.outcome === 'TECHNICAL_KO' && !checked.unknownStatus)
      return 'unanswered';
    if (!checked.account && this.directorySource === CATALOG_SOURCE)
      return 'unproven';
    return stays && !(await this.allowedCodes().first())
      ? 'unjudged'
      : 'refused';
  }

  /**
   * Whether the person of a request is confirmed as one to give the access to (`judge`). A new access asks for a
   * confirmation: what proves nothing is `refused`, and what was not judged may be asked again (`unanswered`).
   */
  async accessAnswer(
    requestId: number,
  ): Promise<'confirmed' | WithheldBecause> {
    const r: Row = await this.knex('license_requests')
      .where({ id: requestId })
      .first();
    try {
      const judged = await this.judge(
        r.user_email,
        r.form_answers_json ?? {},
        r.origin === 'MIGRATION' || r.training_ack,
        // An order switch carries an approval as the source of the check.
        r.decision === 'APPROVED' || r.dir_provider === APPROVAL_SOURCE,
      );
      if (judged === 'unjudged') return 'unanswered';
      return judged === 'unproven' ? 'refused' : judged;
    } catch (e) {
      this.options.logger.warn(
        `request ${requestId}: the access is not confirmed, the check threw ${
          (e as Error)?.name
        }`,
      );
      return 'unanswered';
    }
  }

  /**
   * The same judgment of the holder of a license, for the access the reconciliation gives back. An administrator
   * approved them when the request of the license, or a renewal of it, was approved.
   */
  async holderAnswer(assignmentId: number): Promise<Judgment> {
    const a: Row = await this.knex('license_assignments')
      .where({ id: assignmentId })
      .first();
    const approval = await this.knex('license_requests')
      .where(q =>
        q
          .where(own =>
            own
              .where({ id: a.request_id ?? 0 })
              .where(how =>
                how
                  .where({ decision: 'APPROVED' })
                  .orWhere({ dir_provider: APPROVAL_SOURCE }),
              ),
          )
          .orWhere({ renewal_of: a.id, decision: 'APPROVED' }),
      )
      .first('id');
    try {
      // The training was attested for the license: not asked again (as at a directory re-check).
      return await this.judge(
        a.user_email,
        await this.answersOfLicense(a),
        true,
        !!approval,
      );
    } catch (e) {
      this.options.logger.warn(
        `license ${assignmentId}: the holder is not judged, the check threw ${
          (e as Error)?.name
        }`,
      );
      return 'unanswered';
    }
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
    // One worker at a time: a second one would send the e-mail again while this one is still sending it.
    const now = this.now();
    const claimedUntil = new Date(now.getTime() + CLAIM_TTL_MS);
    const claimed = await this.knex('license_requests')
      .where({ id: requestId })
      .whereNull('email_at')
      .where(q =>
        q
          .whereNull('email_claimed_until')
          .orWhere('email_claimed_until', '<', now),
      )
      .update({ email_claimed_until: claimedUntil });
    if (!claimed) return false;
    try {
      return await this.confirm(requestId);
    } finally {
      await this.knex('license_requests')
        .where({ id: requestId, email_claimed_until: claimedUntil })
        .update({ email_claimed_until: null });
    }
  }

  private async confirm(requestId: number): Promise<boolean> {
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

  /**
   * spec §4.3 *Active*: renew within `policy.renewalWindowDays` before the planned end; the new period starts there.
   * The checks of a request apply (docs/DECISIONS.md › renewal.checks): an eligible holder is extended at once; a
   * refusal is kept as a renewal request, which can be escalated; a directory that cannot answer changes nothing.
   */
  async renew(email: string, body: RenewBody): Promise<RequestResult> {
    const a = await this.knex('license_assignments')
      .where({ user_email: email })
      .whereNull('ended_at')
      .first();
    if (!a)
      throw notRenewed('no-license', 'You do not hold an active license.');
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
    // The purge removes an expired license at its next run: it is not extended meanwhile.
    if (expiresAt <= now) throw notRenewed('license-expired', RENEWAL_EXPIRED);
    const opensAt =
      expiresAt.getTime() - this.policy.renewalWindowDays * DAY_MS;
    if (now.getTime() < opensAt)
      throw notRenewed(
        'renewal-not-open',
        `Renewal opens on ${dayOf(new Date(opensAt))}.`,
      );
    // Asked before the lookup, and again under lock: whoever an administrator has is not checked again.
    if (await this.renewalWaiting(this.knex, a.id))
      throw notRenewed('renewal-waiting', RENEWAL_WAITING);

    const answers = await this.answersOfLicense(a);
    // The training was attested for the license: not asked again (as at a directory re-check).
    const checked = await this.assess(email, answers, true);
    const requestId = Number(a.request_id ?? 0);
    if (checked.outcome === 'TECHNICAL_KO')
      return {
        requestId,
        outcome: 'DIRECTORY_UNAVAILABLE',
        message: RENEWAL_UNAVAILABLE_MESSAGE,
      };
    if (checked.outcome === 'FUNCTIONAL_KO')
      return this.refuseRenewal(a, code, answers, checked);
    const next = new Date(expiresAt.getTime() + duration.days * DAY_MS);
    // The extension and its audit row commit together (defect class 2).
    await this.inUserPool(async trx => {
      // Requests before the license, as a decision locks them. An earlier refused attempt is over.
      await trx('license_requests')
        .where({ user_email: email, renewal_of: a.id })
        .whereIn('status', ['DRAFT', 'DIRECTORY_KO'])
        .update({
          status: 'ABANDONED',
          completed_at: now,
          failure_reason: 'Closed: the license was renewed',
          updated_at: now,
        });
      if (await this.renewalWaiting(trx, a.id))
        throw notRenewed('renewal-waiting', RENEWAL_WAITING);
      // Expired while it was checked, or while the pool was busy.
      if (expiresAt <= this.now())
        throw notRenewed('license-expired', RENEWAL_EXPIRED);
      const n = await trx('license_assignments')
        .where({ id: a.id, expires_at: a.expires_at })
        .whereNull('ended_at')
        // Accepted by the directory checks: the access is theirs again (`access_withheld`).
        .update({
          expires_at: next,
          duration_code: code,
          access_withheld: false,
          ...confirmedByCheck(trx),
        });
      if (n !== 1) throw notRenewed('license-changed', LICENSE_CHANGED);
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
      requestId,
      outcome: 'RENEWED',
      message: `Your license now ends on ${dayOf(next)}.`,
    };
  }

  /** What a person does waits for the pool lock like a decision does: still busy, it says so (`LOCKED`). */
  private inUserPool<T>(fn: (trx: Knex.Transaction) => Promise<T>) {
    return inPool(this.knex, fn).catch(e => {
      if (!(e instanceof PoolLockTimeoutError)) throw e;
      throw new GcpCoreError('LOCKED', POOL_BUSY);
    });
  }

  private renewalWaiting(db: Knex, licenseId: number) {
    return db('license_requests')
      .where({ renewal_of: licenseId, status: 'PENDING_ADMIN' })
      .first('id');
  }

  /**
   * The answers the adopter's rules get at a renewal: those of the request of the license; a license moved by an order
   * switch or brought by an import has none there, so the last answers of its holder.
   */
  private async answersOfLicense(a: Row): Promise<Record<string, string>> {
    const rows: Row[] = await this.knex('license_requests')
      .where({ user_email: a.user_email })
      .where(q =>
        q.where({ id: a.request_id ?? 0 }).orWhere({ status: 'ASSIGNED' }),
      )
      .orderByRaw('(id = ?) desc, id desc', [a.request_id ?? 0])
      .select('form_answers_json');
    return (
      rows.find(r => Object.keys(r.form_answers_json ?? {}).length > 0)
        ?.form_answers_json ?? {}
    );
  }

  /** Keeps the refusal as the open renewal request of its holder; the license is not touched. */
  private async refuseRenewal(
    a: Row,
    code: string,
    answers: Record<string, string>,
    checked: Assessment,
  ): Promise<RequestResult> {
    const email: string = a.user_email;
    const now = this.now();
    const fields = {
      status: 'DIRECTORY_KO',
      training_ack: this.trainingRequired(),
      duration_code: code,
      form_answers_json: JSON.stringify(answers),
      admin_reservation: false,
      renewal_of: a.id,
      renewal_expires_at: a.expires_at,
      updated_at: now,
      ...this.checkColumns(checked, now),
    };
    let id: number;
    try {
      id = await this.inUserPool(async trx => {
        const open: Row | undefined = await trx('license_requests')
          .where({ user_email: email })
          .whereIn('status', [...OPEN_REQUEST_STATUSES])
          .forUpdate()
          .first();
        if (open && open.status !== 'DRAFT' && open.status !== 'DIRECTORY_KO')
          throw open.renewal_of
            ? notRenewed('renewal-waiting', RENEWAL_WAITING)
            : notRenewed('other-request-open', OTHER_REQUEST_OPEN);
        // Extended or ended since the lookup: this refusal is about nothing anymore.
        const unchanged = await trx('license_assignments')
          .where({ id: a.id, expires_at: a.expires_at })
          .whereNull('ended_at')
          .forUpdate()
          .first('id');
        if (!unchanged) throw notRenewed('license-changed', LICENSE_CHANGED);
        if (open) {
          await trx('license_requests').where({ id: open.id }).update(fields);
          return Number(open.id);
        }
        const [row] = await trx('license_requests')
          .insert({ user_email: email, origin: 'FORM', ...fields })
          .returning('id');
        return Number(row.id);
      });
    } catch (e) {
      // Another attempt wrote its refusal at the same moment.
      if ((e as { code?: string }).code === '23505')
        throw notRenewed('other-request-open', OTHER_REQUEST_OPEN);
      throw e;
    }
    return {
      requestId: id,
      outcome: 'DIRECTORY_KO',
      message: [
        checked.decision.message ?? 'Your renewal cannot be accepted.',
        `Your license is unchanged: it ends on ${dayOf(
          new Date(a.expires_at),
        )}.`,
        ...(this.departed(
          checked.decision.reasonCode,
          checked.account?.status,
          this.directorySource,
        )
          ? [CORRECT_RECORD]
          : []),
      ].join(' '),
    };
  }

  /**
   * oracle: internal/service/request.go:345-363. Google is asked first (issue #143): a license it already gave is
   * recorded and said, and while it cannot answer nothing changes (`closing.ts`).
   */
  async leaveQueue(email: string): Promise<RequestResult> {
    const waiting = () =>
      this.knex('license_requests')
        .where({ user_email: email, status: 'QUEUED' })
        .first('id');
    const notWaiting = () => conflict('You are not in the waiting list.');
    const req = await waiting();
    if (!req) throw notWaiting();
    const requestId = Number(req.id);
    const done = await closeUnlessLicensed(
      {
        knex: this.knex,
        shadowMode: this.options.config.shadowMode,
        fulfilment: this.options.fulfilment,
        requests: this,
        credentials: this.options.credentials,
        logger: this.options.logger,
        now: this.options.now,
      },
      {
        requestId,
        status: 'QUEUED',
        email,
        api: 'UX',
        audit: {
          actor: email,
          action: 'queue.leave',
          target: email,
          dryRun: false,
          details: { requestId, licensedAtGoogle: true },
        },
        shadowRefusal:
          'Google already licenses you, and shadow mode records nothing: your request is kept. Contact an administrator.',
        busy: async () => {
          if (!(await waiting())) throw notWaiting();
          throw conflict(
            'your request is being processed right now: nothing was changed, try again in a moment',
          );
        },
        close: async (trx, now) => {
          await trx('queue_entries')
            .where({ request_id: requestId, status: 'WAITING' })
            .update({ status: 'LEFT', left_at: now });
          await trx('license_requests').where({ id: requestId }).update({
            status: 'ABANDONED',
            completed_at: now,
            failure_reason: 'Left the waiting list',
            processing_until: null,
            updated_at: now,
          });
        },
      },
    );
    if (done.kind === 'closed')
      return {
        requestId,
        outcome: 'LEFT_QUEUE',
        message: 'You left the waiting list.',
      };
    if (done.kind === 'unrecorded')
      return {
        requestId,
        outcome: 'QUEUED',
        message:
          'Google has already given you this license and it could not be recorded: your request is kept. Contact an administrator.',
      };
    await this.afterFulfilment(email, done.result, {});
    return {
      requestId,
      outcome: 'ASSIGNED',
      message: `Google had already given you this license: it is now recorded, and you hold it.${
        done.result.accessPending
          ? ' Your access to the projects could not be given yet: it follows.'
          : ''
      }${done.withheld ? toldWithheld(done.withheld) : ''}`,
    };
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
