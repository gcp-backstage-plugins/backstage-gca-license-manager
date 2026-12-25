// An approved request is checked again in the directory just before the license is given (issue #26, operator decision
// of 2026-12-25). Through the started plugin, live. ME administers, OTHER and others wait.
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';
import { StartOptions } from './__testUtils__/startedPlugin';
import { startWithWaiting } from './__testUtils__/waiting';

const LEAVER = 'gone.person@example.com';
const NEXT = 'next.person@example.com';
const HOUR = 60 * 60 * 1000;

describeWithDatabase('checked again before serving (PostgreSQL 16)', () => {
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

  const APPROVED = { decision: 'APPROVED', decision_by: 'alice@example.com' };
  /** Stored in the order they wait. */
  const waits = (
    plugin: Plugin,
    email: string,
    request: Record<string, unknown> = APPROVED,
    minutes = 0,
  ) =>
    plugin.stored(email, 'QUEUED', request, {
      at: new Date(Date.now() - HOUR + minutes * 60_000),
    });
  const delayed = (plugin: Plugin, email: string) =>
    plugin.stored(email, 'BUFFERED', APPROVED);
  const served = async (email: string) =>
    !!(await db
      .knex('license_assignments')
      .where({ user_email: email })
      .whereNull('ended_at')
      .first());
  const listed = async (plugin: Plugin) =>
    (await plugin.get('/admin/queue')).body.items.map(
      (e: { userEmail: string; waitingFor: string }) => [
        e.userEmail,
        e.waitingFor,
      ],
    );
  const told = (plugin: Plugin) => plugin.mails('adminRequestHeld');

  it.each([
    ['approved by an administrator, not found', APPROVED, 'gone'],
    ['approved by an administrator, inactive', APPROVED, 'inactive'],
    ['accepted automatically, inactive', {}, 'inactive'],
  ] as const)(
    'holds a waiting request %s, and serves the next',
    async (_, how, state) => {
      const plugin = await start();
      const gone = await waits(plugin, LEAVER, how);
      await waits(plugin, NEXT, APPROVED, 1);
      plugin.directory[state].add(LEAVER);

      const run = await plugin.run('queue');
      expect(run.summary).toMatchObject({ served: 1, held: [gone.requestId] });
      expect(await served(LEAVER)).toBe(false);
      expect(await served(NEXT)).toBe(true);
      expect(plugin.google.assignCalls).not.toContain(LEAVER);
      expect(await plugin.request(gone.requestId)).toMatchObject({
        status: 'QUEUED',
      });
      expect(await listed(plugin)).toEqual([[LEAVER, 'account-gone']]);
      await plugin.run('queue');
      expect((await told(plugin)).map(m => m.text)).toEqual([
        expect.stringContaining(LEAVER),
      ]);
      expect(await plugin.audits('request.hold')).toHaveLength(1);
    },
  );

  it('serves a held request once the directory confirms the account again', async () => {
    const plugin = await start();
    const { requestId } = await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    await plugin.run('queue');
    plugin.directory.gone.clear();
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(true);
    expect((await plugin.request(requestId)).held_at).toBeNull();
  });

  it('lets an administrator remove a held request', async () => {
    const plugin = await start();
    const { entryId, requestId } = await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    await plugin.run('queue');
    const res = await plugin
      .post(`/admin/queue/${entryId}/remove`)
      .send({ reason: 'Left' });
    expect(res.body.outcome).toBe('CLOSED');
    expect((await plugin.request(requestId)).status).toBe('ABANDONED');
  });

  it('keeps the place while the directory is down, and serves at a later run', async () => {
    const plugin = await start();
    const { requestId } = await waits(plugin, LEAVER);
    plugin.directory.down = true;
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(false);
    expect((await plugin.request(requestId)).held_at).toBeNull();
    expect(await told(plugin)).toEqual([]);
    plugin.directory.down = false;
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(true);
  });

  it('serves whom the catalog does not list: it proves nothing', async () => {
    const plugin = await start({ directoryId: 'catalog' });
    await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(true);
  });

  it.each([
    ['the retry job', { held: 1 }],
    ['Retry now', { outcome: 'KEPT', message: expect.stringMatching(/held/) }],
  ])(
    'holds a delayed request at %s, which an administrator can abandon',
    async (who, answer) => {
      const plugin = await start();
      const { entryId, requestId } = await delayed(plugin, LEAVER);
      plugin.directory.inactive.add(LEAVER);
      const said =
        who === 'Retry now'
          ? (await plugin.post(`/admin/buffer/${entryId}/retry`)).body
          : (await plugin.run('buffer-retry')).summary;
      expect(said).toMatchObject(answer);
      expect(await served(LEAVER)).toBe(false);
      expect(await plugin.request(requestId)).toMatchObject({
        status: 'BUFFERED',
      });
      expect(await told(plugin)).toHaveLength(1);
      const list = (await plugin.get('/admin/buffer')).body.items;
      expect(list).toMatchObject([{ waitingFor: 'account-gone' }]);
      const res = await plugin
        .post(`/admin/buffer/${entryId}/abandon`)
        .send({ reason: 'Left' });
      expect(res.body.outcome).toBe('CLOSED');
    },
  );

  it('checks an approval that resumes, and holds it in the waiting list', async () => {
    const plugin = await start();
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: LEAVER,
        status: 'PENDING_ADMIN',
        duration_code: '1M',
        escalated_at: new Date(),
        decided_at: new Date(),
        ...APPROVED,
      })
      .returning('id');
    plugin.directory.gone.add(LEAVER);
    await plugin.run('buffer-retry');
    expect(await served(LEAVER)).toBe(false);
    expect(await plugin.request(id)).toMatchObject({ status: 'QUEUED' });
    expect(await listed(plugin)).toEqual([[LEAVER, 'account-gone']]);
    expect(await told(plugin)).toHaveLength(1);
    // Nothing announces to them an approval they cannot use.
    expect(await plugin.mails('requestApproved')).toEqual([]);
  });

  it('leaves an approval to resume as it is while the directory is down', async () => {
    const plugin = await start();
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: LEAVER,
        status: 'PENDING_ADMIN',
        duration_code: '1M',
        escalated_at: new Date(),
        decided_at: new Date(),
        ...APPROVED,
      })
      .returning('id');
    plugin.directory.down = true;
    await plugin.run('buffer-retry');
    expect(await plugin.request(id)).toMatchObject({
      status: 'PENDING_ADMIN',
      held_at: null,
    });
    plugin.directory.down = false;
    await plugin.run('buffer-retry');
    expect(await served(LEAVER)).toBe(true);
  });

  it('keeps a held request held while the directory is down', async () => {
    const plugin = await start();
    const { requestId } = await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    await plugin.run('queue');
    plugin.directory.gone.clear();
    plugin.directory.down = true;
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(false);
    expect((await plugin.request(requestId)).held_at).not.toBeNull();
  });

  it('lets a newcomer take a free seat past a held request', async () => {
    const plugin = await start();
    await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    await plugin.run('queue');
    const check = await plugin
      .post('/me/requests')
      .send({ trainingAck: true, duration: '1M', answers: {} });
    const res = await plugin.post(
      `/me/requests/${check.body.requestId}/submit`,
    );
    expect(res.body.outcome).toBe('ASSIGNED');
  });

  it('asks about the other delayed requests before those that got no answer', async () => {
    const plugin = await start();
    for (let i = 0; i < 6; i++) {
      const email = `broken${i}@example.com`;
      await delayed(plugin, email);
      plugin.directory.broken.add(email);
    }
    await delayed(plugin, NEXT);
    await plugin.run('buffer-retry');
    expect(await served(NEXT)).toBe(false);
    await plugin.run('buffer-retry');
    expect(await served(NEXT)).toBe(true);
  });

  it('records, without the access, the license Google had already given', async () => {
    const plugin = await start();
    await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    plugin.google.licensed.add(LEAVER);
    await plugin.run('queue');
    expect(
      await db.knex('license_assignments').where({ user_email: LEAVER }),
    ).toMatchObject([{ access_withheld: true }]);
  });

  it('serves nobody a run found gone while another was about to', async () => {
    const plugin = await start();
    const { requestId } = await waits(plugin, LEAVER);
    // What another run writes between this one's lookup and its claim.
    plugin.directory.onLookup = async email => {
      if (email !== LEAVER) return;
      plugin.directory.onLookup = undefined;
      await db
        .knex('license_requests')
        .where({ id: requestId })
        .update({ held_at: new Date(Date.now() + 1000) });
    };
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(false);
    expect(plugin.google.assignCalls).not.toContain(LEAVER);
  });

  it('counts no held request against the batch of a run', async () => {
    const plugin = await start();
    for (let i = 0; i < 55; i++) {
      const email = `gone${i}@example.com`;
      await waits(plugin, email, APPROVED, i / 100);
      plugin.directory.gone.add(email);
    }
    await waits(plugin, NEXT, APPROVED, 2);
    await plugin.run('queue');
    expect(await served(NEXT)).toBe(true);
  }, 60_000);

  it('stops asking a silent directory about the delayed requests', async () => {
    const plugin = await start();
    for (let i = 0; i < 12; i++) await delayed(plugin, `late${i}@example.com`);
    plugin.directory.down = true;
    plugin.directory.lookups.length = 0;
    await plugin.run('buffer-retry');
    expect(plugin.directory.lookups).toHaveLength(5);
  });

  it('asks again at each run, never keeping an answer', async () => {
    const plugin = await start();
    plugin.google.seats = 0;
    await waits(plugin, LEAVER);
    plugin.directory.lookups.length = 0;
    await plugin.run('queue');
    await plugin.run('queue');
    expect(plugin.directory.lookups).toEqual([LEAVER, LEAVER]);
  });
});
