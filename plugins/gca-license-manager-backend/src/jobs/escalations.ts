/**
 * The step of `buffer-retry` for the escalated requests: an approved one that nothing processed is taken up again
 * (issue #26), and after `policy.escalationTimeoutDays` without a decision a waiting one is `EXPIRED` and its user is
 * told (issue #41, spec §5.1).
 *
 * The delay counts from the escalation, and never from before the expiry itself started to run (`escalation_expiry`):
 * going live, installing this version, setting a delay again from 0 or shortening it gives every waiting request the
 * full delay; lengthening it keeps the count, so that nobody's gets shorter (docs/DECISIONS.md ›
 * approvals.expiry-delay). In shadow mode nothing expires, since nothing can be approved (approvals.shadow-mode).
 * A request escalated in shadow mode was announced to nobody: live, those are announced in one alert, and the delay of
 * each starts when an administrator was told (`admins_alert`, `admins_told_at`).
 *
 * Replicas holding different delays during a rolling change restart the count each time the shorter one runs: a request
 * only expires later, never sooner than the new delay after the last such restart.
 */
import type { ServingRun } from '../service/servingRun';
import type { LoggerService } from '@backstage/backend-plugin-api';
import { DAY_MS } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { Knex } from 'knex';
import type { ApprovalsService } from '../service/approvals';
import type { NoticeOutbox } from '../service/noticeOutbox';
import { renewalVars, requeueEndedRenewals } from '../service/renewal';
import { auditIn } from '../service/writes';

/** Actor of what this step does on its own. */
export const ESCALATIONS_ACTOR = 'system:buffer-retry';
/** Requests expired per run at most; the next run takes the others. */
const BATCH = 500;

export interface EscalationStepOptions {
  knex: Knex;
  notices: Pick<
    NoticeOutbox,
    'toRequester' | 'escalated' | 'kick' | 'announceUntold'
  >;
  /** `notifications.events.adminNewEscalation`; off: the delay does not wait for anybody to be told. */
  alerting: boolean;
  approvals: Pick<ApprovalsService, 'resume'>;
  logger: LoggerService;
  shadowMode: boolean;
  /** `policy.escalationTimeoutDays`; 0 = never. */
  timeoutDays: number;
  now?: () => Date;
}

export function createEscalationStep(opts: EscalationStepOptions) {
  const now = opts.now ?? (() => new Date());

  /** The instant before which an escalation is overdue; `undefined` while nothing can expire. */
  async function cutoff(at: Date): Promise<Date | undefined> {
    const { knex, shadowMode, timeoutDays } = opts;
    if (shadowMode || timeoutDays === 0) {
      await knex('escalation_expiry').delete();
      return undefined;
    }
    await knex('escalation_expiry')
      .insert({ id: 1, active_since: at, timeout_days: timeoutDays })
      .onConflict('id')
      .ignore();
    // Shortened since the last run: the count starts again.
    await knex('escalation_expiry')
      .where('timeout_days', '>', timeoutDays)
      .update({ active_since: at });
    await knex('escalation_expiry').update({ timeout_days: timeoutDays });
    const state = await knex('escalation_expiry').first('active_since');
    const before = new Date(at.getTime() - timeoutDays * DAY_MS);
    return new Date(state.active_since) < before ? before : undefined;
  }

  const overdue = (q: Knex.QueryBuilder, before: Date) => {
    if (opts.alerting) q.whereNull('admins_alert');
    q.whereRaw('coalesce(admins_told_at, escalated_at, created_at) < ?', [
      before,
    ]);
  };

  /** One conditional update, as a decision takes: a request approved or rejected meanwhile is left alone. */
  async function expire(id: number, before: Date, at: Date): Promise<boolean> {
    return opts.knex.transaction(async trx => {
      const [row] = await trx('license_requests')
        .where({ id, status: 'PENDING_ADMIN' })
        .whereNull('decision')
        .modify(overdue, before)
        .update({ status: 'EXPIRED', completed_at: at, updated_at: at })
        .returning(['user_email', 'created_at', 'renewal_of']);
      if (!row) return false;
      await auditIn(trx).append({
        actor: ESCALATIONS_ACTOR,
        action: 'request.expire',
        target: row.user_email,
        dryRun: false,
        details: { requestId: id },
      });
      await opts.notices.toRequester(
        trx,
        'requestExpired',
        id,
        row.user_email,
        { at: new Date(row.created_at), ...(await renewalVars(trx, row)) },
      );
      return true;
    });
  }

  /** `refusedBy`: the resumption met a refusal of the plugin's own access. */
  return async (run?: ServingRun) => {
    // First: a renewal whose license ended is not expired as a renewal.
    const replaced = await requeueEndedRenewals({
      ...opts,
      decisionDays: opts.shadowMode ? 0 : opts.timeoutDays,
    });
    const { resumed, refusedBy } = await opts.approvals.resume(run);
    if (!opts.shadowMode) await opts.notices.announceUntold();
    const at = now();
    const before = await cutoff(at);
    let expired = 0;
    if (before) {
      const due = await opts
        .knex('license_requests')
        .where({ status: 'PENDING_ADMIN' })
        .whereNull('decision')
        .modify(overdue, before)
        .orderBy('id')
        .limit(BATCH)
        .pluck('id');
      for (const id of due) {
        try {
          if (await expire(Number(id), before, at)) expired++;
        } catch (e) {
          opts.logger.error(
            `request ${id} not expired: ${(e as Error).message}`,
          );
        }
      }
    }
    return {
      summary: { resumed, expired, ...(replaced > 0 ? { replaced } : {}) },
      refusedBy,
    };
  };
}
