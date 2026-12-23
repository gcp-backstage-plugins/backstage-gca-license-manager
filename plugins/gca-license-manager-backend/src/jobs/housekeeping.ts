/**
 * `housekeeping` job (spec §7.4, daily): enforces the retention of the operational tables, configurable in
 * `gcaLicenseManager.retention`. A job run that is still RUNNING is never deleted.
 */
import type { GcaConfig } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { DAY_MS } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { Knex } from 'knex';
import type { JobFn } from './runner';

export function createHousekeepingJob(opts: {
  knex: Knex;
  retention: GcaConfig['retention'];
  now?: () => Date;
}): JobFn {
  const now = opts.now ?? (() => new Date());
  const before = (days: number) => new Date(now().getTime() - days * DAY_MS);
  return async () => {
    const { knex, retention } = opts;
    const apiCalls = await knex('api_calls')
      .where('created_at', '<', before(retention.apiCallsDays))
      .delete();
    const jobRuns = await knex('job_runs')
      .where('started_at', '<', before(retention.jobRunsDays))
      .whereNot({ status: 'RUNNING' })
      .delete();
    const notifications = await knex('notifications')
      .where('created_at', '<', before(retention.notificationsDays))
      .delete();
    const notices = await knex('notification_outbox')
      .where('created_at', '<', before(retention.notificationsDays))
      .delete();
    return { apiCalls, jobRuns, notifications, notices };
  };
}
