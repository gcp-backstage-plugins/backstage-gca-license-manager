// Who may escalate (docs/DECISIONS.md › approvals.inactive-account), through the started plugin, live.
import { startWithEscalations } from './__testUtils__/escalations';
import { CHECK, OTHER, StartOptions } from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const ESCALATION = {
  orgUnit: 'Unit A',
  project: 'Project B',
  reason: 'I need it for a migration project',
};
type Plugin = Awaited<ReturnType<typeof startWithEscalations>>;

describeWithDatabase('escalation of a person who left (PostgreSQL 16)', () => {
  let db: TestDatabase;
  const started: { stop(): Promise<void> }[] = [];
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    for (const plugin of started.splice(0)) await plugin.stop();
    jest.restoreAllMocks();
    await db.drop();
  });

  async function start(
    options: Partial<StartOptions> & { directoryId?: string } = {},
  ) {
    const plugin = await startWithEscalations(db.knex, options);
    started.push(plugin);
    return plugin;
  }
  const check = async (plugin: Plugin) =>
    (await plugin.post('/me/requests', OTHER).send(CHECK)).body;
  const shown = async (plugin: Plugin) =>
    (await plugin.get('/me/status', OTHER)).body.request;
  const escalate = (plugin: Plugin, id: number) =>
    plugin.post(`/me/requests/${id}/escalate`, OTHER).send(ESCALATION);
  const row = (id: number) => db.knex('license_requests').where({ id }).first();

  const gone = (p: Plugin) => p.directory.gone.add(OTHER);
  const inactive = (p: Plugin) => p.directory.inactive.add(OTHER);
  /** Inactive and external by the directory's flag: the external rule speaks first. */
  const inactiveExternal = (p: Plugin) => {
    inactive(p);
    p.directory.attributes = { isExternal: 'true' };
  };

  it.each([
    ['not found', gone],
    ['inactive', inactive],
    ['inactive and external', inactiveExternal],
  ])('refuses it for a person %s, and alerts nobody', async (_name, change) => {
    const plugin = await start();
    change(plugin);
    const res = await check(plugin);
    expect(res.outcome).toBe('DIRECTORY_KO');
    expect(res.message).not.toMatch(/can escalate/);
    expect(await shown(plugin)).toMatchObject({ canEscalate: false });

    const refused = await escalate(plugin, res.requestId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/directory record corrected/);
    await plugin.settled();
    expect(await row(res.requestId)).toMatchObject({
      status: 'DIRECTORY_KO',
      escalated_at: null,
    });
    expect(plugin.state.sent).toEqual([]);
    expect(await db.knex('notification_outbox')).toEqual([]);
  });

  it('offers it again once the record is corrected and checked', async () => {
    const plugin = await start();
    inactive(plugin);
    await check(plugin);
    plugin.directory.inactive.clear();
    plugin.directory.noCode.add(OTHER);
    const res = await check(plugin);
    expect(await shown(plugin)).toMatchObject({ canEscalate: true });
    expect((await escalate(plugin, res.requestId)).body).toMatchObject({
      outcome: 'PENDING_ADMIN',
    });
    expect(await shown(plugin)).toMatchObject({ canEscalate: false });
  });

  it.each([
    ['not found in a catalog', 'catalog', gone],
    ['without a code', undefined, (p: Plugin) => p.directory.noCode.add(OTHER)],
  ])('lets a person %s escalate', async (_name, directoryId, change) => {
    const plugin = await start({ directoryId });
    change(plugin);
    const res = await check(plugin);
    expect(await shown(plugin)).toMatchObject({ canEscalate: true });
    expect((await escalate(plugin, res.requestId)).status).toBe(200);
  });

  it('never reads an outage or a missing status as inactive', async () => {
    const plugin = await start();
    plugin.directory.noStatus.add(OTHER);
    expect(await check(plugin)).toMatchObject({
      outcome: 'DIRECTORY_UNAVAILABLE',
    });
    plugin.directory.noStatus.clear();
    plugin.directory.noCode.add(OTHER);
    const res = await check(plugin);
    plugin.directory.down = true;
    await check(plugin);
    // Back to a draft: nothing to escalate, and nothing said about the person.
    expect(await shown(plugin)).toMatchObject({
      status: 'DRAFT',
      canEscalate: false,
    });
    expect((await escalate(plugin, res.requestId)).body.error.message).toBe(
      'This request cannot be escalated anymore.',
    );
  });
});

describeWithDatabase('external since the request (PostgreSQL 16)', () => {
  let db: TestDatabase;
  const started: { stop(): Promise<void> }[] = [];
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    for (const plugin of started.splice(0)) await plugin.stop();
    jest.restoreAllMocks();
    await db.drop();
  });

  async function start(options: Partial<StartOptions> = {}) {
    const plugin = await startWithEscalations(db.knex, options);
    started.push(plugin);
    return plugin;
  }
  const detail = async (plugin: Plugin, id: number) =>
    (await plugin.get(`/admin/approvals/${id}`)).body;
  const restart = async (options: Partial<StartOptions>) => {
    await started.pop()!.stop();
    return start(options);
  };
  const acknowledged = { acknowledgeExternal: true };

  it('shows it on the request, and takes an acknowledgement from whoever approves', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    expect(await detail(plugin, id)).toMatchObject({
      externalSinceRequest: false,
    });
    plugin.directory.attributes = { isExternal: 'true' };
    expect(await detail(plugin, id)).toMatchObject({
      externalSinceRequest: true,
    });
    for (const who of [undefined, OTHER, undefined]) {
      const res = await plugin.approve(id, {}, who);
      expect(res.status).toBe(409);
      expect(res.body.error.details).toEqual({
        reason: 'external-since-request',
      });
    }
    const res = await plugin.approve(id, acknowledged);
    expect(res.body).toMatchObject({
      outcome: 'ASSIGNED',
      externalSinceRequest: null,
    });
    const [audit] = await db
      .knex('gca_audit_log')
      .where({ action: 'request.approve' });
    expect(audit.details_json).toMatchObject({ externalAcknowledged: true });
  });

  it('counts an address pattern set since, and still refuses a departure', async () => {
    const first = await start();
    const id = await first.escalate();
    const plugin = await restart({
      policy: { accounts: { externalEmailSuffix: 'roe' } },
    });
    expect(await detail(plugin, id)).toMatchObject({
      externalSinceRequest: true,
    });
    expect((await plugin.approve(id)).status).toBe(409);
    plugin.directory.inactive.add(OTHER);
    const res = await plugin.approve(id, acknowledged);
    expect(res.body.error.message).toMatch(/not active/);
  });

  it('asks nothing of who was external already', async () => {
    const plugin = await start();
    plugin.directory.attributes = { isExternal: 'true' };
    const id = await plugin.escalate();
    expect(await detail(plugin, id)).toMatchObject({
      externalSinceRequest: false,
    });
    expect((await plugin.approve(id)).status).toBe(200);
  });

  it('says it cannot tell while the directory is unavailable', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    plugin.directory.down = true;
    const res = await plugin.get(`/admin/approvals/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.externalSinceRequest).toBeNull();
  });
});
