import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from '../__testUtils__/testDatabase';
import { applyMigrations } from '../database/migrations';
import { createHousekeepingJob } from './housekeeping';

const now = new Date('2030-03-10T09:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(now.getTime() - days * DAY);

// Spec §7.4 (housekeeping): api_calls > 10 d, job_runs > 30 d, notifications > 90 d, all configurable.
describeWithDatabase('housekeeping job (PostgreSQL 16)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
    await applyMigrations(db.knex);
  });
  afterEach(async () => {
    await db.drop();
  });

  it('deletes only the rows older than their retention and reports the counts', async () => {
    const call = (d: number) => ({
      target: 'procurement',
      operation: 'licensePool.assign',
      origin: 'JOB',
      duration_ms: 5,
      outcome: 'OK',
      created_at: ago(d),
    });
    await db.knex('api_calls').insert([call(11), call(9)]);
    await db.knex('job_runs').insert([
      {
        job_name: 'purge',
        trigger: 'SCHEDULER',
        status: 'OK',
        started_at: ago(31),
      },
      {
        job_name: 'purge',
        trigger: 'SCHEDULER',
        status: 'OK',
        started_at: ago(29),
      },
    ]);
    const base = {
      event_type: 'removedUnused',
      recipient: 'user@example.com',
      subject: 'Your license was removed',
      status: 'SENT',
    };
    await db.knex('notifications').insert([
      { ...base, created_at: ago(91) },
      { ...base, created_at: ago(89) },
    ]);
    const notice = (d: number) => ({
      event_type: 'requestFailed',
      audience: 'ADMINS',
      vars_json: '{}',
      next_attempt_at: ago(d),
      created_at: ago(d),
    });
    await db.knex('notification_outbox').insert([notice(91), notice(89)]);
    const job = createHousekeepingJob({
      knex: db.knex,
      retention: { apiCallsDays: 10, jobRunsDays: 30, notificationsDays: 90 },
      now: () => now,
    });
    const summary = await job({
      trigger: 'MANUAL',
      logger: undefined as never,
    });
    expect(summary).toEqual({
      apiCalls: 1,
      jobRuns: 1,
      notifications: 1,
      notices: 1,
    });
    for (const t of [
      'api_calls',
      'job_runs',
      'notifications',
      'notification_outbox',
    ]) {
      expect(Number((await db.knex(t).count())[0].count)).toBe(1);
    }
  });

  it('never deletes a job run still RUNNING', async () => {
    await db.knex('job_runs').insert({
      job_name: 'subscription-refresh',
      trigger: 'SCHEDULER',
      status: 'RUNNING',
      started_at: ago(40),
    });
    const job = createHousekeepingJob({
      knex: db.knex,
      retention: { apiCallsDays: 10, jobRunsDays: 30, notificationsDays: 90 },
      now: () => now,
    });
    expect(
      (await job({ trigger: 'MANUAL', logger: undefined as never })).jobRuns,
    ).toBe(0);
  });
});
