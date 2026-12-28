// The recovery buffer as an administrator sees it, retries it and abandons from it, through the started plugin, live
// (issue #99). ME administers, OTHER asks.
import { failAuditOf } from './__testUtils__/auditFailure';
import { startWithWaiting } from './__testUtils__/waiting';
import { GROUP, ME, OTHER, StartOptions } from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const MANAGE = 'gca.admin.queue.manage';
const REASON = 'Asked again by mistake';

describeWithDatabase('recovery buffer administration (PostgreSQL 16)', () => {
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
    plugin.get(`/admin/buffer${query}`);
  const retry = (plugin: Plugin, id: number) =>
    plugin.post(`/admin/buffer/${id}/retry`);
  const abandon = (plugin: Plugin, id: number, reason = REASON) =>
    plugin.post(`/admin/buffer/${id}/abandon`).send({ reason });
  const at = (day: number) => new Date(Date.UTC(2020, 0, day));
  const members = async (plugin: Plugin) =>
    (await plugin.groups.listMembers(GROUP)).map(m => m.email);
  const entry = (id: number) => db.knex('buffer_entries').where({ id }).first();
  const licenses = () => db.knex('license_assignments').whereNull('ended_at');

  it('lists the delayed then the abandoned ones, with what an administrator needs', async () => {
    const plugin = await start();
    const delayed = await plugin.buffer();
    const absent = await plugin.stored(
      'absent@example.com',
      'BUFFERED',
      { dir_provider: 'simulated', dir_reason_code: 'ACCOUNT_NOT_FOUND' },
      { at: at(1), stage: 'CREDENTIALS', attempts: 4 },
    );
    const refused = await plugin.stored(
      'refused@example.com',
      'BUFFERED',
      {},
      { at: at(2), write_refused_at: at(3) },
    );
    const gone = await plugin.stored(
      'gone@example.com',
      'BUFFERED',
      {},
      {
        at: at(1),
        status: 'ABANDONED',
        attempts: 30,
        resolved_at: at(5),
      },
    );
    await db
      .knex('license_requests')
      .where({ id: gone.requestId })
      .update({ status: 'FAILED' });

    const res = await list(plugin);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 4, limit: 50, offset: 0 });
    expect(
      res.body.items.map((e: any) => [e.id, e.state, e.waitingFor]),
    ).toEqual([
      [absent.entryId, 'PENDING', 'not-in-catalog'],
      [refused.entryId, 'PENDING', 'google-refused'],
      [delayed.entryId, 'PENDING', 'next-retry'],
      [gone.entryId, 'ABANDONED', null],
    ]);
    expect(res.body.items[2]).toMatchObject({
      userEmail: OTHER,
      stage: 'LICENSE',
      attempts: 0,
      maxAttempts: 30,
      lastError: expect.stringContaining('503'),
      createdAt: expect.any(String),
    });
    expect(res.body.items[3]).toMatchObject({
      attempts: 30,
      requestStatus: 'FAILED',
      resolvedAt: at(5).toISOString(),
    });
  });

  it('pages and filters, refuses what it does not know, and exports CSV', async () => {
    const plugin = await start();
    await plugin.stored(
      '=cmd@example.com',
      'BUFFERED',
      {},
      { at: at(1), last_error: '=HYPERLINK("x")', stage: 'CREDENTIALS' },
    );
    await plugin.stored('b@example.com', 'BUFFERED', {}, { at: at(2) });
    const emails = async (query: string) => {
      const res = await list(plugin, query);
      expect(res.status).toBe(200);
      return res.body.items.map((e: any) => e.userEmail);
    };
    expect(await emails('?limit=1&offset=1')).toEqual(['b@example.com']);
    expect(await emails('?stage=LICENSE')).toEqual(['b@example.com']);
    expect(await emails('?state=ABANDONED')).toEqual([]);
    for (const bad of ['?search=a', '?limit=0', '?state=DONE'])
      expect((await list(plugin, bad)).status).toBe(400);

    const csv = await plugin.get('/admin/buffer.csv?stage=CREDENTIALS');
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text.trim().split(/\r?\n/)).toHaveLength(2);
    expect(csv.text).toContain("'=cmd@example.com");
    expect(csv.text).toContain("'=HYPERLINK");
  });

  it('reads one delayed request by its id, with its attempts', async () => {
    const plugin = await start();
    const { entryId } = await plugin.buffer();
    const res = await plugin.get(`/admin/buffer/${entryId}`);
    expect([res.status, res.body]).toEqual([
      200,
      {
        id: entryId,
        state: 'PENDING',
        requestStatus: 'BUFFERED',
        closedBy: null,
        closeReason: null,
        attempts: 0,
        lastAttemptAt: expect.any(String),
      },
    ]);
    expect((await plugin.get('/admin/buffer/999999')).status).toBe(404);
  });

  it('takes the permission on every route', async () => {
    const plugin = await start({ denied: [MANAGE] });
    const { entryId } = await plugin.stored('a@example.com', 'BUFFERED');
    for (const res of [
      await list(plugin),
      await plugin.get('/admin/buffer.csv'),
      await retry(plugin, entryId),
      await abandon(plugin, entryId),
    ])
      expect(res.status).toBe(403);
    expect((await entry(entryId)).status).toBe('PENDING');
    expect(await plugin.audits('buffer.retry')).toEqual([]);
  });

  it('retries one now: the license, one audit row, one e-mail', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.buffer();

    const res = await retry(plugin, entryId);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('ASSIGNED');
    expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
    expect(await licenses()).toMatchObject([
      { user_email: OTHER, assigned_by: null },
    ]);
    expect(await plugin.audits('buffer.retry')).toMatchObject([
      { actor: ME, target: OTHER },
    ]);
    expect(await plugin.mails('licenseAssigned')).toHaveLength(1);
    expect((await retry(plugin, entryId)).status).toBe(409);
  });

  it('counts the attempt when Google still does not answer, and says so', async () => {
    const plugin = await start();
    const { entryId } = await plugin.buffer();
    plugin.google.assignStatus = 503;
    const res = await retry(plugin, entryId);
    expect(res.body.outcome).toBe('BUFFERED');
    expect(await entry(entryId)).toMatchObject({
      status: 'PENDING',
      attempts: 1,
    });
  });

  it('says when Google refuses the license manager, and notes it', async () => {
    const plugin = await start();
    const { entryId } = await plugin.buffer();
    plugin.google.assignStatus = 403;
    const res = await retry(plugin, entryId);
    expect(res.body).toMatchObject({
      outcome: 'BUFFERED',
      refusedByGoogle: true,
    });
    expect((await entry(entryId)).write_refused_at).not.toBeNull();
  });

  it('closes on a retry what the directory now refuses', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.stored(OTHER, 'BUFFERED', {
      dir_provider: 'simulated',
    });
    plugin.directory.noCode.add(OTHER);
    const res = await retry(plugin, entryId);
    expect(res.body.outcome).toBe('REFUSED');
    expect((await plugin.request(requestId)).status).toBe('DIRECTORY_KO');
    expect((await entry(entryId)).status).toBe('ABANDONED');
    expect(await plugin.audits('buffer.retry')).toHaveLength(1);
    expect(await licenses()).toEqual([]);
  });

  it('keeps on a retry what cannot be checked, and writes nothing at Google', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.stored(OTHER, 'BUFFERED', {
      dir_provider: 'simulated',
    });
    plugin.directory.broken.add(OTHER);
    const res = await retry(plugin, entryId);
    expect(res.body.outcome).toBe('KEPT');
    expect((await plugin.request(requestId)).status).toBe('BUFFERED');
    expect(plugin.google.assignCalls).toEqual([]);
  });

  it('runs one of two retries made at once', async () => {
    const plugin = await start();
    const { entryId } = await plugin.buffer();
    const calls = plugin.google.assignCalls.length;
    const answers = await Promise.all([
      retry(plugin, entryId),
      retry(plugin, entryId),
    ]);
    expect(answers.map(a => a.status).sort()).toEqual([200, 409]);
    expect(plugin.google.assignCalls).toHaveLength(calls + 1);
    expect(await plugin.audits('buffer.retry')).toHaveLength(1);
    expect(await plugin.mails('licenseAssigned')).toHaveLength(1);
  });

  it('refuses both actions while a job is processing the request', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.buffer();
    await db
      .knex('license_requests')
      .where({ id: requestId })
      .update({ processing_until: new Date(Date.now() + 60_000) });
    for (const res of [
      await retry(plugin, entryId),
      await abandon(plugin, entryId),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/being processed/);
    }
    expect((await plugin.request(requestId)).status).toBe('BUFFERED');
    expect(await plugin.audits('buffer.retry')).toEqual([]);
    expect(await plugin.audits('buffer.abandon')).toEqual([]);
  });

  /** Holds the next call to Google whose URL holds `part`, until `release`. */
  const holdGoogle = (part: string) => {
    const google = jest.mocked(global.fetch).getMockImplementation()!;
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const arrived = new Promise<void>(resolve => (reached = resolve));
    let once = true;
    jest.mocked(global.fetch).mockImplementation(async (input, init) => {
      if (once && String(input).includes(part)) {
        once = false;
        reached();
        await held;
      }
      return google(input, init);
    });
    return { arrived, release };
  };

  it('abandons nothing while the job is assigning the license', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.buffer();
    const google = holdGoogle('licensePool:assign');
    const job = plugin.run('buffer-retry');
    await google.arrived;
    const res = await abandon(plugin, entryId);
    google.release();
    await job;
    expect(res.status).toBe(409);
    expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
    expect(await plugin.audits('buffer.abandon')).toEqual([]);
  });

  it('keeps the job out while an abandon asks Google', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.buffer();
    const calls = plugin.google.assignCalls.length;
    const google = holdGoogle('enumerateLicensedUsers');
    const abandoned = abandon(plugin, entryId).then(r => r);
    await google.arrived;
    await plugin.run('buffer-retry');
    google.release();
    expect((await abandoned).status).toBe(200);
    expect((await plugin.request(requestId)).status).toBe('ABANDONED');
    expect(plugin.google.assignCalls).toHaveLength(calls);
    expect(await licenses()).toEqual([]);
  });

  it('retries nothing without its audit row', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.buffer();
    await failAuditOf(db.knex, 'buffer.retry');
    const calls = plugin.google.assignCalls.length;
    expect((await retry(plugin, entryId)).status).toBe(500);
    expect(plugin.google.assignCalls).toHaveLength(calls);
    expect(await plugin.request(requestId)).toMatchObject({
      status: 'BUFFERED',
      processing_until: null,
    });
  });

  it('abandons with a reason: seat and group access given back, one row, one e-mail', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.buffer();
    expect((await plugin.request(requestId)).reserved_at).not.toBeNull();
    expect(await members(plugin)).toContain(OTHER);
    expect((await abandon(plugin, entryId, ' ')).status).toBe(400);

    const res = await abandon(plugin, entryId);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('CLOSED');
    expect(await plugin.request(requestId)).toMatchObject({
      status: 'ABANDONED',
      reserved_at: null,
      close_reason: REASON,
    });
    expect((await entry(entryId)).status).toBe('ABANDONED');
    expect(await members(plugin)).not.toContain(OTHER);
    expect(await plugin.audits('buffer.abandon')).toMatchObject([
      { actor: ME, target: OTHER, reason: REASON },
    ]);
    const mails = await plugin.mails('requestCancelled');
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain('delayed request');
    const me = await plugin.get('/me/status', OTHER);
    expect(me.body.state).toBe('NEW_REQUEST');
    expect(me.body.lastFailure).toContain(REASON);
    expect(me.body.pool.effectiveAvailable).toBe(5);
    expect((await abandon(plugin, entryId)).status).toBe(409);
    expect((await abandon(plugin, 999999)).status).toBe(404);
  });

  it('gives one decision to two administrators who abandon at once', async () => {
    const plugin = await start();
    const { entryId } = await plugin.buffer();
    const answers = await Promise.all([
      abandon(plugin, entryId),
      abandon(plugin, entryId),
    ]);
    expect(answers.map(a => a.status).sort()).toEqual([200, 409]);
    expect(await plugin.audits('buffer.abandon')).toHaveLength(1);
    expect(await plugin.mails('requestCancelled')).toHaveLength(1);
  });

  it('records instead of abandoning an assignment Google had done', async () => {
    const plugin = await start();
    const { entryId, requestId } = await plugin.buffer();
    // The call timed out here and succeeded there.
    plugin.google.licensed.add(OTHER);
    const calls = plugin.google.assignCalls.length;

    const res = await abandon(plugin, entryId);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('LICENSED');
    expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
    expect(await licenses()).toMatchObject([{ user_email: OTHER }]);
    expect(plugin.google.assignCalls).toHaveLength(calls);
    expect((await entry(entryId)).status).toBe('DONE');
    expect(await plugin.mails('requestCancelled')).toEqual([]);
  });

  it('abandons nothing while Google cannot say what it did', async () => {
    const plugin = await start();
    const { entryId } = await plugin.buffer();
    plugin.google.down = true;
    expect((await abandon(plugin, entryId)).status).toBe(503);
    expect((await entry(entryId)).status).toBe('PENDING');
  });

  it('abandons in shadow mode but retries nothing', async () => {
    const plugin = await start({ shadow: true });
    const { entryId, requestId } = await plugin.stored(OTHER, 'BUFFERED');
    await plugin.groups.addMember(GROUP, OTHER);
    const refused = await retry(plugin, entryId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/shadow mode/);
    expect((await list(plugin)).body.items[0].waitingFor).toBe('shadow-mode');
    expect((await abandon(plugin, entryId)).status).toBe(200);
    expect((await plugin.request(requestId)).status).toBe('ABANDONED');
    expect(await members(plugin)).toContain(OTHER);
    expect(plugin.google.assignCalls).toEqual([]);
    expect(await plugin.mails('requestCancelled')).toEqual([]);
  });
});
