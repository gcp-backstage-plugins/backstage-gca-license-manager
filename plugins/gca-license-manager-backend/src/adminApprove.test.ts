// Approval of waiting escalations through the started plugin, live (issue #26). ME administers, OTHER asks.
import { startWithEscalations } from './__testUtils__/escalations';
import { failAuditOf } from './__testUtils__/auditFailure';
import { holdPoolLock } from './__testUtils__/poolBarrier';
import {
  GROUP,
  ME,
  ORDER,
  OTHER,
  StartOptions,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const MANAGE = 'gca.admin.approvals.manage';

describeWithDatabase('approval of escalations (PostgreSQL 16)', () => {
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
  type Plugin = Awaited<ReturnType<typeof start>>;

  const row = (id: number) => db.knex('license_requests').where({ id }).first();
  const audits = () =>
    db.knex('gca_audit_log').where({ action: 'request.approve' });
  /** A waiting request stored directly, for someone the test never signs in as. */
  const stored = async (email: string, extra: Record<string, unknown> = {}) => {
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: email,
        status: 'PENDING_ADMIN',
        duration_code: '1M',
        dir_outcome: 'FUNCTIONAL_KO',
        escalated_at: new Date(),
        escalation_reason: 'because of reasons',
        ...extra,
      })
      .returning('id');
    return Number(id);
  };
  const approved = () => ({
    decision: 'APPROVED',
    decided_at: new Date(),
    decision_by: ME,
  });
  const assignCalls = () =>
    jest
      .mocked(global.fetch)
      .mock.calls.filter(([url]) => String(url).endsWith(':assign'));
  const members = async (plugin: Plugin) =>
    (await plugin.groups.listMembers(GROUP)).map(m => m.email);
  const licenses = () => db.knex('license_assignments').whereNull('ended_at');
  const run = async (plugin: Plugin, job = 'buffer-retry') => {
    const res = await plugin.run(job);
    expect(res.status).toBe('OK');
    await plugin.settled();
    return res.summary;
  };
  const mails = async (plugin: Plugin) => {
    await plugin.settled();
    return plugin.state.sent
      .filter(m => m.to === OTHER && m.event !== 'requestEscalated')
      .map(m => m.event);
  };
  /** An approval stored, its request not processed: what a stop right after the decision leaves. */
  const decided = (id: number, extra: Record<string, unknown> = {}) =>
    db
      .knex('license_requests')
      .where({ id })
      .update({
        decision: 'APPROVED',
        decided_at: new Date(),
        decision_by: ME,
        ...extra,
      });

  it('assigns at once: one decision, one audit row, one e-mail', async () => {
    const plugin = await start();
    const id = await plugin.escalate();

    const res = await plugin.approve(id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id,
      outcome: 'ASSIGNED',
      status: 'ASSIGNED',
      duration: '1M',
      decision: { decision: 'APPROVED', by: ME },
    });
    expect([...plugin.google.licensed]).toEqual([OTHER]);
    expect(await licenses()).toMatchObject([
      { user_email: OTHER, source: 'ADMIN', assigned_by: ME },
    ]);
    expect(await audits()).toMatchObject([
      {
        actor: ME,
        target: OTHER,
        details_json: {
          requestId: id,
          ownRequest: false,
          duration: '1M',
          requestedDuration: '1M',
        },
      },
    ]);
    expect(await mails(plugin)).toEqual(['licenseAssigned']);
    expect(plugin.state.events.map(e => e.name)).toEqual([
      'approved',
      'assigned',
    ]);
    const me = (await plugin.get('/me/status', OTHER)).body;
    expect(me).toMatchObject({ state: 'ACTIVE' });

    const again = await plugin.approve(id, {}, OTHER);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe(
      `this request was already approved by ${ME}`,
    );
    expect((await plugin.reject(id)).status).toBe(409);
    expect(await audits()).toHaveLength(1);
  });

  it('gives another configured duration, and refuses an unknown one', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    for (const body of [{ duration: '2M' }, { duration: '' }, { other: 1 }]) {
      const res = await plugin.approve(id, body);
      expect(res.status).toBe(400);
    }
    expect(await row(id)).toMatchObject({ decision: null });

    const res = await plugin.approve(id, { duration: '7d' });
    expect(res.body).toMatchObject({ outcome: 'ASSIGNED', duration: '7d' });
    const [license] = await licenses();
    expect(license.duration_code).toBe('7d');
    expect(license.expires_at - license.assigned_at).toBe(7 * 86400000);
    expect((await audits())[0].details_json).toMatchObject({
      duration: '7d',
      requestedDuration: '1M',
    });
  });

  it('lets an administrator approve their own request, and says so in the audit', async () => {
    const plugin = await start();
    const id = await plugin.escalate(ME);
    const res = await plugin.approve(id);
    expect(res.body).toMatchObject({ outcome: 'ASSIGNED', own: true });
    expect((await audits())[0].details_json).toMatchObject({
      ownRequest: true,
    });
    expect(await licenses()).toMatchObject([{ assigned_by: ME }]);
  });

  it('queues behind those already waiting when the pool is full, and serves it once a seat is free', async () => {
    const plugin = await start();
    plugin.google.seats = 0;
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'system:test' });
    const first = await plugin
      .post('/me/requests', ME)
      .send({ trainingAck: true, duration: '1M', answers: {} });
    await plugin.post(`/me/requests/${first.body.requestId}/submit`, ME);
    const id = await plugin.escalate();

    const res = await plugin.approve(id);
    expect(res.body).toMatchObject({
      outcome: 'QUEUED',
      status: 'QUEUED',
      queuePosition: 2,
    });
    await plugin.settled();
    expect(await mails(plugin)).toEqual(['requestApproved']);
    expect(plugin.mails('requestApproved')[0].text).toMatch(/#2/);

    // Gone from the directory and without a code since: an approved request is not checked again.
    plugin.directory.gone.add(OTHER);
    plugin.google.seats = 5;
    await run(plugin, 'queue');
    expect(await row(id)).toMatchObject({ status: 'ASSIGNED' });
    expect(await mails(plugin)).toEqual(['requestApproved', 'licenseAssigned']);
  });

  it('waits for an order, and is served once one is current again', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    await db.knex('subscriptions').update({ is_current: false });
    expect((await plugin.approve(id)).body).toMatchObject({
      outcome: 'QUEUED',
    });
    await db.knex('subscriptions').update({ is_current: true });
    await run(plugin, 'queue');
    expect(await row(id)).toMatchObject({ status: 'ASSIGNED' });
  });

  it('buffers on a Google timeout, tells once that it is approved, and completes later', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    plugin.google.assignStatus = 503;
    plugin.state.mailDown = true;
    const res = await plugin.approve(id);
    expect(res.body).toMatchObject({ outcome: 'BUFFERED', status: 'BUFFERED' });
    await plugin.settled();

    // The mail failed: the outbox keeps it and tries again.
    plugin.state.mailDown = false;
    await db
      .knex('notification_outbox')
      .update({ next_attempt_at: new Date() });
    await run(plugin);
    expect(await mails(plugin)).toEqual(['requestApproved']);

    plugin.google.assignStatus = 0;
    await run(plugin);
    expect(await row(id)).toMatchObject({ status: 'ASSIGNED' });
    expect(await mails(plugin)).toEqual(['requestApproved', 'licenseAssigned']);
  });

  it('says failed when Google refuses the request, and tells its user and the administrators', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    plugin.google.assignStatus = 400;
    const res = await plugin.approve(id);
    expect(res.body).toMatchObject({ outcome: 'FAILED', status: 'FAILED' });
    await plugin.settled();
    expect(await mails(plugin)).toEqual(['requestFailed']);
  });

  it('refuses in shadow mode, with nothing changed; rejection still works', async () => {
    const plugin = await start({ shadow: true });
    const id = await plugin.escalate();
    const before = await row(id);
    const res = await plugin.approve(id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/shadow mode/);
    expect(await row(id)).toEqual(before);
    expect(await audits()).toEqual([]);
    expect((await plugin.reject(id)).status).toBe(200);
  });

  it('leaves an approval unprocessed in shadow mode', async () => {
    const plugin = await start({ shadow: true });
    const id = await plugin.escalate();
    await decided(id);
    await run(plugin);
    expect(await row(id)).toMatchObject({ status: 'PENDING_ADMIN' });
  });

  it('answers 403 without the permission, 404 to what is not an escalation', async () => {
    const plugin = await start({ denied: [MANAGE] });
    const id = await plugin.escalate();
    expect((await plugin.approve(id)).status).toBe(403);
    expect(await row(id)).toMatchObject({ decision: null });
    await plugin.stop();
    started.pop();

    const other = await start();
    expect((await other.approve(999)).status).toBe(404);
    const [{ id: draft }] = await db
      .knex('license_requests')
      .insert({ user_email: ME, status: 'DRAFT', duration_code: '1M' })
      .returning('id');
    expect((await other.approve(Number(draft))).status).toBe(404);
  });

  describe('the account at the time of the approval', () => {
    it.each([
      [
        'gone',
        (p: Plugin) => p.directory.gone.add(OTHER),
        /does not know this account/,
      ],
      [
        'inactive',
        (p: Plugin) => p.directory.inactive.add(OTHER),
        /not active/,
      ],
    ])('refuses an account %s since', async (_name, change, message) => {
      const plugin = await start();
      const id = await plugin.escalate();
      change(plugin);
      const res = await plugin.approve(id);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(message);
      expect(await row(id)).toMatchObject({ decision: null });
      expect(await audits()).toEqual([]);
      expect((await plugin.reject(id)).status).toBe(200);
    });

    it('decides nothing while the directory is unavailable', async () => {
      const plugin = await start();
      const id = await plugin.escalate();
      plugin.directory.down = true;
      const res = await plugin.approve(id);
      expect(res.status).toBe(503);
      expect(await row(id)).toMatchObject({ decision: null });
    });

    it('approves an account whose status is not said', async () => {
      const plugin = await start();
      const id = await plugin.escalate();
      plugin.directory.noStatus.add(OTHER);
      expect((await plugin.approve(id)).status).toBe(200);
    });

    it('asks to read again an account that became external, then approves it', async () => {
      const plugin = await start();
      const id = await plugin.escalate();
      plugin.directory.attributes = { isExternal: 'true' };
      const res = await plugin.approve(id);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/external/);
      expect(
        (await plugin.get(`/admin/approvals/${id}`)).body.directory,
      ).toMatchObject({ accountType: 'external' });
      expect((await plugin.approve(id)).body).toMatchObject({
        outcome: 'ASSIGNED',
      });
    });

    it('does not ask the directory about an external address', async () => {
      const plugin = await start({
        policy: { accounts: { externalEmailSuffix: 'roe' } },
      });
      const id = await plugin.escalate();
      plugin.directory.gone.add(OTHER);
      expect((await plugin.approve(id)).status).toBe(200);
    });
  });

  describe('while Google refuses the plugin', () => {
    it('keeps an approved request waiting, says why, and serves it once repaired', async () => {
      const plugin = await start();
      const id = await plugin.escalate();
      plugin.google.assignStatus = 401;
      const res = await plugin.approve(id);
      expect(res.body).toMatchObject({ outcome: 'QUEUED', status: 'QUEUED' });
      expect(res.body.message).toMatch(/Google refused/);
      await plugin.settled();
      expect(await mails(plugin)).toEqual(['requestApproved']);
      expect(plugin.mails('requestApproved')[0].text).not.toMatch(/full/);

      plugin.google.assignStatus = 0;
      await run(plugin, 'queue');
      expect(await row(id)).toMatchObject({ status: 'ASSIGNED' });
    });

    it('resumes one approval only, reports the run failed, and the others later', async () => {
      const plugin = await start();
      const first = await stored('first@example.com', approved());
      const second = await stored('second@example.com', approved());
      plugin.google.assignStatus = 401;
      const res = await plugin.run('buffer-retry');
      expect(res.status).toBe('FAILED');
      expect(res.error).toMatch(/licensePool.assign/);
      await plugin.settled();
      expect(await row(first)).toMatchObject({ status: 'QUEUED' });
      expect(await row(second)).toMatchObject({ status: 'PENDING_ADMIN' });
      expect(await members(plugin)).toEqual(['first@example.com']);

      plugin.google.assignStatus = 0;
      await run(plugin);
      expect(await row(second)).not.toMatchObject({ status: 'PENDING_ADMIN' });
    });

    it('still expires and resumes when a buffered request is refused first', async () => {
      const plugin = await start();
      const buffered = await plugin.escalate();
      plugin.google.assignStatus = 503;
      await plugin.approve(buffered);
      const overdue = await stored('old@example.com', {
        escalated_at: new Date(Date.now() - 30 * 86400000),
      });
      const left = await stored('left@example.com', approved());
      await db
        .knex('escalation_expiry')
        .insert({ id: 1, active_since: new Date(0) });
      plugin.google.assignStatus = 401;

      const res = await plugin.run('buffer-retry');
      await plugin.settled();
      expect(res).toMatchObject({ status: 'FAILED', summary: { expired: 1 } });
      expect(await row(overdue)).toMatchObject({ status: 'EXPIRED' });
      expect(await row(left)).toMatchObject({ status: 'QUEUED' });
    });
  });

  it('asks Google about an interrupted approval whose order was replaced', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    plugin.google.licensed.add(OTHER);
    await decided(id, {
      reserved_at: new Date(),
      reserved_order: 'billingAccounts/BA/orders/earlier',
    });
    await run(plugin);
    expect(await row(id)).toMatchObject({ status: 'ASSIGNED' });
    expect(assignCalls()).toEqual([]);
  });

  it('queues an approval interrupted long ago whose seat was taken meanwhile', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    plugin.google.seats = 1;
    plugin.google.licensed.add('someone@example.com');
    await decided(id, {
      reserved_at: new Date(Date.now() - 16 * 60 * 1000),
      reserved_order: ORDER,
    });
    await run(plugin);
    expect(await row(id)).toMatchObject({ status: 'QUEUED' });
    expect(assignCalls()).toEqual([]);
  });

  it('gives up the run at the first approval a busy pool holds back', async () => {
    const plugin = await start();
    await stored('first@example.com', approved());
    await stored('second@example.com', approved());
    const lock = await holdPoolLock(db.knex);
    const summary = await run(plugin);
    await lock.release();
    expect(summary).toMatchObject({ resumed: 0 });
    expect(
      plugin.state.logged.filter(l => l.includes('not processed yet')),
    ).toHaveLength(1);
  }, 60_000);

  it('never expires an approved request that nothing processed', async () => {
    const plugin = await start();
    const id = await stored('old@example.com', {
      ...approved(),
      escalated_at: new Date(Date.now() - 30 * 86400000),
      processing_until: new Date(Date.now() + 60_000),
    });
    await db
      .knex('escalation_expiry')
      .insert({ id: 1, active_since: new Date(0) });
    expect(await run(plugin)).toMatchObject({ expired: 0 });
    expect(await row(id)).toMatchObject({ status: 'PENDING_ADMIN' });
  });

  it('does not expire a request approved while the job was at it', async () => {
    const plugin = await start();
    const id = await stored('old@example.com', {
      escalated_at: new Date(Date.now() - 30 * 86400000),
    });
    await db
      .knex('escalation_expiry')
      .insert({ id: 1, active_since: new Date(0) });
    // The job reads the request as undecided, then waits on its row while the decision commits.
    const decision = await db.knex.transaction();
    await decision('license_requests').where({ id }).update(approved());
    const job = plugin.run('buffer-retry');
    let blocked = 0;
    for (let i = 0; blocked === 0 && i < 1000; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
      const { rows } = await db.knex.raw(
        `select count(*)::int as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      );
      blocked = rows[0].n;
    }
    await decision.commit();
    expect(blocked).toBe(1);
    expect((await job).summary).toMatchObject({ expired: 0 });
    expect(await row(id)).toMatchObject({ status: 'PENDING_ADMIN' });
  });

  it('approves an account absent from a catalog, where absence proves nothing', async () => {
    const plugin = await start({ directoryId: 'catalog' });
    const id = await plugin.escalate();
    plugin.directory.gone.add(OTHER);
    const res = await plugin.approve(id);
    expect(res.body).toMatchObject({ outcome: 'ASSIGNED' });
    expect((await audits())[0].details_json).toMatchObject({
      directory: 'absent',
    });
  });

  it('leaves alone a request that moved on between its approval and its processing', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    plugin.state.onApproved = () =>
      db.knex('license_requests').where({ id }).update({ status: 'QUEUED' });
    const res = await plugin.approve(id);
    expect(res.body).toMatchObject({ outcome: 'PROCESSING' });
    expect(assignCalls()).toEqual([]);
  });

  it('drops the retry of an approval e-mail once the license is active', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    plugin.google.seats = 0;
    plugin.state.mailDown = true;
    await plugin.approve(id);
    await plugin.settled();
    plugin.google.seats = 5;
    await run(plugin, 'queue');
    plugin.state.mailDown = false;
    await db
      .knex('notification_outbox')
      .update({ next_attempt_at: new Date() });
    await run(plugin);
    expect(await mails(plugin)).toEqual(['licenseAssigned']);
  });

  it('announces no approval for a license carried over by a change of order', async () => {
    const plugin = await start();
    await stored('moved@example.com', {
      ...approved(),
      status: 'QUEUED',
      origin: 'MIGRATION',
    });
    await run(plugin);
    expect(plugin.mails('requestApproved')).toEqual([]);
    expect(
      await db
        .knex('notification_outbox')
        .where({ event_type: 'requestApproved' }),
    ).toEqual([]);
  });

  it('refuses when the person already holds a license', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    const [subscription] = await db.knex('subscriptions').pluck('id');
    await db.knex('license_assignments').insert({
      user_email: OTHER,
      subscription_id: subscription,
      source: 'RECONCILED',
      duration_code: '1M',
      assigned_at: new Date(),
      expires_at: new Date(Date.now() + 86400000),
    });
    const res = await plugin.approve(id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/already holds a license/);
    expect(await row(id)).toMatchObject({ decision: null });
  });

  it('takes one decision among two administrators, a double click and a rejection', async () => {
    const plugin = await start();
    for (let i = 0; i < 3; i++) {
      const id = await plugin.escalate();
      const answers = await Promise.all([
        plugin.approve(id),
        plugin.approve(id),
        plugin.approve(id, {}, OTHER),
        plugin.reject(id),
      ]);
      expect(answers.map(a => a.status).sort()).toEqual([200, 409, 409, 409]);
      await plugin.settled();
      const decisions = await db
        .knex('gca_audit_log')
        .whereIn('action', ['request.approve', 'request.reject'])
        .whereRaw("details_json->>'requestId' = ?", [String(id)]);
      expect(decisions).toHaveLength(1);
      expect(
        await db
          .knex('notifications')
          .where({ request_id: id })
          .whereNotIn('event_type', ['requestEscalated', 'adminNewEscalation']),
      ).toHaveLength(1);
      await db.knex('license_assignments').update({
        ended_at: new Date(),
        end_reason: 'ADMIN_REMOVAL',
      });
      plugin.google.licensed.clear();
    }
  });

  it('decides nothing without its audit entry', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    await failAuditOf(db.knex, 'request.approve');
    expect((await plugin.approve(id)).status).toBe(500);
    expect(await row(id)).toMatchObject({ decision: null });
    expect(plugin.google.licensed.size).toBe(0);
    expect(plugin.state.events).toEqual([]);
  });

  it('contains a failing hook', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    plugin.state.hookFails = true;
    expect((await plugin.approve(id)).body).toMatchObject({
      outcome: 'ASSIGNED',
    });
    expect(plugin.state.logged.join('\n')).not.toContain(OTHER);
  });

  it('keeps the decision when the pool stays busy, and processes it later', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    const lock = await holdPoolLock(db.knex);
    const res = await plugin.approve(id);
    await lock.release();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      outcome: 'PROCESSING',
      status: 'PENDING_ADMIN',
      message: 'Approved, being processed.',
      decision: { decision: 'APPROVED' },
    });
    expect((await plugin.reject(id)).status).toBe(409);

    expect(await run(plugin)).toMatchObject({ resumed: 1 });
    expect(await row(id)).toMatchObject({ status: 'ASSIGNED' });
    expect(await mails(plugin)).toEqual(['licenseAssigned']);
  }, 60_000);

  it('processes an approval a stop left behind, once', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    await decided(id, { processing_until: new Date(Date.now() + 60_000) });
    expect(await run(plugin)).toMatchObject({ resumed: 0 });

    await db
      .knex('license_requests')
      .where({ id })
      .update({ processing_until: new Date(Date.now() - 1000) });
    expect(await run(plugin)).toMatchObject({ resumed: 1 });
    expect(await run(plugin)).toMatchObject({ resumed: 0 });
    expect(await licenses()).toMatchObject([
      { user_email: OTHER, assigned_by: ME },
    ]);
    expect(await mails(plugin)).toEqual(['licenseAssigned']);
  });

  it('records a license Google already gave before a stop, without asking another seat', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    plugin.google.seats = 1;
    plugin.google.licensed.add(OTHER);
    await decided(id, { reserved_at: new Date(), reserved_order: ORDER });
    await run(plugin);
    expect(await row(id)).toMatchObject({ status: 'ASSIGNED' });
    const assigns = jest
      .mocked(global.fetch)
      .mock.calls.filter(([url]) => String(url).endsWith(':assign'));
    expect(assigns).toEqual([]);
  });

  it('alerts the administrators again for a request escalated a second time', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    await db
      .knex('license_requests')
      .where({ id })
      .update({ status: 'DIRECTORY_KO' });
    await plugin.post(`/me/requests/${id}/escalate`, OTHER).send({
      orgUnit: 'Unit A',
      project: 'Project B',
      reason: 'asking once more for this',
    });
    await plugin.settled();
    expect(plugin.mails('adminNewEscalation')).toHaveLength(2);
  });

  it('keeps trying the rejection e-mail that failed', async () => {
    const plugin = await start();
    const id = await plugin.escalate();
    plugin.state.mailDown = true;
    expect((await plugin.reject(id)).status).toBe(200);
    await plugin.settled();
    plugin.state.mailDown = false;
    await db
      .knex('notification_outbox')
      .update({ next_attempt_at: new Date() });
    await run(plugin);
    expect(await mails(plugin)).toEqual(['requestRejected']);
  });
});
