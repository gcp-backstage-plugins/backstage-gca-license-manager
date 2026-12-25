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

  const onLeave = (p: Plugin) =>
    p.directory.attributesOf.set(OTHER, { status: 'ON_LEAVE' });
  const external = {
    policy: { accounts: { externalEmailSuffix: 'roe' } },
  };
  const approvedAudit = async () =>
    (await db.knex('gca_audit_log').where({ action: 'request.approve' }))[0];
  const restart = async (options: Parameters<typeof start>[0]) => {
    await started.pop()!.stop();
    return start(options);
  };

  describe('an external address, always looked up', () => {
    it.each([
      ['not found', gone],
      ['inactive', inactive],
    ])('is blocked like anybody else when %s', async (_name, change) => {
      const plugin = await start(external);
      change(plugin);
      const res = await check(plugin);
      expect(res.message).toMatch(/directory record corrected/);
      expect(res.message).not.toMatch(/can escalate/);
      expect(await shown(plugin)).toMatchObject({ canEscalate: false });
      expect((await escalate(plugin, res.requestId)).status).toBe(409);
      await plugin.settled();
      expect(plugin.state.sent).toEqual([]);
    });

    it('is never approved automatically when active: an administrator decides', async () => {
      const plugin = await start(external);
      const res = await check(plugin);
      expect(res).toMatchObject({ outcome: 'DIRECTORY_KO' });
      expect(plugin.directory.lookups).toContain(OTHER);
      expect(await shown(plugin)).toMatchObject({
        dirReasonCode: 'EXTERNAL_ACCOUNT',
        canEscalate: true,
      });
      expect((await escalate(plugin, res.requestId)).status).toBe(200);
      expect((await plugin.approve(res.requestId)).status).toBe(200);
      expect(await approvedAudit()).toMatchObject({
        details_json: { directory: 'active' },
      });
    });

    it('waits out an outage, never reading it as absent', async () => {
      const plugin = await start(external);
      plugin.directory.down = true;
      expect(await check(plugin)).toMatchObject({
        outcome: 'DIRECTORY_UNAVAILABLE',
      });
      expect(await shown(plugin)).toMatchObject({ canEscalate: false });
    });

    it('is not approved once the directory lost it', async () => {
      const plugin = await start(external);
      const { requestId } = await check(plugin);
      await escalate(plugin, requestId);
      gone(plugin);
      const res = await plugin.approve(requestId);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/does not know this account/);
    });

    it('is not blocked by its absence from a catalog', async () => {
      const plugin = await start({ ...external, directoryId: 'catalog' });
      gone(plugin);
      const { requestId } = await check(plugin);
      expect(await shown(plugin)).toMatchObject({
        dirReasonCode: 'EXTERNAL_ACCOUNT',
        canEscalate: true,
      });
      expect((await escalate(plugin, requestId)).status).toBe(200);
      expect((await plugin.approve(requestId)).status).toBe(200);
    });
  });

  describe('a status that is not allowed, such as a leave', () => {
    it.each([
      ['a real directory', undefined, 'ON_LEAVE'],
      ['a catalog', 'catalog', 'ON_LEAVE'],
      ['a catalog, whatever the status says', 'catalog', 'INACTIVE'],
    ])(
      'is no departure in %s: escalation, then approval',
      async (_name, directoryId, status) => {
        const plugin = await start({ directoryId });
        plugin.directory.attributesOf.set(OTHER, { status });
        const res = await check(plugin);
        expect(res.outcome).toBe('DIRECTORY_KO');
        expect(res.message).toContain(status);
        expect(res.message).toMatch(/can escalate/);
        expect(res.message).not.toMatch(/record corrected/);
        expect(await shown(plugin)).toMatchObject({ canEscalate: true });
        expect((await escalate(plugin, res.requestId)).status).toBe(200);
        const detail = await plugin.get(`/admin/approvals/${res.requestId}`);
        expect(detail.body.directory).toMatchObject({
          status,
          reason: expect.stringMatching(/administrator/),
        });
        expect((await plugin.approve(res.requestId)).status).toBe(200);
        expect(await approvedAudit()).toMatchObject({
          details_json: { directory: 'status-not-allowed' },
        });
      },
    );

    it('is said to be a departure only when the source says inactive', async () => {
      const plugin = await start();
      onLeave(plugin);
      inactive(plugin);
      const res = await check(plugin);
      expect(res.message).toMatch(/record corrected/);
      expect(await shown(plugin)).toMatchObject({ canEscalate: false });
    });
  });

  describe('the lookup at the escalation', () => {
    it.each([
      ['left', gone, 'ACCOUNT_NOT_FOUND'],
      ['became inactive', inactive, 'ACCOUNT_STATUS'],
    ])(
      'refuses who %s since the check, and says so from then on',
      async (_name, change, reasonCode) => {
        const plugin = await start();
        plugin.directory.noCode.add(OTHER);
        const { requestId } = await check(plugin);
        change(plugin);
        const res = await escalate(plugin, requestId);
        expect(res.status).toBe(409);
        expect(res.body.error.message).toMatch(/directory record corrected/);
        expect(await shown(plugin)).toMatchObject({
          status: 'DIRECTORY_KO',
          dirReasonCode: reasonCode,
          canEscalate: false,
        });
        await plugin.settled();
        expect(plugin.state.sent).toEqual([]);
      },
    );

    it('asks to try again during an outage, and changes nothing', async () => {
      const plugin = await start();
      plugin.directory.noCode.add(OTHER);
      const { requestId } = await check(plugin);
      const before = await row(requestId);
      plugin.directory.down = true;
      const res = await escalate(plugin, requestId);
      expect(res.status).toBe(503);
      expect(res.body.error.message).toMatch(/try again/);
      expect(await row(requestId)).toEqual(before);
      plugin.directory.down = false;
      expect((await escalate(plugin, requestId)).status).toBe(200);
    });

    it('counts a check recorded while the escalation was on its way', async () => {
      const plugin = await start();
      plugin.directory.noCode.add(OTHER);
      const { requestId } = await check(plugin);
      // Another worker holds the row with a newer verdict, not yet committed.
      const other = await db.knex.transaction();
      await other('license_requests')
        .where({ id: requestId })
        .update({ dir_reason_code: 'ACCOUNT_NOT_FOUND' });
      const answer = escalate(plugin, requestId).then(r => r);
      for (;;) {
        const { rows } = await db.knex.raw(
          "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
        );
        if (rows[0].n > 0) break;
        await new Promise(r => setImmediate(r));
      }
      await other.commit();
      expect((await answer).status).toBe(409);
    });
  });

  // Issue #135: the guards of the escalation that no test saw.
  describe('the guards of the lookup', () => {
    it('leaves alone a check recorded while the directory was asked', async () => {
      const plugin = await start();
      plugin.directory.noCode.add(OTHER);
      const { requestId } = await check(plugin);
      gone(plugin);
      // A newer check, made while the lookup of the escalation is on its way.
      const newer = new Date(Date.now() + 1000);
      plugin.directory.onLookup = async () => {
        plugin.directory.onLookup = undefined;
        await db
          .knex('license_requests')
          .where({ id: requestId })
          .update({ dir_checked_at: newer, dir_provider_at: newer });
      };
      expect((await escalate(plugin, requestId)).status).toBe(200);
      expect(await row(requestId)).toMatchObject({
        status: 'PENDING_ADMIN',
        dir_reason_code: 'CODE_MISSING',
      });
    });

    it('asks a catalog nothing, and does not wait for it', async () => {
      const plugin = await start({ directoryId: 'catalog' });
      plugin.directory.noCode.add(OTHER);
      const { requestId } = await check(plugin);
      const asked = plugin.directory.lookups.length;
      plugin.directory.down = true;
      expect((await escalate(plugin, requestId)).status).toBe(200);
      expect(plugin.directory.lookups).toHaveLength(asked);
    });
  });

  describe('the directory that made the check', () => {
    const simulated = { directoryId: 'simulated' };

    it('lets a simulated check be escalated while nothing is written', async () => {
      const plugin = await start({ ...simulated, shadow: true });
      gone(plugin);
      const { requestId } = await check(plugin);
      expect(await shown(plugin)).toMatchObject({ canEscalate: true });
      expect((await escalate(plugin, requestId)).status).toBe(200);
    });

    it('asks for a new check of one the simulator made, once live', async () => {
      const first = await start({ ...simulated, shadow: true });
      first.directory.noCode.add(OTHER);
      const { requestId } = await check(first);
      const plugin = await restart({});
      expect(await shown(plugin)).toMatchObject({
        canEscalate: false,
        escalationBlocked: 'new-check',
      });
      const res = await escalate(plugin, requestId);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/check your eligibility again/);
      plugin.directory.noCode.add(OTHER);
      await check(plugin);
      expect((await escalate(plugin, requestId)).status).toBe(200);
    });

    it('reads a departure by the directory that answered, not by the current one', async () => {
      const first = await start();
      gone(first);
      await check(first);
      const plugin = await restart({ directoryId: 'catalog' });
      expect(await shown(plugin)).toMatchObject({
        canEscalate: false,
        escalationBlocked: 'record',
      });
    });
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
    expect(res.body.error.message).toMatch(/is inactive/);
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
