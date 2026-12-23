// A refusal of the plugin's own access by Google, through the started plugin (issue #101).
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { mockServices } from '@backstage/backend-test-utils';
import {
  CHECK,
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ME,
  ORDER,
  OTHER,
  StartOptions,
  startPlugin,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

describeWithDatabase('refusal of the plugin own access (PostgreSQL 16)', () => {
  let db: TestDatabase;
  let google: ReturnType<typeof fakeGoogle>;
  let plugins: Array<Awaited<ReturnType<typeof startPlugin>>>;
  let groups: ReturnType<typeof createSimulatedCloudIdentityGroupsClient>;
  /** The group write: refused for everyone (`all`) or for some, as the gcp-core client reports it. */
  let refuse: {
    all?: GcpCoreError;
    for: Map<string, GcpCoreError>;
    calls: string[];
  };

  const forbidden = (operation = 'memberships.create', status = 403) =>
    new GcpCoreError(
      'FORBIDDEN',
      `cloudidentity ${operation}: permission denied`,
      {
        target: 'cloudidentity',
        operation,
        status,
      },
    );

  beforeEach(async () => {
    db = await createTestDatabase();
    google = fakeGoogle();
    plugins = [];
    refuse = { for: new Map(), calls: [] };
    groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const add = groups.addMember.bind(groups);
    groups.addMember = async (group, email) => {
      refuse.calls.push(email);
      const error = refuse.all ?? refuse.for.get(email);
      if (error) throw error;
      await add(group, email);
    };
  });
  afterEach(async () => {
    for (const p of plugins) await p.stop();
    jest.restoreAllMocks();
    await db.drop();
  });

  async function live(opts: Omit<StartOptions, 'knex'> = {}) {
    const plugin = await startPlugin(
      { knex: db.knex, ...opts },
      { directory: fakeDirectory(), groups },
    );
    plugins.push(plugin);
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'system:test' })
      .onConflict('code')
      .ignore();
    await plugin.run('subscription-refresh');
    for (let i = 0; i < 500; i++) {
      const done = await db
        .knex('job_runs')
        .where({ job_name: 'queue' })
        .whereNotNull('finished_at')
        .first('id');
      if (done) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return plugin;
  }

  let minute = 0;
  const user = (n: number) => `user${n}@example.com`;
  async function request(email: string, status: 'QUEUED' | 'BUFFERED') {
    const at = new Date(Date.UTC(2030, 0, 1, 0, minute++));
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: email,
        status,
        duration_code: '1M',
        dir_outcome: 'OK',
        dir_provider: 'gcp-core:hr-system',
        dir_provider_at: at,
        dir_checked_at: at,
        training_ack: true,
        queued_at: status === 'QUEUED' ? at : null,
      })
      .returning('id');
    if (status === 'QUEUED')
      await db.knex('queue_entries').insert({
        request_id: id,
        user_email: email,
        priority: 0,
        enqueued_at: at,
      });
    else
      await db.knex('buffer_entries').insert({
        request_id: id,
        user_email: email,
        stage: 'CREDENTIALS',
        created_at: at,
      });
    return Number(id);
  }
  const statuses = async () =>
    (await db.knex('license_requests').orderBy('id').select('status')).map(
      r => r.status,
    );
  const entries = () =>
    db
      .knex('queue_entries')
      .orderBy('id')
      .select('status', 'priority', 'enqueued_at', 'check_failed_at');
  const reserved = async () =>
    (await db.knex('license_requests').whereNotNull('reserved_at')).length;
  const alerts = () =>
    db.knex('gca_audit_log').where({ action: 'google.access.refused' });
  const members = async () =>
    (await groups.listMembers(GROUP)).map(m => m.email);

  it('stops at the first one, changes nothing and alerts once', async () => {
    const plugin = await live();
    for (let n = 0; n < 3; n++) await request(user(n), 'QUEUED');
    const before = await entries();
    refuse.all = forbidden();
    const run = await plugin.run('queue');
    expect(run).toMatchObject({ status: 'FAILED' });
    expect(run.error).toMatch(/memberships\.create/);
    expect(run.error).not.toContain('@');
    expect(refuse.calls).toEqual([user(0)]);
    expect(await statuses()).toEqual(['QUEUED', 'QUEUED', 'QUEUED']);
    expect(await entries()).toEqual(before);
    expect(await reserved()).toBe(0);

    refuse.calls.length = 0;
    expect(await plugin.run('queue')).toMatchObject({ status: 'FAILED' });
    // At most the head again and one other, to tell whether it is about the head.
    expect(refuse.calls).toEqual([user(0), user(1)]);
    refuse.calls.length = 0;
    expect(await plugin.run('queue')).toMatchObject({ status: 'FAILED' });
    expect(refuse.calls).toHaveLength(2);
    expect(await statuses()).toEqual(['QUEUED', 'QUEUED', 'QUEUED']);
    expect(await entries()).toEqual(before);
    expect(await alerts()).toHaveLength(1);
    expect(await db.knex('notifications')).toEqual([]);

    // Access restored: everyone is served, in order; a later refusal is alerted anew.
    refuse.all = undefined;
    refuse.calls.length = 0;
    expect(await plugin.run('queue')).toMatchObject({
      status: 'OK',
      summary: { served: 3 },
    });
    expect(refuse.calls).toEqual([0, 1, 2].map(user));
    await request(user(3), 'QUEUED');
    refuse.all = forbidden();
    await plugin.run('queue');
    expect(await alerts()).toHaveLength(2);
  });

  it.each([
    ['the group lookup', () => forbidden('groups.lookup')],
    [
      'a shadow setting of gcp-core',
      () => new GcpCoreError('CONFIG_INVALID', 'refused'),
    ],
    ['an expired credential', () => forbidden('memberships.create', 401)],
  ])('never ends a request over %s', async (_name, error) => {
    const plugin = await live();
    for (let n = 0; n < 2; n++) await request(user(n), 'QUEUED');
    refuse.all = error();
    for (let i = 0; i < 3; i++) {
      refuse.calls.length = 0;
      expect(await plugin.run('queue')).toMatchObject({ status: 'FAILED' });
      expect(refuse.calls).toEqual([user(0)]);
    }
    expect(await statuses()).toEqual(['QUEUED', 'QUEUED']);
    expect(await alerts()).toHaveLength(1);
  });

  it.each([403, 404, 401])(
    'assignment refused with HTTP %s: kept, then served with access',
    async status => {
      const plugin = await live();
      for (let n = 0; n < 2; n++) await request(user(n), 'QUEUED');
      google.refuseAssign = status;
      for (let i = 0; i < 2; i++)
        expect(await plugin.run('queue')).toMatchObject({ status: 'FAILED' });
      expect(await statuses()).toEqual(['QUEUED', 'QUEUED']);
      expect(await reserved()).toBe(0);
      expect(
        await db.knex('license_requests').whereNotNull('credentials_at'),
      ).toEqual([]);
      google.refuseAssign = undefined;
      await plugin.run('queue');
      expect(await statuses()).toEqual(['ASSIGNED', 'ASSIGNED']);
      expect(await members()).toEqual([user(0), user(1)]);
    },
  );

  /** `subscription-refresh`, once the queue run it starts is over. */
  async function refresh(plugin: Awaited<ReturnType<typeof live>>) {
    const queueRuns = async () =>
      (
        await db
          .knex('job_runs')
          .where({ job_name: 'queue' })
          .whereNotNull('finished_at')
      ).length;
    const before = await queueRuns();
    await plugin.run('subscription-refresh');
    for (let i = 0; i < 500 && (await queueRuns()) === before; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
  }

  it.each([403, 400])(
    'leaves the group alone for a licence holder the database does not know (HTTP %s)',
    async status => {
      const plugin = await live();
      google.licensed.add(ME);
      await groups.addMember(GROUP, ME);
      await request(ME, 'QUEUED');
      google.refuseFor.set(ME, status);
      await plugin.run('queue');
      expect(await members()).toEqual([ME]);
      await refresh(plugin);
      expect(await members()).toEqual([ME]);
    },
  );

  it.each(['QUEUED', 'BUFFERED'] as const)(
    'access left by a refused assignment (%s) is removed by subscription-refresh',
    async kind => {
      const plugin = await live();
      await request(ME, kind);
      google.refuseAssign = 403;
      await plugin.run(kind === 'QUEUED' ? 'queue' : 'buffer-retry');
      expect(await members()).toEqual([ME]);
      // No free seat: the queue run started by the refresh gives nothing back.
      google.licensed.add('other@example.com');
      google.seats = 1;
      await refresh(plugin);
      expect(await members()).toEqual([]);
      expect(await statuses()).toEqual([kind]);
    },
  );

  it('access left by an ended request is removed by subscription-refresh', async () => {
    const plugin = await live();
    await request(ME, 'QUEUED');
    google.refuseFor.set(ME, 400);
    await plugin.run('queue');
    expect(await statuses()).toEqual(['FAILED']);
    expect(await members()).toEqual([ME]);
    await refresh(plugin);
    expect(await members()).toEqual([]);
  });

  it('keeps everyone when the pool cannot be read', async () => {
    const plugin = await live();
    await request(ME, 'QUEUED');
    google.refusePool = 403;
    expect(await plugin.run('queue')).toMatchObject({ status: 'FAILED' });
    expect(await statuses()).toEqual(['QUEUED']);
    expect(refuse.calls).toEqual([]);
  });

  it('keeps everyone when no access token can be had', async () => {
    let broken = false;
    const plugin = await live({
      accessToken: async () => {
        if (broken)
          throw new GcpCoreError(
            'UPSTREAM_UNAVAILABLE',
            'Could not obtain a Google access token',
          );
        return 'token';
      },
    });
    await request(ME, 'QUEUED');
    broken = true;
    expect(await plugin.run('queue')).toMatchObject({ status: 'FAILED' });
    expect(await statuses()).toEqual(['QUEUED']);
    expect(await db.knex('buffer_entries')).toEqual([]);
  });

  it('ends the request of one address Google does not accept, and serves the others', async () => {
    const plugin = await live();
    await request(ME, 'QUEUED');
    await request(OTHER, 'QUEUED');
    google.refuseFor.set(ME, 400);
    expect(await plugin.run('queue')).toMatchObject({
      status: 'OK',
      summary: { served: 1, failed: 1 },
    });
    expect(await statuses()).toEqual(['FAILED', 'ASSIGNED']);
    expect(await alerts()).toEqual([]);
  });

  it.each([
    ['assignment', 403],
    ['assignment', 404],
    ['group', 403],
  ] as const)(
    'a refusal about one person (%s, %s) ends it at a later run than the first proof',
    async (where, status) => {
      const plugin = await live();
      await request(ME, 'QUEUED');
      await request(OTHER, 'QUEUED');
      if (where === 'group') refuse.for.set(ME, forbidden());
      else google.refuseFor.set(ME, status);
      expect(await plugin.run('queue')).toMatchObject({ status: 'FAILED' });
      expect(await statuses()).toEqual(['QUEUED', 'QUEUED']);
      // Someone else gets through: proof, but a role may still be propagating.
      expect(await plugin.run('queue')).toMatchObject({ status: 'OK' });
      expect(await statuses()).toEqual(['QUEUED', 'ASSIGNED']);
      await request(user(1), 'QUEUED');
      expect(await plugin.run('queue')).toMatchObject({ status: 'OK' });
      expect(await statuses()).toEqual(['FAILED', 'ASSIGNED', 'ASSIGNED']);
      expect(await alerts()).toHaveLength(1);
    },
  );

  it('several refused at the head do not hold the others for ever', async () => {
    const plugin = await live();
    for (let n = 0; n < 4; n++) {
      await request(user(n), 'QUEUED');
      refuse.for.set(user(n), forbidden());
    }
    await request(ME, 'QUEUED');
    for (let i = 0; i < 6; i++) {
      refuse.calls.length = 0;
      await plugin.run('queue');
      expect(refuse.calls.length).toBeLessThanOrEqual(7);
    }
    expect((await statuses())[4]).toBe('ASSIGNED');
  });

  it('with one seat at a time, serves the others and alerts once for the one refused', async () => {
    google.seats = 1;
    const plugin = await live();
    await request(ME, 'QUEUED');
    for (let n = 0; n < 5; n++) await request(user(n), 'QUEUED');
    google.refuseFor.set(ME, 403);
    for (let seats = 1; seats <= 5; seats++) {
      google.seats = seats;
      for (let i = 0; i < 3; i++) await plugin.run('queue');
    }
    expect(await statuses()).toEqual(['QUEUED', ...Array(5).fill('ASSIGNED')]);
    expect(await alerts()).toHaveLength(1);
  });

  it('a retry that did not make the refused call proves nothing', async () => {
    const plugin = await live();
    await request(user(0), 'BUFFERED');
    await request(user(1), 'BUFFERED');
    const late = await request(user(2), 'BUFFERED');
    // The group write of this one went through before the role was removed.
    await db
      .knex('license_requests')
      .where({ id: late })
      .update({ credentials_at: new Date() });
    google.seats = 10;
    refuse.all = forbidden();
    refuse.for.clear();
    for (let i = 0; i < 5; i++)
      expect(await plugin.run('buffer-retry')).toMatchObject({
        status: 'FAILED',
      });
    expect((await statuses()).slice(0, 2)).toEqual(['BUFFERED', 'BUFFERED']);
    expect(await alerts()).toHaveLength(1);
  });

  it('a timed-out assignment found done proves nothing about assigning', async () => {
    const plugin = await live();
    google.licensed.add(user(0));
    await request(user(0), 'BUFFERED');
    await request(user(1), 'BUFFERED');
    await request(user(2), 'BUFFERED');
    google.refuseAssign = 403;
    for (let i = 0; i < 5; i++)
      expect(await plugin.run('buffer-retry')).toMatchObject({
        status: 'FAILED',
      });
    expect((await statuses()).slice(1)).toEqual(['BUFFERED', 'BUFFERED']);
    expect(await alerts()).toHaveLength(1);
  });

  it('logs no address, whatever Google or the database answer', async () => {
    const lines: string[] = [];
    const logger = mockServices.logger.mock();
    for (const level of ['error', 'warn', 'info'] as const)
      logger[level].mockImplementation((m, meta) => {
        lines.push(`${m} ${JSON.stringify(meta ?? {})}`);
      });
    logger.child.mockReturnValue(logger);
    const plugin = await live({ logger });
    await request(ME, 'QUEUED');
    await request(OTHER, 'BUFFERED');
    refuse.for.set(
      ME,
      new GcpCoreError('UPSTREAM_ERROR', `member ${ME} is not accepted`, {
        status: 400,
      }),
    );
    refuse.for.set(
      OTHER,
      new GcpCoreError('UPSTREAM_UNAVAILABLE', `no answer for ${OTHER}`),
    );
    await db.knex('buffer_entries').update({ attempts: 100 });
    await plugin.run('buffer-retry');
    await plugin.run('queue');
    const logged = lines.join('\n');
    expect(logged).toMatch(/buffer entry abandoned: request \d+/);
    expect(logged).toMatch(/failed at CREDENTIALS: member <address>/);
    expect(logged).toContain('Write failed');
    expect(logged).not.toContain('@');
  });

  it('tells a user to wait at submission, and does not refuse the request', async () => {
    const plugin = await live();
    refuse.all = forbidden();
    const check = await plugin.post('/me/requests').send(CHECK);
    const submit = await plugin.post(
      `/me/requests/${check.body.requestId}/submit`,
    );
    expect(submit.body).toMatchObject({
      outcome: 'QUEUED',
      queuePosition: 1,
    });
    expect(submit.body.message).toMatch(/kept/);
    expect(await statuses()).toEqual(['QUEUED']);
    expect(await reserved()).toBe(0);
    expect(await alerts()).toHaveLength(1);
    expect([...google.licensed]).toEqual([]);
  });

  it('keeps buffered requests in the recovery job, without counting attempts', async () => {
    const plugin = await live();
    for (let n = 0; n < 3; n++) await request(user(n), 'BUFFERED');
    refuse.all = forbidden();
    for (let i = 0; i < 8; i++) {
      refuse.calls.length = 0;
      expect(await plugin.run('buffer-retry')).toMatchObject({
        status: 'FAILED',
      });
      expect(refuse.calls).toHaveLength(1);
    }
    expect(await statuses()).toEqual(['BUFFERED', 'BUFFERED', 'BUFFERED']);
    expect(
      await db.knex('buffer_entries').select('status', 'attempts'),
    ).toEqual(Array(3).fill({ status: 'PENDING', attempts: 0 }));
    expect(await alerts()).toHaveLength(1);

    refuse.all = undefined;
    await plugin.run('buffer-retry');
    expect(await statuses()).toEqual(['ASSIGNED', 'ASSIGNED', 'ASSIGNED']);
  });

  it('one refused buffered request does not hold the others, and ends later', async () => {
    const plugin = await live();
    await request(ME, 'BUFFERED');
    await request(OTHER, 'BUFFERED');
    refuse.for.set(ME, forbidden());
    expect(await plugin.run('buffer-retry')).toMatchObject({
      status: 'FAILED',
    });
    expect(await plugin.run('buffer-retry')).toMatchObject({ status: 'OK' });
    expect(await statuses()).toEqual(['BUFFERED', 'ASSIGNED']);
    await request(user(1), 'BUFFERED');
    expect(await plugin.run('buffer-retry')).toMatchObject({ status: 'OK' });
    expect(await statuses()).toEqual(['FAILED', 'ASSIGNED', 'ASSIGNED']);
  });

  it('two replicas alert once, and a submission meanwhile is kept', async () => {
    const first = await live();
    const second = await live();
    await request(user(0), 'QUEUED');
    await request(user(1), 'QUEUED');
    refuse.all = forbidden();
    const check = await second.post('/me/requests').send(CHECK);
    await Promise.all([
      first.run('queue'),
      second.run('queue'),
      second.post(`/me/requests/${check.body.requestId}/submit`),
    ]);
    expect(await statuses()).toEqual(['QUEUED', 'QUEUED', 'QUEUED']);
    expect(await alerts()).toHaveLength(1);
    expect(await db.knex('license_assignments')).toEqual([]);
    expect([...google.licensed]).toEqual([]);
    expect(await db.knex('subscriptions').where({ id: ORDER })).toHaveLength(1);
  });

  /** `ME` refused for itself (the group write), then skipped while the others are served. */
  async function onePersonRefused(plugin: Awaited<ReturnType<typeof live>>) {
    await request(ME, 'QUEUED');
    refuse.for.set(ME, forbidden());
    await plugin.run('queue');
    await request(OTHER, 'QUEUED');
    await db
      .knex('queue_entries')
      .where({ user_email: OTHER })
      .update({ priority: 1 });
    await plugin.run('queue');
    expect(await statuses()).toEqual(['QUEUED', 'ASSIGNED']);
    expect(await alerts()).toHaveLength(1);
    refuse.for.clear();
  }

  it.each([
    [
      'no access token',
      (broken: { token: boolean }) => (broken.token = true),
      'no Google access token',
    ],
    [
      'HTTP 401 on the group',
      () => (refuse.all = forbidden('memberships.create', 401)),
      'memberships.create: FORBIDDEN (HTTP 401)',
    ],
    [
      'a refused read of the pool',
      () => (google.refusePool = 403),
      'orders.getLicensePool: HTTP 403',
    ],
    [
      'a refused group lookup',
      () => (refuse.all = forbidden('groups.lookup')),
      'groups.lookup: FORBIDDEN (HTTP 403)',
    ],
    [
      'another refused call, which may be about one person',
      () => (google.refuseAssign = 403),
      'licensePool.assign: HTTP 403',
    ],
  ])(
    'alerts a new failure on a request already reported (%s)',
    async (_name, breaks, cause) => {
      const broken = { token: false };
      const plugin = await live({
        accessToken: async () => {
          if (broken.token) throw new Error('metadata server unreachable');
          return 'token';
        },
      });
      await onePersonRefused(plugin);
      breaks(broken);
      for (let i = 0; i < 3; i++)
        expect(await plugin.run('queue')).toMatchObject({ status: 'FAILED' });
      expect((await alerts()).map(a => a.target)).toEqual([
        'memberships.create: FORBIDDEN (HTTP 403)',
        cause,
      ]);
    },
  );

  it('alerts a certain refusal again after a recovery, also on the same request', async () => {
    const plugin = await live();
    await request(ME, 'QUEUED');
    refuse.for.set(ME, forbidden('groups.lookup'));
    await plugin.run('queue');
    await request(OTHER, 'QUEUED');
    await db
      .knex('queue_entries')
      .where({ user_email: OTHER })
      .update({ priority: 1 });
    await plugin.run('queue');
    expect(await statuses()).toEqual(['QUEUED', 'ASSIGNED']);
    expect(await alerts()).toHaveLength(2);
  });

  it('a retry whose group step had passed before proves the access works', async () => {
    const plugin = await live();
    const id = await request(user(0), 'BUFFERED');
    await db
      .knex('license_requests')
      .where({ id })
      .update({ credentials_at: new Date() });
    await db.knex('access_refusals').insert({ cause: 'an earlier refusal' });
    await plugin.run('buffer-retry');
    expect(await statuses()).toEqual(['ASSIGNED']);
    expect(await db.knex('access_refusals')).toEqual([]);
  });

  it('ends a refused request only when a run after the first proof proves it again', async () => {
    const plugin = await live();
    await request(ME, 'QUEUED');
    google.refuseFor.set(ME, 403);
    await plugin.run('queue');
    // Someone ahead gets through before the refused one is tried again: a first proof only.
    for (const email of [OTHER, user(1)]) {
      await request(email, 'QUEUED');
      await db
        .knex('queue_entries')
        .where({ user_email: email })
        .update({ priority: 1 });
      await plugin.run('queue');
      expect((await statuses())[0]).toBe(email === OTHER ? 'QUEUED' : 'FAILED');
    }
  });

  it('tries first somebody never proven refused for themselves', async () => {
    const plugin = await live();
    await request(user(0), 'QUEUED');
    const proven = await request(user(1), 'QUEUED');
    await request(user(2), 'QUEUED');
    const now = new Date();
    await db
      .knex('queue_entries')
      .whereNot({ request_id: proven })
      .whereNot({ user_email: user(2) })
      .update({ write_refused_at: now });
    await db
      .knex('queue_entries')
      .where({ request_id: proven })
      .update({ refusal_proven_at: now });
    for (const n of [0, 1]) google.refuseFor.set(user(n), 403);
    await plugin.run('queue');
    expect((await statuses())[2]).toBe('ASSIGNED');
  });
});
