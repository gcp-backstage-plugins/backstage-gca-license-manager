/**
 * Job `buffer-retry` (spec §4.6, issue #22): retries every pending buffer entry, oldest first, at each run of the job
 * (its schedule is the back-off: every 7 minutes by default, `jobs.buffer-retry.cron`), then re-sends the
 * confirmation e-mails that failed in the last 7 days. Max attempts (`policy.bufferMaxAttempts`) end the request
 * FAILED and release its seat (FulfilmentService). Shadow mode keeps every entry (`shadowKept`).
 * oracle: internal/service/jobs.go:69-147 (RetryBuffer, retryEntry), internal/service/notify.go:298-320
 * (RetryEmails) at 1cb8855.
 */
import { PRIORITY_BUFFERED } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { LoggerService } from '@backstage/backend-plugin-api';
import { Knex } from 'knex';
import type { FulfilmentService } from '../service/fulfilment';
import type { RequestService } from '../service/requests';
import { noCodeWarning } from './queue';
import type { JobFn } from './runner';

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
}): JobFn {
  const now = opts.now ?? (() => new Date());
  return async () => {
    const { knex } = opts;
    const entries = await knex('buffer_entries')
      .where({ status: 'PENDING' })
      .orderBy([{ column: 'created_at' }, { column: 'id' }])
      .select('id', 'request_id', 'user_email');
    const counts: Record<string, number> = {};
    const add = (k: string) => {
      counts[k] = (counts[k] ?? 0) + 1;
    };
    for (const e of entries) {
      if (opts.shadowMode) {
        add('shadowKept');
        continue;
      }
      try {
        const check = await opts.requests.recheckRequest(Number(e.request_id));
        if (check.result !== 'ready') {
          // Refused: closed. Otherwise kept as it is, no attempt counted.
          if (check.result === 'refused') add('refused');
          else if (check.result === 'no-code') add('keptNoEligibilityCode');
          else add('unchecked');
          continue;
        }
        const res = await opts.fulfilment.submit(Number(e.request_id), {
          priority: PRIORITY_BUFFERED,
        });
        await opts.requests.afterFulfilment(e.user_email, res, {});
        add(res.outcome);
      } catch (err) {
        // One entry never stops the others (oracle: jobs.go:83-87).
        opts.logger.error(
          `buffer retry of request ${e.request_id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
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
    return { entries: entries.length, ...counts, emailsResent };
  };
}
