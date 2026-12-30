/**
 * The escalated requests an administrator decides on (spec §5.1). What is shown comes from what the request stored, so
 * that a user who has left the directory is shown like anyone else; one request read by itself also asks the directory
 * whether the account became external.
 */
import type {
  ApprovalDecision,
  ApprovalDetail,
  ApprovalRequest,
  ApprovalResult,
  ApprovalsPage,
  ApproveBody,
  ApprovalsQuery,
  DirectoryAccount,
  GcaConfig,
  RejectBody,
  ExpiryState,
  ApprovalsExportQuery,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  escalationExpiresAt,
  recogniseExternal,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type {
  GcaApprovalHook,
  GcaDirectoryProvider,
  GcaLifecycleEvent,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import {
  CsvColumn,
  GcpCoreError,
  toCsv,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { Knex } from 'knex';
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  departure,
  directoryActivity,
  DirectoryUnavailableError,
  lookupWithTimeout,
} from './directory';
import { confirmedByCheck } from './checkSource';
import { externalAccountPolicy } from './externalAccounts';
import type { FulfilmentService } from './fulfilment';
import { inPool, PoolLockTimeoutError } from './pool';
import { logged } from './logged';
import { renewalVars, renewedLicense, requeueEndedRenewals } from './renewal';
import type { NoticeOutbox } from './noticeOutbox';
import type { RequestService } from './requests';
import { outOfTime, ServingRun, servingRun } from './servingRun';
import { auditExport, auditIn } from './writes';

const TABLE = 'license_requests';
/** Earlier requests given with the detail. */
const HISTORY_MAX = 20;
/** Approved requests resumed per run at most; the next run takes the others. */
const RESUME_BATCH = 500;
/** Lookups in a row without an answer after which a run stops resuming. */
const QUEUE_SILENCE_LIMIT = 5;
const SHADOW_MESSAGE =
  'the license manager runs in shadow mode: nothing can be approved until it assigns licenses. The request keeps waiting, and can be rejected';
const OUTCOMES: Record<ApprovalResult['outcome'], string> = {
  ASSIGNED: 'Approved: the license is active.',
  QUEUED:
    'Approved: no seat can be given now, the request is in the waiting list.',
  BUFFERED:
    'Approved: Google did not answer in time, the license is assigned at a later retry.',
  FAILED:
    'Approved, but the license could not be assigned: the request is closed.',
  PROCESSING: 'Approved, being processed.',
};
const REFUSED_MESSAGE =
  'Approved, but Google refused the access of the license manager: the request is kept and served once that is repaired. Check the permissions of its identity.';

/** What the filters and the order of the list are made of, without the paging. */
type ApprovalsFilters = Omit<ApprovalsQuery, 'limit' | 'offset'>;

const APPROVAL_COLUMNS: CsvColumn<ApprovalRequest>[] = [
  { header: 'User', key: r => r.userEmail },
  { header: 'Escalated on', key: r => r.escalatedAt ?? '' },
  { header: 'Expires on', key: r => r.expiresAt ?? '' },
  { header: 'Duration asked', key: r => r.duration },
  { header: 'Reason', key: r => r.escalation.reason ?? '' },
  { header: 'Organisation unit', key: r => r.escalation.orgUnit ?? '' },
  { header: 'Project', key: r => r.escalation.project ?? '' },
  { header: 'Comment', key: r => r.escalation.comment ?? '' },
  {
    header: 'Answers',
    key: r =>
      r.answers
        .filter(a => a.value !== null)
        .map(a => `${a.label}: ${a.value}`)
        .join('; '),
  },
  { header: 'Directory check', key: r => r.directory.outcome ?? '' },
  { header: 'What the requester was told', key: r => r.directory.reason ?? '' },
  { header: 'Checked on', key: r => r.directory.checkedAt ?? '' },
  { header: 'Account status', key: r => r.directory.status ?? '' },
  { header: 'Account type', key: r => r.directory.accountType ?? '' },
  { header: 'Business unit', key: r => r.directory.businessUnit ?? '' },
  { header: 'Division', key: r => r.directory.division ?? '' },
  { header: 'Site', key: r => r.directory.site ?? '' },
  { header: 'Eligibility code', key: r => r.directory.eligibilityCode ?? '' },
  { header: 'Source', key: r => r.source },
  { header: 'Renewal', key: r => (r.renewal ? 'yes' : 'no') },
  { header: 'License ends on', key: r => r.renewal?.licenseEndsAt ?? '' },
  { header: 'Earlier requests', key: r => r.previousRequests },
  { header: 'Rejected before', key: r => r.previousRejections },
];

/** What the processing of an approval gave; `refusedBy` and `busy` stop the run that resumes several. */
interface Processed {
  answer: Pick<
    ApprovalResult,
    'outcome' | 'message' | 'queuePosition' | 'refusedByGoogle'
  >;
  refusedBy?: string;
  busy?: boolean;
}
const DAY = 24 * 60 * 60 * 1000;

type Row = Record<string, any>;

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

/** The license a waiting renewal asks to extend: its end now, and whether that moved since it was asked. */
function renewalOf(r: Record<string, any>): ApprovalRequest['renewal'] {
  const end: Date | null = r.renewed_until;
  const moved =
    r.status === 'PENDING_ADMIN' &&
    !!end &&
    !!r.renewal_expires_at &&
    new Date(end).getTime() !== new Date(r.renewal_expires_at).getTime();
  return {
    licenseEndsAt: iso(end),
    ...(moved ? { renewedSince: true } : {}),
  };
}
const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
const like = (s: string) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;

const conflict = (message: string, details?: Record<string, unknown>) =>
  new GcpCoreError('CONFLICT', message, details);
const notFound = () =>
  new GcpCoreError('NOT_FOUND', 'no such escalated request');

const decisionOf = (r: Row): ApprovalDecision | null =>
  r.decision
    ? {
        decision: r.decision,
        at: iso(r.decided_at)!,
        by: r.decision_by,
        reason: r.decision_reason,
      }
    : null;

export class ApprovalsService {
  constructor(
    private readonly options: {
      knex: Knex;
      config: GcaConfig;
      notices: Pick<NoticeOutbox, 'toRequester' | 'escalated' | 'kick'>;
      fulfilment: Pick<FulfilmentService, 'submit'>;
      requests: Pick<RequestService, 'afterFulfilment' | 'recheckRequest'>;
      directory: GcaDirectoryProvider;
      /** What `dir_provider` records for this directory. */
      directorySource: string;
      hooks: GcaApprovalHook[];
      logger: LoggerService;
      now?: () => Date;
    },
  ) {}

  /** The requests waiting for a decision. */
  async list(actor: string, query: ApprovalsQuery): Promise<ApprovalsPage> {
    const waiting = () =>
      this.filtered(
        this.options
          .knex(TABLE)
          .where({ status: 'PENDING_ADMIN' })
          .whereNull('decision'),
        query,
      );
    const [{ count }] = await waiting().count({ count: '*' });
    const rows = await this.sorted(this.withCounts(waiting()), query)
      .limit(query.limit)
      .offset(query.offset);
    return {
      items: await this.toRequests(actor, rows),
      total: Number(count),
      limit: query.limit,
      offset: query.offset,
    };
  }

  /** Every waiting request that matches, in the order of the list, as a CSV file; audited before anything is given. */
  async csv(actor: string, query: ApprovalsExportQuery): Promise<string> {
    const { knex } = this.options;
    const { delimiter, ...asked } = query;
    const rows = await this.sorted(
      this.withCounts(
        this.filtered(
          knex(TABLE).where({ status: 'PENDING_ADMIN' }).whereNull('decision'),
          asked,
        ),
      ),
      asked,
    );
    const requests = await this.toRequests(actor, rows);
    const file = toCsv(requests, APPROVAL_COLUMNS, { delimiter });
    // What was searched for is part of an address: only that there was a search is kept.
    const { sort, order, search, ...filters } = asked;
    await auditExport(knex, actor, 'request.export', 'escalated requests', {
      rows: requests.length,
      delimiter,
      filters: { ...filters, ...(search ? { search: true } : {}) },
    });
    return file;
  }

  /** One escalated request, waiting or decided, with the earlier requests of its user. */
  async detail(actor: string, id: number): Promise<ApprovalDetail> {
    const { knex } = this.options;
    const row: Row | undefined = await this.withCounts(
      knex(TABLE)
        .where({ id })
        .where(q =>
          q
            .where({ status: 'PENDING_ADMIN' })
            .orWhereNotNull('escalated_at')
            .orWhereNotNull('decision'),
        ),
    ).first();
    if (!row) throw notFound();
    const history: Row[] = await knex(TABLE)
      .where({ user_email: row.user_email })
      .where('id', '<', id)
      .orderBy('id', 'desc')
      .limit(HISTORY_MAX);
    const [request] = await this.toRequests(actor, [row]);
    return {
      ...request,
      externalSinceRequest:
        row.status === 'PENDING_ADMIN' && !row.decision
          ? await this.externalSince(row)
          : null,
      history: history.map(h => ({
        id: Number(h.id),
        status: h.status,
        createdAt: iso(h.created_at)!,
        duration: h.duration_code,
        decision: decisionOf(h),
        failureReason: h.failure_reason,
      })),
    };
  }

  /**
   * Rejects a waiting request (oracle: internal/service/admin.go:61-108). One conditional update decides: a second
   * administrator, an approval, an expiry or a closed request finds nothing to change. The e-mail is written with the
   * decision and sent after the commit, with the hooks: neither undoes it. Works in shadow mode, where nothing is
   * sent.
   */
  async reject(
    actor: string,
    id: number,
    body: RejectBody,
  ): Promise<ApprovalDetail> {
    const at = this.options.now?.() ?? new Date();
    const userEmail = await this.options.knex.transaction(async trx => {
      const [row] = await trx(TABLE)
        .where({ id, status: 'PENDING_ADMIN' })
        .whereNull('decision')
        .update({
          status: 'REJECTED',
          decision: 'REJECTED',
          decided_at: at,
          decision_by: actor,
          decision_reason: body.reason,
          completed_at: at,
          updated_at: at,
        })
        .returning(['user_email', 'renewal_of']);
      if (!row) return undefined;
      await auditIn(trx).append({
        actor,
        action: 'request.reject',
        target: row.user_email,
        reason: body.reason,
        dryRun: false,
        details: { requestId: id, ownRequest: row.user_email === actor },
      });
      await this.options.notices.toRequester(
        trx,
        'requestRejected',
        id,
        row.user_email,
        {
          at,
          actor,
          reason: body.reason,
          ...(await renewalVars(trx, row)),
        },
      );
      return row.user_email as string;
    });
    if (userEmail === undefined) throw await this.undecidable(id);
    void this.options.notices.kick();
    await this.hook('onRejected', {
      requestId: id,
      userEmail,
      actor,
      reason: body.reason,
      at,
    });
    return this.detail(actor, id);
  }

  /**
   * Approves a waiting request and runs it through the fulfilment (oracle: internal/service/admin.go:29-59). The
   * decision is one conditional update with its audit entry; what follows never undoes it: a request left unprocessed
   * is taken up by `resume`. The approval replaces the eligibility check, not the existence of the account.
   */
  async approve(
    actor: string,
    id: number,
    body: ApproveBody,
  ): Promise<ApprovalResult> {
    const { knex, config } = this.options;
    const waiting: Row | undefined = await knex(TABLE)
      .where({ id, status: 'PENDING_ADMIN' })
      .whereNull('decision')
      .first();
    if (!waiting) throw await this.undecidable(id);
    if (config.shadowMode) throw conflict(SHADOW_MESSAGE);
    const duration: string = body.duration ?? waiting.duration_code;
    if (!config.policy.durations.some(d => d.code === duration))
      throw new GcpCoreError(
        'INVALID_REQUEST',
        'this duration is not offered: choose one of the configured durations',
        { field: 'duration' },
      );
    const held = await knex('license_assignments')
      .where({ user_email: waiting.user_email })
      .whereNull('ended_at')
      .first('id');
    // The license a renewal asks to extend is the one that person is expected to hold.
    const renewed = await renewedLicense(knex, waiting);
    if (held && !renewed)
      throw conflict(
        'this person already holds a license: reject the request instead',
      );
    // Its license ended: never served as a new request from here (decision renewal.ended-license).
    if (waiting.renewal_of && !renewed) {
      await requeueEndedRenewals({
        knex,
        notices: this.options.notices,
        decisionDays: config.shadowMode
          ? 0
          : config.policy.escalationTimeoutDays,
        now: this.options.now,
      }).catch(e => {
        if (!(e instanceof PoolLockTimeoutError)) throw e;
        throw new GcpCoreError(
          'LOCKED',
          'Many requests are being processed: nothing was decided, approve again in a minute.',
        );
      });
      const now = await knex(TABLE).where({ id }).first('status');
      throw conflict(
        now?.status === 'ABANDONED'
          ? 'the license of this renewal was removed: the request is closed'
          : 'the license of this renewal has ended: decide the request that replaced it',
        { reason: 'license-ended' },
      );
    }
    const { directory, external } = await this.accountStillThere(waiting);
    const becameExternal = external && !this.externalAtRequest(waiting);
    // Every administrator confirms it for themselves (decision approvals.external-since-request).
    if (becameExternal && body.acknowledgeExternal !== true)
      throw new GcpCoreError(
        'CONFLICT',
        'this account became external since its request: approve it with acknowledgeExternal to confirm',
        { reason: 'external-since-request' },
      );

    const at = this.options.now?.() ?? new Date();
    const audited = {
      requestId: id,
      duration,
      requestedDuration: waiting.duration_code,
      directory,
      ...(becameExternal ? { externalAcknowledged: true } : {}),
    };
    if (renewed) return this.extend(actor, id, Number(renewed.id), audited, at);
    const userEmail = await knex.transaction(async trx => {
      const [row] = await trx(TABLE)
        .where({ id, status: 'PENDING_ADMIN' })
        .whereNull('decision')
        .update({
          decision: 'APPROVED',
          decided_at: at,
          decision_by: actor,
          duration_code: duration,
          updated_at: at,
        })
        .returning('user_email');
      if (!row) return undefined;
      await auditIn(trx).append({
        actor,
        action: 'request.approve',
        target: row.user_email,
        dryRun: false,
        details: { ...audited, ownRequest: row.user_email === actor },
      });
      return row.user_email as string;
    });
    if (userEmail === undefined) throw await this.undecidable(id);
    await this.hook('onApproved', { requestId: id, userEmail, actor, at });
    const { answer } = await this.process(id, userEmail, actor, actor);
    return { ...(await this.detail(actor, id)), ...answer };
  }

  /**
   * The approval of a renewal: the decision and the new end of the current license commit together, so it is extended
   * once. No seat is taken, nothing is written at Google, the access stays as it is. Only the license the renewal was
   * asked for is extended: still running, with the planned end it had then. Under the pool lock, taken before any
   * row, as an order switch does.
   */
  private async extend(
    actor: string,
    id: number,
    licenseId: number,
    audited: Record<string, unknown> & { duration: string },
    at: Date,
  ): Promise<ApprovalResult> {
    const { knex, config, notices } = this.options;
    const { days } = config.policy.durations.find(
      d => d.code === audited.duration,
    )!;
    const done = await inPool(knex, async trx => {
      const [row] = await trx(TABLE)
        .where({ id, status: 'PENDING_ADMIN' })
        .whereNull('decision')
        .update({
          status: 'ASSIGNED',
          decision: 'APPROVED',
          decided_at: at,
          decision_by: actor,
          duration_code: audited.duration,
          assignment_id: licenseId,
          license_at: at,
          // The approval e-mail is the confirmation: the step 9 e-mail is not sent again.
          email_at: at,
          completed_at: at,
          updated_at: at,
        })
        .returning(['user_email', 'renewal_expires_at']);
      if (!row) return undefined;
      const license = await trx('license_assignments')
        .where({ id: licenseId })
        .whereNull('ended_at')
        .forUpdate()
        .first('expires_at');
      // Ended since it was read: nothing is decided, a new request replaces this one.
      if (!license)
        throw conflict('the license of this renewal just ended: try again', {
          reason: 'license-ended',
        });
      const from = new Date(license.expires_at);
      // The purge removes it at its next run: an extension now would be announced, then lost.
      if (from <= (this.options.now?.() ?? new Date()))
        throw conflict(
          'the license of this renewal has expired: once it is removed, a new request replaces this one',
          { reason: 'license-expired' },
        );
      // Renewed by someone else meanwhile (a replica of the previous version checks nothing).
      if (from.getTime() !== new Date(row.renewal_expires_at).getTime())
        throw conflict(
          'this license was renewed since this renewal was asked for: reject the request, approving it would extend the license twice',
          { reason: 'license-renewed' },
        );
      const to = new Date(from.getTime() + days * DAY);
      await trx('license_assignments')
        .where({ id: licenseId })
        .update({
          expires_at: to,
          duration_code: audited.duration,
          access_withheld: false,
          // The administrator's decision is a confirmation of the holder.
          ...confirmedByCheck(trx),
        });
      await trx(TABLE).where({ id }).update({ renewal_expires_at: to });
      await auditIn(trx).append({
        actor,
        action: 'request.approve',
        target: row.user_email,
        dryRun: false,
        details: {
          ...audited,
          ownRequest: row.user_email === actor,
          renewal: {
            assignmentId: licenseId,
            from: from.toISOString(),
            to: to.toISOString(),
          },
        },
      });
      await notices.toRequester(trx, 'requestApproved', id, row.user_email, {
        at,
        actor,
        renewal: true,
        expiresAt: to,
      });
      return { userEmail: row.user_email as string, to };
    }).catch(e => {
      if (!(e instanceof PoolLockTimeoutError)) throw e;
      throw new GcpCoreError(
        'LOCKED',
        'Many requests are being processed: nothing was decided, approve again in a minute.',
      );
    });
    if (!done) throw await this.undecidable(id);
    void notices.kick();
    await this.hook('onApproved', {
      requestId: id,
      userEmail: done.userEmail,
      actor,
      at,
    });
    return {
      ...(await this.detail(actor, id)),
      outcome: 'ASSIGNED',
      message: `Approved: the license now ends on ${done.to
        .toISOString()
        .slice(0, 10)}.`,
    };
  }

  /**
   * The approved requests nothing processed: a stop or a busy pool right after the decision. As the jobs do, it stops
   * at the first refusal of the plugin's own access (each attempt grants the group), and at a busy pool (each would
   * wait for it in turn).
   */
  async resume(
    run: ServingRun = servingRun(),
  ): Promise<{ resumed: number; refusedBy?: string }> {
    const { knex, config } = this.options;
    if (config.shadowMode) return { resumed: 0 };
    const rows: Row[] = await knex(TABLE)
      .where({ status: 'PENDING_ADMIN', decision: 'APPROVED' })
      .where(q =>
        q
          .whereNull('processing_until')
          .orWhere('processing_until', '<', this.options.now?.() ?? new Date()),
      )
      // Those the directory did not answer about last are asked after the others.
      .orderBy(['updated_at', 'decided_at'])
      .limit(RESUME_BATCH)
      .select('id', 'user_email', 'decision_by');
    let resumed = 0;
    let silent = 0;
    for (const r of rows) {
      // Approved some time ago: the directory is asked again before anything is given.
      if (outOfTime(run)) break;
      const check = await this.options.requests.recheckRequest(
        Number(r.id),
        undefined,
        run,
      );
      if (check.result === 'unchecked' && !check.answered) {
        await knex(TABLE)
          .where({ id: r.id })
          .update({ updated_at: this.options.now?.() ?? new Date() });
        if (++silent >= QUEUE_SILENCE_LIMIT) break;
        continue;
      }
      silent = 0;
      if (check.result === 'licensed') resumed++;
      if (check.result !== 'ready') continue;
      const { answer, refusedBy, busy } = await this.process(
        Number(r.id),
        r.user_email,
        r.decision_by,
      );
      if (refusedBy) return { resumed, refusedBy };
      if (busy) break;
      if (answer.outcome !== 'PROCESSING') resumed++;
    }
    return { resumed };
  }

  /** `actor`: the administrator waiting for the answer; none for a job. Never throws. */
  private async process(
    id: number,
    email: string,
    approvedBy: string,
    actor?: string,
  ): Promise<Processed> {
    const { fulfilment, requests, notices, logger } = this.options;
    let res;
    try {
      // Only while it still waits: one that moved on belongs to the waiting list or the buffer.
      res = await fulfilment.submit(id, { actor, from: ['PENDING_ADMIN'] });
    } catch (e) {
      logger.warn(`approved request ${id} not processed yet: ${logged(e)}`);
      return {
        answer: { outcome: 'PROCESSING', message: OUTCOMES.PROCESSING },
        busy: e instanceof PoolLockTimeoutError,
      };
    }
    try {
      await requests.afterFulfilment(email, res, { approvedBy });
    } catch (e) {
      logger.warn(`approved request ${id}: not notified, ${logged(e)}`);
    }
    void notices.kick();
    return {
      answer: {
        outcome: res.outcome,
        message: res.refusal ? REFUSED_MESSAGE : OUTCOMES[res.outcome],
        ...(res.queuePosition !== undefined
          ? { queuePosition: res.queuePosition }
          : {}),
        ...(res.refusal ? { refusedByGoogle: true } : {}),
      },
      refusedBy: res.refusal?.cause,
    };
  }

  /**
   * A look at the directory before an approval, for every account, external ones too: one it does not know or names
   * inactive is a confirmed leaver, and no approval gives it a license (`departure`; in catalog mode nothing is).
   * Returns what the audit entry records, and whether the account is external today.
   */
  private async accountStillThere(
    request: Row,
  ): Promise<{ directory: string; external: boolean }> {
    const { config, directorySource } = this.options;
    const email: string = request.user_email;
    let account;
    try {
      account = await this.lookup(email);
    } catch (e) {
      if (!(e instanceof DirectoryUnavailableError)) throw e;
      throw new GcpCoreError(
        'UPSTREAM_UNAVAILABLE',
        'the directory is unavailable: nothing was decided, try again in a few minutes',
      );
    }
    const allowed = config.policy.eligibility.allowedAccountStatuses;
    const gone = departure(account, directorySource, allowed);
    if (gone === 'absent')
      throw conflict(
        'the directory does not know this account: it cannot be approved, reject the request instead',
      );
    if (gone === 'inactive')
      throw conflict(
        'the directory says this account is inactive: it cannot be approved, reject the request instead',
      );
    if (!account)
      return { directory: 'absent', external: this.isExternalAccount(email) };
    const activity = directoryActivity(account.status, allowed);
    return {
      directory: activity === 'inactive' ? 'status-not-allowed' : activity,
      external: this.isExternalAccount(email, account),
    };
  }

  /** For the screen, before anyone clicks: external today and not at the request; `null` when it cannot be told. */
  private async externalSince(request: Row): Promise<boolean | null> {
    if (this.externalAtRequest(request)) return false;
    const email: string = request.user_email;
    if (this.isExternalAccount(email)) return true;
    try {
      const account = await this.lookup(email);
      return this.isExternalAccount(email, account ?? undefined);
    } catch (e) {
      if (!(e instanceof DirectoryUnavailableError)) throw e;
      return null;
    }
  }

  private externalAtRequest(request: Row): boolean {
    return (
      request.dir_reason_code === 'EXTERNAL_ACCOUNT' ||
      request.dir_snapshot_json?.isExternal === true
    );
  }

  private lookup(email: string) {
    const { directory, config } = this.options;
    return lookupWithTimeout(directory, email, config.directory.timeoutMs);
  }

  /** The one place where an approval says an account is external: by its address, or by what the directory says. */
  private isExternalAccount(
    email: string,
    account?: DirectoryAccount,
  ): boolean {
    const policy = externalAccountPolicy(this.options.config);
    return recogniseExternal(policy, email, account).status === 'external';
  }

  /** Why a decision changed nothing: unknown, decided by someone, or closed. */
  private async undecidable(id: number) {
    const r: Row | undefined = await this.options
      .knex(TABLE)
      .where({ id })
      .first();
    if (!r || (!r.escalated_at && !r.decision && r.status !== 'PENDING_ADMIN'))
      return notFound();
    let why = 'this request is not waiting for a decision anymore';
    if (r.decision)
      why = `this request was already ${r.decision.toLowerCase()} by ${
        r.decision_by
      }`;
    else if (r.status === 'EXPIRED')
      why =
        r.renewal_of && !(await renewedLicense(this.options.knex, r))
          ? 'the license of this renewal ended before a decision: it was replaced by a new request'
          : 'this request expired without a decision';
    return new GcpCoreError('CONFLICT', why);
  }

  /** A hook's message may name the user: only the class of its error is logged. */
  private async hook(
    name: 'onApproved' | 'onRejected',
    event: GcaLifecycleEvent,
  ) {
    for (const hook of this.options.hooks) {
      try {
        await hook[name]?.(event);
      } catch (e) {
        this.options.logger.warn(
          `approval hook ${hook.id}.${name} failed: ${(e as Error)?.name}`,
        );
      }
    }
  }

  private withCounts(query: Knex.QueryBuilder) {
    const earlier = `from ${TABLE} e where e.user_email = ${TABLE}.user_email and e.id < ${TABLE}.id`;
    return query.select(
      `${TABLE}.*`,
      this.options.knex.raw(`(select count(*) ${earlier}) as previous`),
      this.options.knex.raw(
        `(select count(*) ${earlier} and e.decision = 'REJECTED') as rejected`,
      ),
      this.options.knex.raw(
        `(select a.expires_at from license_assignments a where a.id = ${TABLE}.renewal_of and a.ended_at is null) as renewed_until`,
      ),
    );
  }

  private filtered(query: Knex.QueryBuilder, f: ApprovalsFilters) {
    if (f.search)
      void query.whereILike('user_email', like(f.search.toLowerCase()));
    if (f.source === 'imported') void query.where({ origin: 'IMPORT' });
    if (f.source === 'portal') void query.whereNot({ origin: 'IMPORT' });
    if (f.directoryOutcome === 'NONE') void query.whereNull('dir_outcome');
    else if (f.directoryOutcome)
      void query.where({ dir_outcome: f.directoryOutcome });
    for (const key of ['businessUnit', 'division', 'site'] as const) {
      if (f[key])
        void query.whereRaw('dir_snapshot_json->>? = ?', [key, f[key]!]);
    }
    if (f.accountType) this.accountType(query, f.accountType);
    if (f.duration) void query.where({ duration_code: f.duration });
    if (f.from) void query.where('escalated_at', '>=', new Date(f.from));
    if (f.to)
      void query.where(
        'escalated_at',
        '<',
        new Date(new Date(f.to).getTime() + DAY),
      );
    return query;
  }

  /**
   * The account type is what the check stored (`recogniseExternal`: suffix, patterns, directory), shown and filtered
   * alike. Only a request with no stored verdict (never checked, or checked by an earlier version) is read from the
   * address, by the suffix and the patterns (spec §8.2).
   */
  private externalByAddress(email: string) {
    const { accounts } = this.options.config.policy;
    return recogniseExternal(accounts, email).status === 'external';
  }

  private accountType(query: Knex.QueryBuilder, type: 'internal' | 'external') {
    const { externalEmailSuffix, externalEmailPatterns } =
      this.options.config.policy.accounts;
    const literal = (v: string) => v.replace(/[\\%_]/g, '\\$&');
    const patterns = externalEmailPatterns.map(p =>
      literal(p.trim().toLowerCase()).replace(/\*/g, '%'),
    );
    const suffix = externalEmailSuffix.trim().toLowerCase();
    if (suffix !== '') patterns.push(`%${literal(suffix)}@%`);
    // Both Unicode compositions, not `normalize()`: it needs a UTF-8 database.
    const byAddress = this.options.knex.raw('lower(user_email) like any (?)', [
      patterns.flatMap(p => [p.normalize('NFC'), p.normalize('NFD')]),
    ]);
    const said = "dir_snapshot_json->>'isExternal'";
    if (type === 'external')
      void query.where(q =>
        q
          .whereRaw(`${said} = 'true'`)
          .orWhere(u => u.whereRaw(`${said} is null`).where(byAddress)),
      );
    else void query.whereRaw(`${said} = 'false'`);
  }

  private sorted(query: Knex.QueryBuilder, f: ApprovalsFilters) {
    if (f.sort === 'email') void query.orderBy('user_email', f.order);
    // The configured order of the durations, shortest first by default.
    if (f.sort === 'duration')
      void query.orderByRaw(
        `array_position(?::text[], duration_code) ${f.order}`,
        [this.options.config.policy.durations.map(d => d.code)],
      );
    return query
      .orderBy('escalated_at', f.sort === 'escalatedAt' ? f.order : 'asc')
      .orderBy('id');
  }

  private async toRequests(
    actor: string,
    rows: Row[],
  ): Promise<ApprovalRequest[]> {
    const state: Row | undefined = this.options.config.shadowMode
      ? undefined
      : await this.options.knex('escalation_expiry').first();
    const expiry = state && {
      since: new Date(state.active_since),
      timeoutDays: Number(state.timeout_days),
    };
    return rows.map(r => this.toRequest(actor, r, expiry));
  }

  private toRequest(
    actor: string,
    r: Row,
    expiry: ExpiryState | undefined,
  ): ApprovalRequest {
    const snapshot: Row | null = r.dir_snapshot_json;
    const said: boolean | undefined =
      snapshot?.isExternal ??
      (this.externalByAddress(r.user_email) ? true : undefined);
    let accountType: 'internal' | 'external' | null = null;
    if (said !== undefined) accountType = said ? 'external' : 'internal';
    const answers: Record<string, string> = r.form_answers_json ?? {};
    const questions = this.options.config.policy.questions;
    const asked = new Set(questions.map(q => q.id));
    return {
      id: Number(r.id),
      userEmail: r.user_email,
      own: r.user_email === actor,
      status: r.status,
      source: r.origin === 'IMPORT' ? 'imported' : 'portal',
      duration: r.duration_code,
      renewal: r.renewal_of ? renewalOf(r) : null,
      ...(r.license_ended_at
        ? { licenseEndedAt: iso(r.license_ended_at)! }
        : {}),
      escalatedAt: iso(r.escalated_at),
      // No date while the delay waits for an administrator to be told (`jobs/escalations.ts`).
      expiresAt:
        r.status === 'PENDING_ADMIN' &&
        !r.decision &&
        !(
          r.admins_alert &&
          this.options.config.notifications.events.adminNewEscalation
        )
          ? iso(
              escalationExpiresAt(
                new Date(r.admins_told_at ?? r.escalated_at ?? r.created_at),
                this.options.config.policy.escalationTimeoutDays,
                expiry,
              ),
            )
          : null,
      escalation: {
        orgUnit: text(r.escalation_org_unit),
        project: text(r.escalation_project),
        reason: text(r.escalation_reason),
        comment: text(r.escalation_comment),
      },
      answers: [
        ...questions.map(q => ({ id: q.id, label: q.label })),
        ...Object.keys(answers)
          .filter(id => !asked.has(id))
          .map(id => ({ id, label: id })),
      ].map(q => ({ ...q, value: text(answers[q.id]) })),
      directory: {
        outcome: r.dir_outcome,
        reasonCode: r.dir_reason_code,
        reason: r.dir_reason,
        checkedAt: iso(r.dir_checked_at),
        answeredAt: text(snapshot?.at),
        status: text(snapshot?.status),
        accountType,
        businessUnit: text(snapshot?.businessUnit),
        division: text(snapshot?.division),
        site: text(snapshot?.site),
        eligibilityCode: text(snapshot?.eligibilityCode),
      },
      decision: decisionOf(r),
      previousRequests: Number(r.previous),
      previousRejections: Number(r.rejected),
    };
  }
}
