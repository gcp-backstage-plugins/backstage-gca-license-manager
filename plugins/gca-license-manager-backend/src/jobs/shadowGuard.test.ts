import { mockServices } from '@backstage/backend-test-utils';
import {
  GCA_JOB_NAMES,
  readGcaConfig,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
  allowSimulatedCode,
} from '../__testUtils__/testDatabase';
import { applyMigrations } from '../database/migrations';
import { extensionsWithDirectory } from '../__testUtils__/extensions';
import { GcaExtensions } from '../extensions';
import { AUDIT_TABLE, createGcaServices, seedSimulation } from '../wiring';
import { registerGcaJobs } from './registry';
import { SimulatedProcurement } from '../procurement/simulator';
import { JobRunner } from './runner';

const DAY = 24 * 60 * 60 * 1000;
const GROUP = 'gca-users@example.com';
const GOOGLE_WRITES = ['licensePool.assign', 'licensePool.unassign'];
const GROUP_WRITES = new Set(['addMember', 'removeMember']);
const body = { trainingAck: false, duration: '1M', answers: {} };

/** The simulated groups client, with every write it receives recorded. */
function recordingGroups(members: Record<string, string[]>) {
  const client = createSimulatedCloudIdentityGroupsClient(members);
  const writes: string[] = [];
  const recording = new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (GROUP_WRITES.has(String(prop)))
          writes.push(`${String(prop)} ${String(args[1])}`);
        return value.apply(target, args);
      };
    },
  });
  return { client, recording, writes };
}

// Issue #24 (fork-lessons-brief §9, SUITE.md §4): with shadow mode on, no path of the plugin writes to Google or to
// the groups, no e-mail leaves, and no waiting request is ended by a write that was skipped; the same scenario with
// shadow mode off makes every one of these writes, so the guard is not vacuous.
// Exhaustive by construction (review LOT-002 finding 4, L01, L04): the jobs are the plugin's own wiring
// (`registerGcaJobs`), every registered job runs (`runner.names()`, in the registry order and reversed), and the
// scenario holds every kind of work a job acts on: an expired license, a waiting request, a buffered request, an
// order switch to a smaller pool, a stray group member. A job wired without the shadow setting turns it red.
describeWithDatabase('shadow mode guard (PostgreSQL 16 + simulators)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
    await applyMigrations(db.knex);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.drop();
  });

  /** What the scenario must not change in shadow mode: requests, waiting list, buffer, active licenses. */
  async function state() {
    const rows = async (table: string, cols: string[], order: string[]) =>
      db.knex(table).orderBy(order).select(cols);
    return {
      requests: await rows(
        'license_requests',
        ['id', 'user_email', 'status'],
        ['id'],
      ),
      queue: await rows(
        'queue_entries',
        ['id', 'request_id', 'status'],
        ['id'],
      ),
      buffer: await rows(
        'buffer_entries',
        ['id', 'request_id', 'status'],
        ['id'],
      ),
      active: (await db
        .knex('license_assignments')
        .whereNull('ended_at')
        .orderBy('user_email')
        .pluck('user_email')) as string[],
    };
  }

  async function scenario(shadowMode: boolean, order: 'registry' | 'reverse') {
    const listOrders = jest.spyOn(SimulatedProcurement.prototype, 'listOrders');
    const { config } = readGcaConfig(
      {
        shadowMode,
        gcp: { simulatedSeats: 5 },
        credentials: { mode: 'cloud-identity-groups', groups: [GROUP] },
      },
      { production: false },
    );
    // A member of the credentials group without a license: the reconciliation revokes it.
    const groups = recordingGroups({
      [GROUP]: ['stranger.user@example.com'],
    });
    const send = jest.fn(async () => ({ status: 'sent' as const }));
    const logger = mockServices.logger.mock();
    const services = createGcaServices({
      knex: db.knex,
      config,
      extensions: extensionsWithDirectory(),
      gcpCore: {
        auth: { getAccessToken: async () => 't' } as any,
        clients: { cloudIdentityGroups: groups.recording } as any,
        directory: {} as any,
        notifications: { id: 'test', send } as any,
      },
      logger,
    });
    await seedSimulation(db.knex, config, services.procurement);
    await allowSimulatedCode(db.knex);
    // The simulator behind the instrumented client (to add an order): the instance that answered the seed.
    const simulator = () => {
      const seen = listOrders.mock.contexts.at(-1) as SimulatedProcurement;
      expect(seen).toBeInstanceOf(SimulatedProcurement);
      return seen;
    };
    const [first] = await services.procurement.listOrders('JOB');

    // State left by a live run. Licenses: one past its end, one in use; both in Google and in the group.
    const license = async (email: string, assigned: number, days: number) => {
      await services.procurement.assign(first.name, [email], 'JOB');
      await groups.client.addMember(GROUP, email);
      await db.knex('license_assignments').insert({
        user_email: email,
        subscription_id: first.name,
        source: 'AUTO',
        duration_code: '1M',
        assigned_at: new Date(Date.now() - assigned * DAY),
        expires_at: new Date(Date.now() + (days - assigned) * DAY),
      });
    };
    await license('old.user@example.com', 31, 30);
    await license('kept.user@example.com', 2, 90);
    // A new request (assignment and credentials) while nobody waits.
    const r = await services.requests.directoryCheck(
      'new.user@example.com',
      body,
    );
    const submitted = await services.requests.submit(
      'new.user@example.com',
      r.requestId,
    );
    // A request in the waiting list and a buffered one (holding its seat), validated by the directory.
    const request = async (email: string, status: string, extra = {}) => {
      const [{ id }] = await db
        .knex('license_requests')
        .insert({
          user_email: email,
          status,
          origin: 'FORM',
          duration_code: '1M',
          dir_outcome: 'OK',
          dir_provider: 'module:simulated',
          dir_checked_at: new Date(Date.now() - DAY),
          ...extra,
        })
        .returning('id');
      return id;
    };
    const waitingId = await request('waiting.user@example.com', 'QUEUED', {
      queued_at: new Date(Date.now() - DAY),
    });
    await db.knex('queue_entries').insert({
      request_id: waitingId,
      user_email: 'waiting.user@example.com',
      priority: 0,
      enqueued_at: new Date(Date.now() - DAY),
    });
    const bufferedId = await request('buffered.user@example.com', 'BUFFERED', {
      reserved_at: new Date(Date.now() - DAY),
      buffered_at: new Date(Date.now() - DAY),
    });
    await db.knex('buffer_entries').insert({
      request_id: bufferedId,
      user_email: 'buffered.user@example.com',
      stage: 'CREDENTIALS',
      created_at: new Date(Date.now() - DAY),
      attempts: 1,
    });
    // A newer, smaller order: the refresh switches to it and requeues the overflow.
    const next = simulator().renew({
      seats: 2,
      start: new Date(Date.now() - 60 * 60 * 1000),
    });
    await services.recordCall.flush();
    await db.knex('api_calls').del();

    // Then every registered job.
    const runner = new JobRunner({ knex: db.knex, logger });
    const jobs = registerGcaJobs({
      runner,
      knex: db.knex,
      config,
      services,
      extensions: new GcaExtensions(),
      logger,
    });
    const before = await state();
    const names =
      order === 'registry' ? runner.names() : [...runner.names()].reverse();
    const summaries: Record<string, unknown> = {};
    for (const job of names) {
      const run = await runner.run(job, { trigger: 'MANUAL', actor: 'test' });
      expect(run).toMatchObject({ status: 'OK' });
      summaries[job] = run.summary;
      // A freed seat starts a queue run in the background: it ends before the next job.
      await jobs.settled();
    }
    await services.recordCall.flush();

    const googleWrites = (
      await db
        .knex('api_calls')
        .whereIn('operation', GOOGLE_WRITES)
        .select('operation')
    ).map(c => c.operation);
    const shadowAudits = await db
      .knex(AUDIT_TABLE)
      .where({ dry_run: true })
      .whereRaw(`details_json->>'outcome' = 'shadow_skip'`)
      .count({ n: '*' });
    const status = async (id: unknown) =>
      (await db.knex('license_requests').where({ id }).first()).status;
    return {
      names,
      next,
      summaries,
      submitted,
      before,
      after: await state(),
      googleWrites,
      groupWrites: groups.writes,
      sent: send.mock.calls.length,
      shadowAudits: Number(shadowAudits[0].n),
      waiting: await status(waitingId),
      buffered: await status(bufferedId),
      current: (
        await db.knex('subscriptions').where({ is_current: true }).first()
      ).id,
      notifications: await db.knex('notifications').pluck('status'),
    };
  }

  it('runs every job the plugin registers', async () => {
    const r = await scenario(true, 'registry');
    expect(new Set(r.names)).toEqual(new Set(GCA_JOB_NAMES));
  });

  for (const order of ['registry', 'reverse'] as const) {
    it(`with shadow mode on (jobs in ${order} order), writes nothing to Google or the groups, sends nothing, ends no request, and says so`, async () => {
      const r = await scenario(true, order);
      expect(r.googleWrites).toEqual([]);
      expect(r.groupWrites).toEqual([]);
      expect(r.sent).toBe(0);
      // A skipped write is never recorded as done, and never ends a waiting request.
      expect(r.submitted.outcome).toBe('FAILED');
      expect(r.after).toEqual(r.before);
      expect(r.waiting).toBe('QUEUED');
      expect(r.buffered).toBe('BUFFERED');
      expect(r.after.active).toContain('old.user@example.com');
      // Each job says what it skipped.
      expect(r.summaries.purge).toMatchObject({ expired: 0, shadowSkipped: 1 });
      expect(r.summaries.queue).toMatchObject({ served: 0, shadowKept: true });
      expect(r.summaries['buffer-retry']).toMatchObject({ shadowKept: 1 });
      // The records follow the order switch.
      expect(r.current).toBe(r.next);
      expect(r.shadowAudits).toBeGreaterThan(0);
      expect(r.notifications.length).toBeGreaterThan(0);
      expect(new Set(r.notifications)).toEqual(new Set(['SHADOW_SKIPPED']));
    });
  }

  it('with shadow mode off, the same scenario makes every one of these writes', async () => {
    const r = await scenario(false, 'registry');
    expect(new Set(r.googleWrites)).toEqual(new Set(GOOGLE_WRITES));
    expect(r.submitted.outcome).toBe('ASSIGNED');
    // The waiting and the buffered requests were served before the switch.
    expect(r.summaries.queue).toMatchObject({ served: 1 });
    expect(r.summaries['buffer-retry']).toMatchObject({ ASSIGNED: 1 });
    expect(r.waiting).toBe('ASSIGNED');
    expect(r.buffered).toBe('ASSIGNED');
    expect(r.after.active).not.toContain('old.user@example.com');
    // Four holders, two seats in the new order: two requeued, their roles revoked by the requeue itself.
    expect(r.current).toBe(r.next);
    expect(r.summaries['subscription-refresh']).toMatchObject({
      switched: { to: r.next },
      migrated: 2,
      requeued: 2,
    });
    const requeued = (r.after.requests as any[])
      .filter(q => q.status === 'QUEUED')
      .map(q => q.user_email);
    expect(requeued).toHaveLength(2);
    expect(r.groupWrites).toEqual(
      expect.arrayContaining([
        `addMember new.user@example.com`,
        `addMember buffered.user@example.com`,
        `removeMember old.user@example.com`,
        `removeMember stranger.user@example.com`,
        ...requeued.map(e => `removeMember ${e}`),
      ]),
    );
    expect(r.sent).toBeGreaterThan(0);
    expect(r.shadowAudits).toBe(0);
  });
});
