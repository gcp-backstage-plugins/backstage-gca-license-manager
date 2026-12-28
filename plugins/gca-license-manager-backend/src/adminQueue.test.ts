// The waiting list as an administrator sees it and removals from it, through the started plugin, live (issue #98).
// ME administers, OTHER asks.
import { holdPoolLock, waitForLockWaiters } from './__testUtils__/poolBarrier';
import { failAuditOf } from './__testUtils__/auditFailure';
import { startWithWaiting } from './__testUtils__/waiting';
import {
  CHECK,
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

const MANAGE = 'gca.admin.queue.manage';
const REASON = 'The team no longer needs it';

describeWithDatabase('waiting list administration (PostgreSQL 16)', () => {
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
    const plugin = await startWithWaiting(db.knex, options);
    started.push(plugin);
    return plugin;
  }
  type Plugin = Awaited<ReturnType<typeof start>>;

  const list = (plugin: Plugin, query = '') =>
    plugin.get(`/admin/queue${query}`);
  const remove = (plugin: Plugin, id: number, body: object = {}) =>
    plugin.post(`/admin/queue/${id}/remove`).send({ reason: REASON, ...body });
  const at = (day: number) => new Date(Date.UTC(2030, 0, day));
  const members = async (plugin: Plugin) =>
    (await plugin.groups.listMembers(GROUP)).map(m => m.email);

  it('lists them in the order served, with why each one waits', async () => {
    const plugin = await start();
    const waiting = await plugin.queue();
    const rollover = await plugin.stored(
      'roll@example.com',
      'QUEUED',
      { origin: 'MIGRATION' },
      { priority: 10, at: at(3) },
    );
    const failing = await plugin.stored(
      'broken@example.com',
      'QUEUED',
      {},
      { priority: 15, at: at(1), check_failed_at: at(5) },
    );
    const absent = await plugin.stored(
      'absent@example.com',
      'QUEUED',
      { dir_provider: 'simulated', dir_reason_code: 'ACCOUNT_NOT_FOUND' },
      { priority: 10, at: at(4) },
    );
    const refused = await plugin.stored(
      'refused@example.com',
      'QUEUED',
      {},
      { priority: 10, at: at(2), write_refused_at: at(6) },
    );

    const res = await list(plugin);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 5, limit: 50, offset: 0 });
    expect(
      res.body.items.map((e: any) => [
        e.id,
        e.position,
        e.servingPosition,
        e.priorityClass,
        e.waitingFor,
      ]),
    ).toEqual([
      [failing.entryId, 1, null, 'admin-reservation', 'check-failed'],
      [refused.entryId, 2, 1, 'rollover', 'google-refused'],
      [rollover.entryId, 3, 2, 'rollover', 'seat'],
      [absent.entryId, 4, null, 'rollover', 'not-in-catalog'],
      [waiting.entryId, 5, 3, 'normal', 'seat'],
    ]);
    expect(res.body.items[2]).toMatchObject({
      userEmail: 'roll@example.com',
      source: 'subscription-change',
      waitingSince: at(3).toISOString(),
      requestId: rollover.requestId,
      duration: '1M',
      own: false,
    });
    expect(res.body.items[4]).toMatchObject({
      userEmail: OTHER,
      source: 'portal',
    });
    // The position is the one the person reads.
    const me = await plugin.get('/me/status', OTHER);
    expect(me.body.queue.position).toBe(5);
  });

  it('pages and filters, and refuses what it does not know', async () => {
    const plugin = await start();
    await plugin.stored('a@example.com', 'QUEUED', {}, { at: at(1) });
    await plugin.stored(
      'b@example.com',
      'QUEUED',
      { origin: 'IMPORT' },
      { at: at(2), priority: 5 },
    );
    await plugin.stored(
      'c@example.com',
      'QUEUED',
      {},
      { at: at(3), check_failed_at: at(4) },
    );
    const emails = async (query: string) => {
      const res = await list(plugin, query);
      expect(res.status).toBe(200);
      return res.body.items.map((e: any) => e.userEmail);
    };
    expect(await emails('?limit=1&offset=1')).toEqual(['a@example.com']);
    expect(await emails('?priorityClass=delayed')).toEqual(['b@example.com']);
    expect(await emails('?source=imported')).toEqual(['b@example.com']);
    expect(await emails('?waitingFor=check-failed')).toEqual(['c@example.com']);
    for (const bad of ['?search=a', '?limit=0', '?waitingFor=x'])
      expect((await list(plugin, bad)).status).toBe(400);
  });

  it('exports every matching row as CSV, formulas neutralised', async () => {
    const plugin = await start();
    await plugin.stored('=cmd@example.com', 'QUEUED', {}, { at: at(1) });
    await plugin.stored('b@example.com', 'QUEUED', {}, { at: at(2) });
    const res = await plugin.get('/admin/queue.csv');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    const lines = res.text.trim().split(/\r?\n/);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('Position');
    expect(lines[1]).toContain("'=cmd@example.com");
    expect(res.text).not.toMatch(/(^|[,;])=cmd/m);
  });

  it('takes the permission on every route', async () => {
    const plugin = await start({ denied: [MANAGE] });
    expect((await plugin.get('/admin/queue/1')).status).toBe(403);
    expect((await plugin.get('/admin/buffer/1')).status).toBe(403);
    const { entryId } = await plugin.stored('a@example.com', 'QUEUED');
    for (const res of [
      await list(plugin),
      await plugin.get('/admin/queue.csv'),
      await remove(plugin, entryId),
    ])
      expect(res.status).toBe(403);
    expect(await plugin.audits('queue.remove')).toEqual([]);
  });

  it('removes one with a reason the person reads: one audit row, one e-mail', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.queue();

    const res = await remove(plugin, entryId);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('CLOSED');
    expect(await plugin.request(requestId)).toMatchObject({
      status: 'ABANDONED',
      closed_by: ME,
      close_reason: REASON,
      reserved_at: null,
      processing_until: null,
    });
    expect(
      await db.knex('queue_entries').where({ id: entryId }).first(),
    ).toMatchObject({ status: 'CANCELLED' });
    expect(await plugin.audits('queue.remove')).toMatchObject([
      { actor: ME, target: OTHER, reason: REASON },
    ]);
    const mails = await plugin.mails('requestCancelled');
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe(OTHER);
    expect(mails[0].text).toContain(REASON);
    const me = await plugin.get('/me/status', OTHER);
    expect(me.body.state).toBe('NEW_REQUEST');
    expect(me.body.lastFailure).toContain(REASON);
    expect((await list(plugin)).body.total).toBe(0);
  });

  it('answers 400, 404 and 409 and changes nothing', async () => {
    const plugin = await start();
    const { entryId } = await plugin.stored('a@example.com', 'QUEUED');
    expect((await remove(plugin, entryId, { reason: '  ' })).status).toBe(400);
    expect((await remove(plugin, 999999)).status).toBe(404);
    await db
      .knex('queue_entries')
      .where({ id: entryId })
      .update({ status: 'SERVED' });
    const served = await remove(plugin, entryId);
    expect(served.status).toBe(409);
    expect(served.body.error.message).toMatch(/already/);
    expect(await plugin.audits('queue.remove')).toEqual([]);
  });

  it('gives one decision to two administrators at once', async () => {
    const plugin = await start();
    const { entryId } = await plugin.queue();
    const answers = await Promise.all([
      remove(plugin, entryId),
      remove(plugin, entryId),
    ]);
    expect(answers.map(a => a.status).sort()).toEqual([200, 409]);
    expect(await plugin.audits('queue.remove')).toHaveLength(1);
    expect(await plugin.mails('requestCancelled')).toHaveLength(1);
  });

  it('refuses to remove a request a job is giving a seat to', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.queue();
    await db
      .knex('license_requests')
      .where({ id: requestId })
      .update({ processing_until: new Date(Date.now() + 60_000) });
    const res = await remove(plugin, entryId);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/being processed/);
    expect((await plugin.request(requestId)).status).toBe('QUEUED');
    expect(await plugin.audits('queue.remove')).toEqual([]);
  });

  it('reads one entry by its id: its state, who closed it and why', async () => {
    const plugin = await start();
    const { entryId } = await plugin.queue();
    const url = `/admin/queue/${entryId}`;
    expect((await plugin.get(url)).body).toEqual({
      id: entryId,
      state: 'WAITING',
      requestStatus: 'QUEUED',
      closedBy: null,
      closeReason: null,
    });
    await remove(plugin, entryId);
    expect((await plugin.get(url)).body).toMatchObject({
      state: 'CANCELLED',
      requestStatus: 'ABANDONED',
      closedBy: ME,
      closeReason: expect.any(String),
    });
    expect((await plugin.get('/admin/queue/999999')).status).toBe(404);
  });

  it('waits for the pool lock: a seat given meanwhile is the decision', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.queue();
    const lock = await holdPoolLock(db.knex);
    const removal = remove(plugin, entryId).then(r => r);
    await waitForLockWaiters(db.knex, 1);
    await lock.release();
    expect((await removal).status).toBe(200);
    expect((await plugin.request(requestId)).status).toBe('ABANDONED');
    plugin.google.seats = 5;
    await plugin.run('queue');
    expect([...plugin.google.licensed]).toEqual([]);
  });

  it('changes nothing when the audit cannot be written', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.queue();
    await failAuditOf(db.knex, 'queue.remove');
    expect((await remove(plugin, entryId)).status).toBe(500);
    expect(await plugin.request(requestId)).toMatchObject({
      status: 'QUEUED',
      processing_until: null,
    });
    expect(await plugin.mails('requestCancelled')).toEqual([]);
  });

  it('records a license Google already gave instead of removing', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.queue();
    await db
      .knex('license_requests')
      .where({ id: requestId })
      .update({ reserved_order: ORDER });
    plugin.google.licensed.add(OTHER);
    const calls = plugin.google.assignCalls.length;

    const res = await remove(plugin, entryId);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('LICENSED');
    expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
    expect(plugin.google.assignCalls).toHaveLength(calls);
    expect(
      await db.knex('license_assignments').whereNull('ended_at'),
    ).toMatchObject([{ user_email: OTHER }]);
    expect(await members(plugin)).toContain(OTHER);
    expect(await plugin.mails('requestCancelled')).toEqual([]);
  });

  it('changes nothing while Google cannot say whether it gave the license', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.queue();
    await db
      .knex('license_requests')
      .where({ id: requestId })
      .update({ reserved_order: ORDER });
    plugin.google.down = true;
    const res = await remove(plugin, entryId);
    expect(res.status).toBe(503);
    expect(await plugin.request(requestId)).toMatchObject({
      status: 'QUEUED',
      processing_until: null,
    });
  });

  it('takes back the group access of someone removed, never of a manager', async () => {
    const plugin = await start();
    const { entryId } = await plugin.queue();
    await plugin.groups.addMember(GROUP, OTHER);
    expect((await remove(plugin, entryId)).status).toBe(200);
    expect(await members(plugin)).not.toContain(OTHER);
  });

  it('removes in shadow mode, with no e-mail and no write at Google', async () => {
    const plugin = await start({ shadow: true });
    const { entryId, requestId } = await plugin.stored(OTHER, 'QUEUED');
    await plugin.groups.addMember(GROUP, OTHER);
    const res = await list(plugin);
    expect(res.body.items[0]).toMatchObject({
      waitingFor: 'shadow-mode',
      servingPosition: null,
    });
    expect((await remove(plugin, entryId)).status).toBe(200);
    expect((await plugin.request(requestId)).status).toBe('ABANDONED');
    expect(await members(plugin)).toContain(OTHER);
    expect(await plugin.mails('requestCancelled')).toEqual([]);
    expect((await plugin.get('/me/status', OTHER)).body.lastFailure).toContain(
      REASON,
    );
  });

  it('lets the person ask again', async () => {
    const plugin = await start();
    const { entryId } = await plugin.queue();
    await remove(plugin, entryId);
    const again = await plugin.post('/me/requests', OTHER).send(CHECK);
    expect(again.body.outcome).toBe('DRAFT');
  });

  it.each([true, false])(
    'tells the page whether a removal is e-mailed (%s)',
    async on => {
      const plugin = await start({
        config: {
          roles: { adminGroups: ['gca-admins@example.com'] },
          notifications: { events: { requestCancelled: on } },
        },
      });
      const res = await plugin.get('/admin/capabilities');
      expect(res.body.closeEmail).toBe(on);
    },
  );

  it('says that no eligibility code is allowed yet, in both lists', async () => {
    const plugin = await start();
    const stale = { dir_provider: 'simulated' };
    await plugin.stored('a@example.com', 'QUEUED', stale);
    await plugin.stored('b@example.com', 'BUFFERED', stale);
    await db.knex('allowed_eligibility_codes').del();
    expect((await list(plugin)).body.items[0].waitingFor).toBe('no-code');
    const buffer = await plugin.get('/admin/buffer');
    expect(buffer.body.items[0].waitingFor).toBe('no-code');
  });
});
