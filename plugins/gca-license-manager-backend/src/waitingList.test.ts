// Re-checking waiting requests, through the started plugin: one request that cannot be checked never holds the list.
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { GcaEligibilityRule } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import {
  answered,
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

describeWithDatabase('re-check of waiting requests (PostgreSQL 16)', () => {
  let db: TestDatabase;
  let google: ReturnType<typeof fakeGoogle>;
  let directory: ReturnType<typeof fakeDirectory>;
  let plugins: Array<Awaited<ReturnType<typeof startPlugin>>>;

  beforeEach(async () => {
    db = await createTestDatabase();
    google = fakeGoogle();
    directory = fakeDirectory();
    plugins = [];
  });
  afterEach(async () => {
    for (const p of plugins) await p.stop();
    jest.restoreAllMocks();
    await db.drop();
  });

  const addCode = () =>
    db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'system:test' })
      .onConflict('code')
      .ignore();

  /** The refresh starts a queue run in the background: it must be over before the test fills the list. */
  async function queueKickDone() {
    for (let i = 0; i < 500; i++) {
      const done = await db
        .knex('job_runs')
        .where({ job_name: 'queue' })
        .whereNotNull('finished_at')
        .first('id');
      if (done) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('the queue run started by the refresh never ended');
  }

  async function live(
    opts: Omit<StartOptions, 'knex'> & { codes?: boolean } = {},
  ) {
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const plugin = await startPlugin(
      { knex: db.knex, ...opts },
      { directory, groups },
    );
    plugins.push(plugin);
    if (opts.codes !== false) await addCode();
    await plugin.run('subscription-refresh');
    await queueKickDone();
    return plugin;
  }
  /** A request waiting since before the live start: no directory is recorded for its check. */
  let minute = 0;
  async function waiting(
    email: string,
    opts: { real?: boolean; row?: Record<string, unknown> } = {},
  ) {
    const enqueued = new Date(Date.UTC(2030, 0, 1, 0, minute++));
    const checked = opts.real
      ? {
          dir_provider: 'gcp-core:hr-system',
          dir_provider_at: enqueued,
          dir_checked_at: enqueued,
        }
      : {};
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: email,
        status: 'QUEUED',
        duration_code: '1M',
        dir_outcome: 'OK',
        training_ack: true,
        queued_at: enqueued,
        ...checked,
        ...opts.row,
      })
      .returning('id');
    await db.knex('queue_entries').insert({
      request_id: id,
      user_email: email,
      priority: 0,
      enqueued_at: enqueued,
    });
    return Number(id);
  }
  const status = async (id: number) =>
    (await db.knex('license_requests').where({ id }).first()).status as string;
  const entry = (id: number) =>
    db
      .knex('queue_entries')
      .where({ request_id: id })
      .first('status', 'priority', 'enqueued_at', 'check_failed_at');
  const holder = () =>
    db.knex('license_assignments').insert({
      user_email: 'holder@example.com',
      subscription_id: ORDER,
      source: 'AUTO',
      duration_code: '1M',
      assigned_at: new Date(),
      expires_at: new Date(Date.now() + 86_400_000),
    });
  const user = (n: number) => `user${n}@example.com`;

  it('passes over an account whose lookup always errors, and serves it once it answers', async () => {
    const plugin = await live();
    const jane = await waiting(ME);
    const john = await waiting(OTHER);
    directory.state.broken.add(ME);
    const held = await entry(jane);
    const run = await plugin.run('queue');
    expect(run).toMatchObject({
      status: 'OK',
      summary: { served: 1, checkFailed: [jane] },
    });
    expect(JSON.stringify(run)).not.toContain('@');
    expect(await status(john)).toBe('ASSIGNED');
    expect(await status(jane)).toBe('QUEUED');
    expect(await entry(jane)).toEqual({
      ...held,
      check_failed_at: expect.any(Date),
    });
    const [row] = await db
      .knex('job_runs')
      .where({ job_name: 'queue' })
      .orderBy('id', 'desc')
      .limit(1);
    expect(row.summary_json).toMatchObject({ checkFailed: [jane] });

    directory.state.broken.clear();
    expect(await plugin.run('queue')).toMatchObject({
      summary: { served: 1 },
    });
    expect(await status(jane)).toBe('ASSIGNED');
    expect((await entry(jane)).check_failed_at).toBeNull();
  });

  it('lets a new request pass the one that cannot be checked', async () => {
    const plugin = await live();
    await holder();
    const jane = await waiting(ME);
    directory.state.broken.add(ME);
    await plugin.run('queue');
    expect((await entry(jane)).check_failed_at).not.toBeNull();

    const check = await plugin.post('/me/requests', OTHER).send(CHECK);
    answered(check);
    const submit = await plugin.post(
      `/me/requests/${check.body.requestId}/submit`,
      OTHER,
    );
    expect(submit.body).toMatchObject({ outcome: 'ASSIGNED' });
  });

  it('with nobody else to ask, serves a new request at the next run', async () => {
    const plugin = await live();
    const jane = await waiting(ME);
    directory.state.broken.add(ME);
    const check = await plugin.post('/me/requests', OTHER).send(CHECK);
    answered(check);
    const submit = await plugin.post(
      `/me/requests/${check.body.requestId}/submit`,
      OTHER,
    );
    expect(submit.body).toMatchObject({ outcome: 'QUEUED' });
    await plugin.run('queue');
    expect(await status(check.body.requestId)).toBe('ASSIGNED');
    expect(await status(jane)).toBe('QUEUED');
    expect((await entry(jane)).check_failed_at).not.toBeNull();
  });

  it('changes nothing when the directory answers for nobody, with a bounded number of lookups', async () => {
    const plugin = await live();
    await holder();
    const ids = [await waiting(ME), await waiting(OTHER)];
    for (let n = 0; n < 6; n++) ids.push(await waiting(user(n)));
    for (let n = 6; n < 12; n++)
      ids.push(await waiting(user(n), { real: true }));
    const before = await Promise.all(ids.map(entry));
    directory.state.down = true;
    expect(await plugin.run('queue')).toMatchObject({
      status: 'OK',
      summary: { served: 0 },
    });
    // Five at the head, then five others asked.
    expect(directory.state.lookups.length).toBeLessThanOrEqual(10);
    expect(await Promise.all(ids.map(entry))).toEqual(before);
    expect([...google.licensed]).toEqual([]);
  });

  it('a check still valid does not pass the head during an outage', async () => {
    const plugin = await live();
    const jane = await waiting(ME);
    const john = await waiting(OTHER, { real: true });
    directory.state.down = true;
    await plugin.run('queue');
    expect([await status(jane), await status(john)]).toEqual([
      'QUEUED',
      'QUEUED',
    ]);
  });

  it('a check still valid passes a broken account, after asking the directory', async () => {
    const plugin = await live();
    const jane = await waiting(ME);
    const john = await waiting(OTHER, { real: true });
    directory.state.broken.add(ME);
    await plugin.run('queue');
    expect([await status(jane), await status(john)]).toEqual([
      'QUEUED',
      'ASSIGNED',
    ]);
    expect(directory.state.lookups).toContain(OTHER);
  });

  it('asks other people at each run, so that failing accounts do not hide one who answers', async () => {
    const plugin = await live();
    for (let n = 0; n < 8; n++) {
      const email = `holder${n}@example.com`;
      await db.knex('license_assignments').insert({
        user_email: email,
        subscription_id: ORDER,
        source: 'AUTO',
        duration_code: '1M',
        assigned_at: new Date(Date.UTC(2030, 0, 8 - n)),
        expires_at: new Date(Date.UTC(2031, 0, 1)),
      });
      // The one assigned first answers; it is asked last.
      if (n < 7) directory.state.broken.add(email);
    }
    const ids: number[] = [];
    for (let n = 0; n < 3; n++) {
      ids.push(await waiting(user(n)));
      directory.state.broken.add(user(n));
    }
    for (let i = 0; i < 3; i++) await plugin.run('queue');
    for (const id of ids)
      expect((await entry(id)).check_failed_at).not.toBeNull();
  });

  it.each([true, false])(
    'many broken accounts at the head do not hold the next one (a holder to ask: %s)',
    async withHolder => {
      google.seats = 20;
      const plugin = await live();
      if (withHolder) await holder();
      for (let n = 0; n < 7; n++) {
        await waiting(user(n));
        directory.state.broken.add(user(n));
      }
      const jane = await waiting(ME);
      await plugin.run('queue');
      expect(await status(jane)).toBe('ASSIGNED');
    },
  );

  it('retries every recorded one while the directory answers, five when it does not', async () => {
    google.seats = 20;
    const plugin = await live();
    const ids: number[] = [];
    for (let n = 0; n < 8; n++) {
      ids.push(await waiting(user(n)));
      directory.state.broken.add(user(n));
    }
    await waiting(ME);
    await plugin.run('queue');

    directory.state.down = true;
    directory.state.lookups.length = 0;
    await plugin.run('queue');
    // Five retries, then one question about the holder: nothing answers.
    expect(directory.state.lookups.length).toBe(6);

    directory.state.down = false;
    directory.state.broken.delete(user(7));
    await plugin.run('queue');
    expect(await status(ids[7])).toBe('ASSIGNED');
  });

  it('passes over a request on which an adopter rule throws', async () => {
    const rule: GcaEligibilityRule = {
      id: 'test-rule',
      order: 1,
      async evaluate({ email }) {
        if (email === ME) throw new Error(`no record of ${email}`);
        return { eligible: true };
      },
    };
    const plugin = await live({ rules: [rule] });
    const jane = await waiting(ME);
    const john = await waiting(OTHER);
    const run = await plugin.run('queue');
    expect(run).toMatchObject({
      status: 'OK',
      summary: { served: 1, checkFailed: [jane] },
    });
    expect(await status(john)).toBe('ASSIGNED');
    expect(await status(jane)).toBe('QUEUED');
  });

  it('keeps waiting requests while no eligibility code is allowed', async () => {
    const plugin = await live({ codes: false });
    // A code of the simulator never counts on a live plugin.
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'sim0001', added_by: 'system:simulator' });
    const jane = await waiting(ME);
    const [{ id: john }] = await db
      .knex('license_requests')
      .insert({
        user_email: OTHER,
        status: 'BUFFERED',
        duration_code: '1M',
        dir_outcome: 'OK',
        training_ack: true,
      })
      .returning('id');
    await db
      .knex('buffer_entries')
      .insert({ request_id: john, user_email: OTHER, stage: 'LICENSE' });
    expect(await plugin.run('queue')).toMatchObject({
      summary: { keptNoEligibilityCode: 1 },
    });
    expect(await plugin.run('buffer-retry')).toMatchObject({
      summary: { keptNoEligibilityCode: 1 },
    });
    expect([await status(jane), await status(Number(john))]).toEqual([
      'QUEUED',
      'BUFFERED',
    ]);
    expect((await entry(jane)).status).toBe('WAITING');
    expect(await db.knex('notifications')).toEqual([]);

    await addCode();
    await plugin.run('buffer-retry');
    await plugin.run('queue');
    expect([await status(jane), await status(Number(john))]).toEqual([
      'ASSIGNED',
      'ASSIGNED',
    ]);
  });

  it('a check overwritten by a replica that does not record the directory is not trusted', async () => {
    const plugin = await live();
    directory.state.noCode.add(ME);
    const check = await plugin.post('/me/requests').send(CHECK);
    answered(check);
    expect(check.body).toMatchObject({ outcome: 'DIRECTORY_KO' });
    // What the previous version writes on a new check: everything but the directory that answered.
    await db.knex('license_requests').update({
      status: 'DRAFT',
      dir_outcome: 'OK',
      dir_checked_at: new Date(),
    });
    const submit = await plugin.post(
      `/me/requests/${check.body.requestId}/submit`,
    );
    expect(submit.status).toBe(409);
    expect([...google.licensed]).toEqual([]);
  });

  it('counts the training as attested for a holder moved to a new order', async () => {
    const plugin = await live({ training: true });
    const jane = await waiting(ME, {
      row: { origin: 'MIGRATION', training_ack: false },
    });
    await plugin.run('queue');
    expect(await status(jane)).toBe('ASSIGNED');
  });

  it('leaves alone a request another worker is processing', async () => {
    const plugin = await live();
    directory.state.noCode.add(ME);
    const jane = await waiting(ME, {
      row: { processing_until: new Date(Date.now() + 60_000) },
    });
    await plugin.run('queue');
    expect(await status(jane)).toBe('QUEUED');
    expect((await entry(jane)).status).toBe('WAITING');
  });

  it('checks again a request validated by the simulated directory of gcp-core', async () => {
    directory = fakeDirectory('simulated');
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const before = await startPlugin(
      { knex: db.knex, shadow: true, directory: 'gcp-core' },
      { directory, groups },
    );
    plugins.push(before);
    await addCode();
    const check = await before.post('/me/requests').send(CHECK);
    answered(check);
    const submit = await before.post(
      `/me/requests/${check.body.requestId}/submit`,
    );
    expect(submit.body).toMatchObject({ outcome: 'QUEUED' });
    await before.stop();
    plugins.splice(plugins.indexOf(before), 1);

    directory = fakeDirectory();
    directory.state.noCode.add(ME);
    const after = await live();
    await after.run('queue');
    expect(await status(check.body.requestId)).toBe('DIRECTORY_KO');
    expect([...google.licensed]).toEqual([]);
  });
});
