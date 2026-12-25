// Requests checked before the plugin went live: one start in shadow mode, then a live start on the same database.
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  CHECK,
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ME,
  OTHER,
  StartOptions,
  startPlugin,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

describeWithDatabase('shadow then live on one database (PostgreSQL 16)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.drop();
  });

  function world() {
    const google = fakeGoogle();
    const directory = fakeDirectory();
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const start = (opts: Omit<StartOptions, 'knex'>) =>
      startPlugin({ knex: db.knex, ...opts }, { directory, groups });
    const shadow = () => start({ shadow: true, directory: 'simulated' });
    const live = async () => {
      const plugin = await start({});
      await db
        .knex('allowed_eligibility_codes')
        .insert({ code: 'eng1', added_by: 'system:test' })
        .onConflict('code')
        .ignore();
      return plugin;
    };
    return {
      google: google,
      directory: directory.state,
      groups,
      start,
      shadow,
      live,
    };
  }

  const checkAndSubmit = async (
    plugin: Awaited<ReturnType<typeof startPlugin>>,
    email = ME,
  ) => {
    const check = await plugin.post('/me/requests', email).send(CHECK);
    expect(check.body).toMatchObject({ outcome: 'DRAFT' });
    const id = check.body.requestId as number;
    const submit = await plugin.post(`/me/requests/${id}/submit`, email);
    return { id, outcome: submit.body.outcome as string };
  };
  const requestRow = (id: number) =>
    db.knex('license_requests').where({ id }).first();
  const nothingGranted = async (w: ReturnType<typeof world>) => {
    expect([...w.google.licensed]).toEqual([]);
    expect(await w.groups.isMember(GROUP, ME)).toBe(false);
    expect(await db.knex('license_assignments')).toEqual([]);
  };

  it('DRAFT: submit asks for a new check, then follows the directory', async () => {
    const w = world();
    const before = await w.shadow();
    const check = await before.post('/me/requests').send(CHECK);
    expect(check.body).toMatchObject({ outcome: 'DRAFT' });
    await before.stop();

    const after = await w.live();
    w.directory.noCode.add(ME);
    const id = check.body.requestId as number;
    const status = await after.get('/me/status');
    expect(status.body.request).toMatchObject({ id, dirValidUntil: null });
    const submit = await after.post(`/me/requests/${id}/submit`);
    expect(submit.status).toBe(409);
    expect(submit.body.error.message).toContain('please validate again');
    await nothingGranted(w);
    const again = await after.post('/me/requests').send(CHECK);
    expect(again.body).toMatchObject({ outcome: 'DIRECTORY_KO' });

    w.directory.noCode.clear();
    await after.run('subscription-refresh');
    const { outcome } = await checkAndSubmit(after);
    expect(outcome).toBe('ASSIGNED');
    await after.stop();
  });

  /** A request left waiting by the shadow start: no current order yet. */
  const queuedInShadow = async (w: ReturnType<typeof world>) => {
    const before = await w.shadow();
    const jane = await checkAndSubmit(before);
    const john = await checkAndSubmit(before, OTHER);
    expect([jane.outcome, john.outcome]).toEqual(['QUEUED', 'QUEUED']);
    await before.stop();
    return { jane: jane.id, john: john.id };
  };
  /** The same, buffered: Google stops answering during the submission. */
  const bufferedInShadow = async (w: ReturnType<typeof world>) => {
    const before = await w.shadow();
    await before.run('subscription-refresh');
    const check = await before.post('/me/requests').send(CHECK);
    w.google.down = true;
    const submit = await before.post(
      `/me/requests/${check.body.requestId}/submit`,
    );
    expect(submit.body).toMatchObject({ outcome: 'BUFFERED' });
    w.google.down = false;
    await before.stop();
    return check.body.requestId as number;
  };

  it('QUEUED: refused by the directory, closed with its reason and told', async () => {
    const w = world();
    const { jane, john } = await queuedInShadow(w);
    const after = await w.live();
    w.directory.noCode.add(ME);
    await after.run('subscription-refresh');
    await after.run('queue');
    expect(await requestRow(jane)).toMatchObject({
      status: 'DIRECTORY_KO',
      dir_reason_code: 'CODE_MISSING',
    });
    expect((await requestRow(john)).status).toBe('ASSIGNED');
    expect([...w.google.licensed]).toEqual([OTHER]);
    expect(await w.groups.isMember(GROUP, ME)).toBe(false);
    expect(
      await db.knex('queue_entries').where({ request_id: jane }).first(),
    ).toMatchObject({ status: 'CANCELLED' });
    expect(
      await db
        .knex('notifications')
        .where({ event_type: 'requestRejected', recipient: ME }),
    ).toHaveLength(1);
    await after.stop();
  });

  it('QUEUED: an eligible user keeps the place through a directory outage and is served first', async () => {
    const w = world();
    const { jane, john } = await queuedInShadow(w);
    const place = () =>
      db
        .knex('queue_entries')
        .where({ request_id: jane })
        .first('status', 'priority', 'enqueued_at');
    const held = await place();
    const after = await w.live();
    w.google.seats = 1;
    w.directory.down = true;
    await after.run('subscription-refresh');
    await after.run('queue');
    expect(await place()).toEqual(held);
    expect((await requestRow(jane)).status).toBe('QUEUED');
    expect((await requestRow(john)).status).toBe('QUEUED');
    await nothingGranted(w);

    w.directory.down = false;
    await after.run('queue');
    expect((await requestRow(jane)).status).toBe('ASSIGNED');
    expect((await requestRow(john)).status).toBe('QUEUED');
    expect([...w.google.licensed]).toEqual([ME]);
    await after.stop();
  });

  it('QUEUED: an account without a status keeps its place and is passed over', async () => {
    const w = world();
    const { jane, john } = await queuedInShadow(w);
    const after = await w.live();
    w.directory.noStatus.add(ME);
    await after.run('subscription-refresh');
    await after.run('queue');
    expect((await requestRow(jane)).status).toBe('QUEUED');
    expect((await requestRow(john)).status).toBe('ASSIGNED');
    await after.stop();
  });

  it('QUEUED: a request an administrator approved is served once the directory still has the account', async () => {
    const w = world();
    const { jane } = await queuedInShadow(w);
    await db
      .knex('license_requests')
      .where({ id: jane })
      .update({ decision: 'APPROVED', decision_by: 'admin@example.com' });
    const after = await w.live();
    w.directory.noCode.add(ME);
    await after.run('subscription-refresh');
    await after.run('queue');
    // Its code is not judged again; the account is looked up (operator decision of 2026-12-25).
    expect((await requestRow(jane)).status).toBe('ASSIGNED');
    expect(w.directory.lookups).toContain(ME);
    await after.stop();
  });

  it('BUFFERED: refused by the directory, never assigned', async () => {
    const w = world();
    const id = await bufferedInShadow(w);
    const after = await w.live();
    w.directory.noCode.add(ME);
    await after.run('buffer-retry');
    expect(await requestRow(id)).toMatchObject({
      status: 'DIRECTORY_KO',
      reserved_at: null,
    });
    expect(
      await db.knex('buffer_entries').where({ request_id: id }).first(),
    ).toMatchObject({ status: 'ABANDONED' });
    await nothingGranted(w);
    await after.stop();
  });

  it('BUFFERED: kept through a directory outage, then assigned on a new check', async () => {
    const w = world();
    const id = await bufferedInShadow(w);
    const after = await w.live();
    w.directory.down = true;
    await after.run('buffer-retry');
    expect((await requestRow(id)).status).toBe('BUFFERED');
    expect(
      await db.knex('buffer_entries').where({ request_id: id }).first(),
    ).toMatchObject({ status: 'PENDING', attempts: 0 });
    await nothingGranted(w);
    w.directory.down = false;
    await after.run('buffer-retry');
    expect(await requestRow(id)).toMatchObject({
      status: 'ASSIGNED',
      dir_provider: 'gcp-core:hr-system',
    });
    await after.stop();
  });

  it('a request without a recorded directory is checked again', async () => {
    const w = world();
    const after = await w.live();
    await after.run('subscription-refresh');
    const check = await after.post('/me/requests').send(CHECK);
    await db.knex('license_requests').update({ dir_provider: null });
    const submit = await after.post(
      `/me/requests/${check.body.requestId}/submit`,
    );
    expect(submit.status).toBe(409);
    await nothingGranted(w);
    await after.stop();
  });

  it('never keeps an order of the simulator current once Google is real', async () => {
    const w = world();
    await (await w.start({ shadow: true })).stop();
    const simulated = 'billingAccounts/BA/orders/simulated-gca-1';
    await db.knex('subscriptions').insert({
      id: simulated,
      state: 'ACTIVE',
      is_current: true,
      seats_total: 10,
    });
    const after = await w.live();
    expect(
      await db.knex('subscriptions').where({ id: simulated }).first(),
    ).toMatchObject({ is_current: false, state: 'INACTIVE' });
    // No current order until the first refresh: the request waits, it does not fail.
    expect((await checkAndSubmit(after)).outcome).toBe('QUEUED');
    await after.stop();
  });
});
