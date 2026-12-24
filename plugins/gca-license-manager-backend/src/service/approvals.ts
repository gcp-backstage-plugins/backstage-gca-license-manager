/**
 * The escalated requests an administrator decides on (spec §5.1). Everything comes from what the request stored: the
 * directory is never asked when a request is read, so a user who has left it is shown like anyone else.
 */
import type {
  ApprovalDecision,
  ApprovalDetail,
  ApprovalRequest,
  ApprovalsPage,
  ApprovalsQuery,
  GcaConfig,
  RejectBody,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { recogniseExternal } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type {
  GcaApprovalHook,
  GcaLifecycleEvent,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { Knex } from 'knex';
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { Notifier } from './notifier';
import { auditIn } from './writes';

const TABLE = 'license_requests';
/** Earlier requests given with the detail. */
const HISTORY_MAX = 20;
const DAY = 24 * 60 * 60 * 1000;

type Row = Record<string, any>;

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
const like = (s: string) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;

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
      notifier: Pick<Notifier, 'notify'>;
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
      items: rows.map((r: Row) => this.toRequest(actor, r)),
      total: Number(count),
      limit: query.limit,
      offset: query.offset,
    };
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
    return {
      ...this.toRequest(actor, row),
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
   * administrator, an expiry or a closed request finds nothing to change. The e-mail and the hooks follow the commit
   * and never undo it. Works in shadow mode, where the notifier sends nothing.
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
        .returning('user_email');
      if (!row) return undefined;
      await auditIn(trx).append({
        actor,
        action: 'request.reject',
        target: row.user_email,
        reason: body.reason,
        dryRun: false,
        details: { requestId: id, ownRequest: row.user_email === actor },
      });
      return row.user_email as string;
    });
    if (userEmail === undefined) throw await this.undecidable(id);
    await this.options.notifier.notify(
      'requestRejected',
      { email: userEmail, at, actor, reason: body.reason },
      id,
    );
    await this.rejected({
      requestId: id,
      userEmail,
      actor,
      reason: body.reason,
      at,
    });
    return this.detail(actor, id);
  }

  /** Why a decision changed nothing: unknown, decided by someone, or closed. */
  private async undecidable(id: number) {
    const r: Row | undefined = await this.options
      .knex(TABLE)
      .where({ id })
      .first();
    if (!r || (!r.escalated_at && !r.decision && r.status !== 'PENDING_ADMIN'))
      return notFound();
    return new GcpCoreError(
      'CONFLICT',
      r.decision
        ? `this request was already ${r.decision.toLowerCase()} by ${
            r.decision_by
          }`
        : 'this request is not waiting for a decision anymore',
    );
  }

  /** A hook's message may name the user: only the class of its error is logged. */
  private async rejected(event: GcaLifecycleEvent) {
    for (const hook of this.options.hooks) {
      try {
        await hook.onRejected?.(event);
      } catch (e) {
        this.options.logger.warn(
          `approval hook ${hook.id}.onRejected failed: ${(e as Error)?.name}`,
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
    );
  }

  private filtered(query: Knex.QueryBuilder, f: ApprovalsQuery) {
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

  private sorted(query: Knex.QueryBuilder, f: ApprovalsQuery) {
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

  private toRequest(actor: string, r: Row): ApprovalRequest {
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
      escalatedAt: iso(r.escalated_at),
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
