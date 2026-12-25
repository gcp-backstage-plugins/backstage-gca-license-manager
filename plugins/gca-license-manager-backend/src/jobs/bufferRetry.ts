/**
 * Job `buffer-retry` (spec §4.6, issue #22): retries the pending buffer entries, oldest first, at each run of the job
 * (its schedule is the back-off: every 7 minutes by default, `jobs.buffer-retry.cron`), then re-sends the
 * confirmation e-mails that failed in the last 7 days. Max attempts (`policy.bufferMaxAttempts`) end the request
 * FAILED and release its seat (FulfilmentService). Shadow mode keeps every entry (`shadowKept`).
 *
 * Each entry is checked in the directory just before its retry: at most `QUEUE_RETRY_BOUND` look-ups a run, none after
 * `QUEUE_SILENCE_LIMIT` in a row without an answer or past the time limit of the run. Those held, or not answered
 * about, are asked again first, the longest ago first, with half of the run at most; then all that can be served are,
 * first in first out.
 *
 * A refusal of the plugin's own access stops the retries, entries and attempts unchanged (issue #101). The entries
 * refused before come last, the least recently refused first, so that none holds the others. Only a retry that made
 * both writes proves that access works; a request refused again after such a proof is noted (`refusal_proven_at`) and
 * ends when a later run proves it again.
 *
 * oracle: internal/service/jobs.go:69-147 (RetryBuffer, retryEntry), internal/service/notify.go:298-320
 * (RetryEmails) at 1cb8855.
 */
import { PRIORITY_BUFFERED } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { LoggerService } from '@backstage/backend-plugin-api';
import { Knex } from 'knex';
import {
  FulfilmentService,
  RequestClaimError,
  UnknownDurationError,
} from '../service/fulfilment';
import { errorText } from '../service/logText';
import type { Recheck, RequestService } from '../service/requests';
import {
  accessRefusedError,
  noCodeWarning,
  QUEUE_RETRY_BOUND,
  QUEUE_SILENCE_LIMIT,
} from './queue';
import {
  LOOKUP_TIME_LIMIT_MS,
  outOfTime,
  ServingRun,
  servingRun,
} from '../service/servingRun';
import { JobContext, JobFailure, JobSummary } from './runner';

const DAY_MS = 24 * 60 * 60 * 1000;
export const EMAIL_RETRY_DAYS = 7;

export function createBufferRetryJob(opts: {
  knex: Knex;
  fulfilment: Pick<FulfilmentService, 'submit'>;
  requests: Pick<
    RequestService,
    'afterFulfilment' | 'sendAssigned' | 'recheckRequest'
  >;
  logger: LoggerService;
  shadowMode: boolean;
  now?: () => Date;
  /** Called when a retry assigned or queued someone (the queue job may serve next). */
  onProgress?: () => void;
}): (ctx: JobContext, run?: ServingRun) => Promise<JobSummary> {
  const now = opts.now ?? (() => new Date());
  return async (_ctx, run = servingRun()) => {
    const { knex } = opts;
    // First in, first out, those Google refused last.
    const entries = await knex('buffer_entries')
      .where({ status: 'PENDING' })
      .orderBy([
        { column: 'write_refused_at', order: 'asc', nulls: 'first' },
        { column: 'created_at' },
        { column: 'id' },
      ])
      .select(
        'id',
        'request_id',
        'user_email',
        'write_refused_at',
        'refusal_proven_at',
        'check_tried_at',
      );
    let proven = false;
    let refusedBy: string | undefined;
    const counts: Record<string, number> = {};
    const add = (k: string) => {
      counts[k] = (counts[k] ?? 0) + 1;
    };
    let asked = 0;
    let silent = 0;
    /**
     * The check of one entry. `check_tried_at` dates the last look that did not find it ready to serve: those are
     * asked again in that order, and are not served before they are found ready.
     */
    const ask = async (e: { id: number; request_id: number }) => {
      asked++;
      const check = await opts.requests.recheckRequest(
        Number(e.request_id),
        undefined,
        run,
      );
      const unanswered = check.result === 'unchecked' && !check.answered;
      silent = unanswered ? silent + 1 : 0;
      await knex('buffer_entries')
        .where({ id: e.id })
        .update({
          check_tried_at: ['ready', 'refused', 'licensed'].includes(
            check.result,
          )
            ? null
            : now(),
        });
      return check;
    };

    // Those held or not answered about first, with half of the run and of its look-ups at most: what they are found
    // to be is served below at their place.
    const checked = new Map<number, Recheck>();
    const askAgainUntil = run.until - LOOKUP_TIME_LIMIT_MS / 2;
    const doubtful = opts.shadowMode
      ? []
      : entries
          .filter(e => e.check_tried_at)
          .sort(
            (a, b) =>
              new Date(a.check_tried_at).getTime() -
              new Date(b.check_tried_at).getTime(),
          );
    for (const e of doubtful) {
      if (
        asked >= QUEUE_RETRY_BOUND / 2 ||
        silent >= QUEUE_SILENCE_LIMIT ||
        Date.now() >= askAgainUntil
      )
        break;
      try {
        checked.set(e.id, await ask(e));
      } catch (err) {
        opts.logger.error(
          `buffer check of request ${e.request_id}: ${errorText(err)}`,
        );
      }
    }
    silent = 0;

    for (const e of entries) {
      if (opts.shadowMode) {
        add('shadowKept');
        continue;
      }
      try {
        let check = checked.get(e.id);
        if (!check) {
          if (
            e.check_tried_at ||
            asked >= QUEUE_RETRY_BOUND ||
            silent >= QUEUE_SILENCE_LIMIT ||
            outOfTime(run)
          ) {
            add('notAsked');
            continue;
          }
          check = await ask(e);
        }
        if (check.result !== 'ready') {
          // Refused: closed. Otherwise kept as it is, no attempt counted.
          if (check.result === 'refused') add('refused');
          else if (check.result === 'held') add('held');
          else if (check.result === 'licensed') add('ASSIGNED');
          else if (check.result === 'unasked') add('keptGoogleUnread');
          else if (check.result === 'unrecorded') add('keptUnrecorded');
          else if (check.result === 'no-code') add('keptNoEligibilityCode');
          else add('unchecked');
          continue;
        }
        const res = await opts.fulfilment.submit(Number(e.request_id), {
          priority: PRIORITY_BUFFERED,
          endIfAboutOne: proven && !!e.refusal_proven_at,
        });
        if (res.refusal) {
          await knex('buffer_entries')
            .where({ id: e.id })
            .update({
              write_refused_at: new Date(),
              ...(proven && e.write_refused_at
                ? { refusal_proven_at: new Date() }
                : {}),
            });
          add('accessRefused');
          if (proven && !res.refusal.certain) continue;
          refusedBy = res.refusal.cause;
          break;
        }
        if (res.provesAccess) proven = true;
        await opts.requests.afterFulfilment(e.user_email, res, {});
        add(res.outcome);
      } catch (err) {
        if (err instanceof UnknownDurationError) {
          opts.logger.warn(
            `request ${e.request_id} is kept: ${err.message}, and Google may license its user (policy.durations)`,
          );
          add('keptUnrecorded');
          continue;
        }
        // Taken by another worker: nothing was done for it, and nothing is counted against it.
        if (err instanceof RequestClaimError) {
          add('busy');
          continue;
        }
        // One entry never stops the others (oracle: jobs.go:83-87).
        opts.logger.error(
          `buffer retry of request ${e.request_id}: ${errorText(err)}`,
        );
        add('error');
      }
    }
    if (counts.keptNoEligibilityCode)
      opts.logger.warn(noCodeWarning(counts.keptNoEligibilityCode));
    // Confirmation e-mails that could not be sent (oracle: notify.go:298-320).
    let emailsResent = 0;
    const since = new Date(now().getTime() - EMAIL_RETRY_DAYS * DAY_MS);
    const unsent = await knex('license_requests')
      .where({ status: 'ASSIGNED' })
      .whereNull('email_at')
      .whereNotNull('assignment_id')
      .where('completed_at', '>=', since)
      .select('id');
    for (const r of unsent) {
      if (await opts.requests.sendAssigned(Number(r.id))) emailsResent++;
    }
    if ((counts.ASSIGNED ?? 0) + (counts.QUEUED ?? 0) > 0) opts.onProgress?.();
    const summary = { entries: entries.length, ...counts, emailsResent };
    if (refusedBy) throw new JobFailure(accessRefusedError(refusedBy), summary);
    return summary;
  };
}
