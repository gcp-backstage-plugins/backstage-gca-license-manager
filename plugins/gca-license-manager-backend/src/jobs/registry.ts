/**
 * The jobs of the plugin and their wiring (spec §7.4), in one place: the plugin registers them, and the shadow-mode
 * guard (issue #24) runs the same wiring, so a job wired without the shadow setting is caught by a test.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { GcaConfig } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { createDatabaseAuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import type { GcaExtensions } from '../extensions';
import { AUDIT_TABLE, GcaServices } from '../wiring';
import { createBufferRetryJob } from './bufferRetry';
import { createDirectoryRecheckJob } from './directoryRecheck';
import { createEscalationStep } from './escalations';
import { createHousekeepingJob } from './housekeeping';
import { createPurgeJob } from './purge';
import { replacedRenewals, requeueEndedRenewals } from '../service/renewal';
import { accessRefusedError, createQueueJob } from './queue';
import { servingRun } from '../service/servingRun';
import { JobFailure, JobFn, JobRunner, JobSummary } from './runner';
import { createSubscriptionRefreshJob } from './subscriptionRefresh';

export function registerGcaJobs(opts: {
  runner: JobRunner;
  knex: Knex;
  config: GcaConfig;
  services: GcaServices;
  extensions: GcaExtensions;
  logger: LoggerService;
}): {
  /** Serves the waiting list now, in the background: a seat was freed or given back. */
  kickQueue(by: string): void;
  /** Waits for the queue runs started after a freed seat (tests, shutdown). */
  settled(): Promise<void>;
} {
  const { runner, knex, config, services, extensions, logger } = opts;
  runner.register(
    'housekeeping',
    createHousekeepingJob({ knex, retention: config.retention }),
  );
  // A freed seat or a buffered request that moved on: the waiting list is served now, not at the next run.
  const kicks = new Set<Promise<void>>();
  // A queue job switched off (`jobs.queue.enabled: false`) is not started by a kick either (review LOT-002 finding 8).
  const kickQueue = (by: string) => () => {
    if (!config.jobs.queue.enabled) return;
    const p: Promise<void> = runner
      .run('queue', { trigger: 'MANUAL', actor: `system:${by}` })
      .then(
        () => undefined,
        e => logger.warn(`queue run after ${by}: ${String(e)}`),
      )
      .finally(() => kicks.delete(p));
    kicks.add(p);
  };
  // The two jobs that can end a request FAILED start the notices about it (issue #43) and what is due for a retry,
  // and do not wait for them.
  const thenTellFailures =
    (job: JobFn): JobFn =>
    async ctx => {
      try {
        return await job(ctx);
      } finally {
        void services.adminAlerts.kick();
      }
    };
  runner.register(
    'queue',
    thenTellFailures(
      createQueueJob({
        knex,
        fulfilment: services.fulfilment,
        requests: services.requests,
        shadowMode: config.shadowMode,
      }),
    ),
  );
  const escalations = createEscalationStep({
    knex,
    notices: services.adminAlerts,
    approvals: services.approvals,
    logger,
    shadowMode: config.shadowMode,
    timeoutDays: config.policy.escalationTimeoutDays,
    alerting: config.notifications.events.adminNewEscalation,
  });
  const retry = createBufferRetryJob({
    knex,
    fulfilment: services.fulfilment,
    requests: services.requests,
    logger,
    shadowMode: config.shadowMode,
    onProgress: kickQueue('buffer-retry'),
  });
  runner.register(
    'buffer-retry',
    thenTellFailures(async ctx => {
      // The retries first: what the next step sends to the buffer waits for the next run.
      let retried: JobSummary = {};
      let failure: unknown;
      await services.requests.takeBackPending();
      // One time limit and one read of Google's users for the whole run.
      const run = servingRun();
      try {
        retried = await retry(ctx, run);
      } catch (e) {
        failure = e;
      }
      // Also after a failed retry: one refused request must not stop the approvals and the expiry at every run.
      const { summary, refusedBy } = await escalations(run);
      if (failure instanceof JobFailure)
        throw new JobFailure(failure.message, {
          ...failure.summary,
          ...summary,
        });
      if (failure) throw failure;
      const all = { ...retried, ...summary };
      if (refusedBy) throw new JobFailure(accessRefusedError(refusedBy), all);
      return all;
    }),
  );
  runner.register(
    'purge',
    createPurgeJob({
      knex,
      procurement: services.procurement,
      removal: services.removal,
      replaceRenewals: async emails => {
        await requeueEndedRenewals({
          knex,
          notices: services.adminAlerts,
          decisionDays: config.shadowMode
            ? 0
            : config.policy.escalationTimeoutDays,
          logger,
        }).catch(e =>
          // The removal notices still go out; the next buffer-retry run tries again.
          logger.error(`ended renewals not replaced: ${(e as Error).message}`),
        );
        return replacedRenewals(knex, emails);
      },
      unusedDays: config.policy.unusedDays,
      reclaimMaxShare: config.policy.reclaimMaxShare,
      // Shadow mode comes from the removal service (review LOT-002 finding 4): no second setting to wire.
      usageProvider: extensions.usage,
      onSeatsFreed: kickQueue('purge'),
      notices: {
        notifier: services.notifier,
        idleWarningDays: config.policy.idleWarningDays,
        expiryReminderDays: config.policy.expiryReminderDays,
      },
    }),
  );
  runner.register(
    'subscription-refresh',
    createSubscriptionRefreshJob({
      knex,
      procurement: services.procurement,
      credentials: services.credentials,
      notifier: services.notifier,
      audit: createDatabaseAuditLog({ knex, table: AUDIT_TABLE }),
      logger,
      detection: () => config.gcp,
      shadowMode: config.shadowMode,
      maxCredentialChanges: config.credentials.reconcileMaxChangesPerRun,
      askAccess: id => services.requests.accessAnswer(id),
      askHolder: id => services.requests.holderAnswer(id),
      tellLeftOut: holders =>
        services.adminAlerts.alert('adminAccessLeftOut', {
          at: new Date(),
          holders,
        }),
      onRefreshed: kickQueue('subscription-refresh'),
    }),
  );
  runner.register(
    'directory-recheck',
    createDirectoryRecheckJob({
      knex,
      directory: services.directory,
      decide: (email, account) =>
        services.requests.recheckEligibility(email, account),
      settings: config.policy.directoryRecheck,
      allowedStatuses: config.policy.eligibility.allowedAccountStatuses,
      timeoutMs: config.directory.timeoutMs,
    }),
  );
  return {
    kickQueue: by => kickQueue(by)(),
    settled: async () => {
      while (kicks.size > 0) await Promise.all([...kicks]);
    },
  };
}
