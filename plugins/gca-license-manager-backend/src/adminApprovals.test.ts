// Waiting escalations through the started plugin, live (issues #91 and #92). ME administers, OTHER asks.
import type { LoggerService } from '@backstage/backend-plugin-api';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { failAuditOf } from './__testUtils__/auditFailure';
import {
  CHECK,
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ME,
  OTHER,
  startPlugin,
  StartOptions,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const MANAGE = 'gca.admin.approvals.manage';
const ESCALATION = {
  orgUnit: 'Unit A',
  project: 'Project B',
  reason: 'I need it for a <b>migration</b>\nproject',
};

describeWithDatabase('waiting escalations (PostgreSQL 16)', () => {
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
    fakeGoogle();
    const directory = fakeDirectory(options.directoryId);
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const plugin = await startPlugin(
      { knex: db.knex, ...options },
      { directory, groups },
    );
    started.push(plugin);
    return { ...plugin, directory: directory.state };
  }
  type Plugin = Awaited<ReturnType<typeof start>>;

  /** A request refused for a missing code, then escalated by its user. */
  async function escalate(plugin: Plugin, email = OTHER): Promise<number> {
    plugin.directory.noCode.add(email);
    const check = await plugin.post('/me/requests', email).send(CHECK);
    const id = check.body.requestId;
    const res = await plugin
      .post(`/me/requests/${id}/escalate`, email)
      .send(ESCALATION);
    expect(res.body).toMatchObject({ outcome: 'PENDING_ADMIN' });
    return id;
  }

  /** A stored request, waiting unless said otherwise. */
  async function request(row: Record<string, unknown>): Promise<number> {
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        status: 'PENDING_ADMIN',
        duration_code: '1M',
        escalation_reason: 'because of reasons',
        ...row,
      })
      .returning('id');
    return Number(id);
  }

  it('lists an escalation with what is needed to decide, also once its user left the directory', async () => {
    const plugin = await start({
      policy: {
        questions: [
          { id: 'team', label: 'Team', type: 'text' },
          { id: 'why', label: 'Why', type: 'text' },
        ],
      },
    });
    plugin.directory.attributes = {
      division: 'Division D',
      businessUnit: 'BU 1',
      isExternal: 'false',
      site: 'Site 1',
    };
    plugin.directory.noCode.add(OTHER);
    const check = await plugin
      .post('/me/requests', OTHER)
      .send({ ...CHECK, answers: { team: 'Blue' } });
    const id = check.body.requestId;
    await plugin.post(`/me/requests/${id}/escalate`, OTHER).send(ESCALATION);
    plugin.directory.gone.add(OTHER);
    const lookups = plugin.directory.lookups.length;

    const list = await plugin.get('/admin/approvals');
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ total: 1, limit: 50, offset: 0 });
    const item = {
      id,
      userEmail: OTHER,
      own: false,
      status: 'PENDING_ADMIN',
      source: 'portal',
      duration: '1M',
      renewal: null,
      escalatedAt: expect.any(String),
      escalation: { ...ESCALATION, comment: null },
      answers: [
        { id: 'team', label: 'Team', value: 'Blue' },
        { id: 'why', label: 'Why', value: null },
      ],
      directory: {
        outcome: 'FUNCTIONAL_KO',
        reasonCode: 'CODE_MISSING',
        reason: 'No eligibility code is set on your directory profile.',
        checkedAt: expect.any(String),
        answeredAt: expect.any(String),
        status: 'ACTIVE',
        accountType: 'internal',
        businessUnit: 'BU 1',
        division: 'Division D',
        site: 'Site 1',
        eligibilityCode: null,
      },
      decision: null,
      previousRequests: 0,
      previousRejections: 0,
      // The expiry has not started to count: no job ran yet.
      expiresAt: null,
    };
    expect(list.body.items).toEqual([item]);
    expect(plugin.directory.lookups).toHaveLength(lookups);
    // The detail alone asks the directory, to say whether the account became external.
    const detail = await plugin.get(`/admin/approvals/${id}`);
    expect(detail.body).toEqual({
      ...item,
      history: [],
      externalSinceRequest: false,
    });
    expect(plugin.directory.lookups).toHaveLength(lookups + 1);
  });

  it('shows nothing old once a check finds no account', async () => {
    // Absence in a catalog leaves the escalation open.
    const plugin = await start({ directoryId: 'catalog' });
    plugin.directory.attributes = { site: 'Site 1', division: 'Division D' };
    plugin.directory.noCode.add(OTHER);
    await plugin.post('/me/requests', OTHER).send(CHECK);
    plugin.directory.gone.add(OTHER);
    const id = await escalate(plugin);

    const res = await plugin.get(`/admin/approvals/${id}`);
    expect(res.body.directory).toMatchObject({
      reasonCode: 'ACCOUNT_NOT_FOUND',
      answeredAt: null,
      status: null,
      accountType: null,
      businessUnit: null,
      division: null,
      site: null,
      eligibilityCode: null,
    });
    const filtered = await plugin.get('/admin/approvals?site=Site%201');
    expect(filtered.body.total).toBe(0);
  });

  it('keeps the last answer through an outage, with its own date', async () => {
    const plugin = await start();
    plugin.directory.attributes = { site: 'Site 1' };
    plugin.directory.noCode.add(OTHER);
    const check = await plugin.post('/me/requests', OTHER).send(CHECK);
    const id = check.body.requestId;
    plugin.directory.down = true;
    await plugin.post('/me/requests', OTHER).send(CHECK);
    await db
      .knex('license_requests')
      .where({ id })
      .update({ status: 'PENDING_ADMIN', escalated_at: new Date() });

    const { directory } = (await plugin.get(`/admin/approvals/${id}`)).body;
    expect(directory).toMatchObject({
      outcome: 'TECHNICAL_KO',
      site: 'Site 1',
    });
    expect(Date.parse(directory.answeredAt)).toBeLessThan(
      Date.parse(directory.checkedAt),
    );
  });

  // Issue #93: the page says when a waiting request expires, from what the expiry job counts.
  it('says when a waiting request expires, never before the job would close it', async () => {
    const plugin = await start({ policy: { escalationTimeoutDays: 10 } });
    const day = 24 * 60 * 60 * 1000;
    const since = new Date('2030-03-01T00:00:00.000Z');
    const old = await request({
      user_email: 'old.one@example.com',
      escalated_at: new Date(since.getTime() - 100 * day),
    });
    const recent = await request({
      user_email: 'new.one@example.com',
      escalated_at: new Date(since.getTime() + 5 * day),
    });
    const expiries = async () =>
      Object.fromEntries(
        (await plugin.get('/admin/approvals')).body.items.map(
          (i: { id: number; expiresAt: string }) => [i.id, i.expiresAt],
        ),
      );
    expect(await expiries()).toEqual({ [old]: null, [recent]: null });

    await db
      .knex('escalation_expiry')
      .insert({ id: 1, active_since: since, timeout_days: 10 });
    expect(await expiries()).toEqual({
      [old]: '2030-03-11T00:00:00.000Z',
      [recent]: '2030-03-16T00:00:00.000Z',
    });
    const detail = await plugin.get(`/admin/approvals/${old}`);
    expect(detail.body.expiresAt).toBe('2030-03-11T00:00:00.000Z');

    // A delay shortened since the last run counts from that run, which has not happened.
    await db.knex('escalation_expiry').update({ timeout_days: 30 });
    expect(await expiries()).toEqual({ [old]: null, [recent]: null });

    await db.knex('escalation_expiry').update({ timeout_days: 10 });
    const rejected = await plugin
      .post(`/admin/approvals/${old}/reject`, ME)
      .send({ reason: 'no' });
    expect(rejected.body.expiresAt).toBeNull();
  });

  it('gives no expiry date in shadow mode, or when requests never expire', async () => {
    for (const options of [
      { shadow: true },
      { policy: { escalationTimeoutDays: 0 } },
    ]) {
      const plugin = await start(options);
      await db
        .knex('escalation_expiry')
        .insert({ id: 1, active_since: new Date(), timeout_days: 15 })
        .onConflict('id')
        .ignore();
      const id = await request({
        user_email: `u${Object.keys(options)[0]}@example.com`,
        escalated_at: new Date(),
      });
      expect(
        (await plugin.get(`/admin/approvals/${id}`)).body.expiresAt,
      ).toBeNull();
    }
  });

  it('keeps ties in id order, and gives the latest 20 earlier requests', async () => {
    const { get } = await start();
    const at = new Date('2026-03-01');
    const first = await request({
      user_email: 'zed@example.com',
      escalated_at: at,
    });
    await request({ user_email: 'bob@example.com', escalated_at: at });
    // Rewritten last: without a tie-break it would be read after the second.
    await db
      .knex('license_requests')
      .where({ id: first })
      .update({ user_email: 'ann@example.com' });
    const list = await get('/admin/approvals');
    expect(list.body.items[0].id).toBe(first);

    for (let i = 0; i < 21; i++)
      await request({ user_email: 'cat@example.com', status: 'ABANDONED' });
    const id = await request({ user_email: 'cat@example.com' });
    const res = await get(`/admin/approvals/${id}`);
    expect(res.body.previousRequests).toBe(21);
    expect(res.body.history).toHaveLength(20);
  });

  it('gives the history of the user, and marks an imported or own request', async () => {
    const { get } = await start();
    await request({
      user_email: ME,
      status: 'REJECTED',
      decision: 'REJECTED',
      decided_at: new Date('2026-01-02'),
      decision_by: OTHER,
      decision_reason: 'not now',
    });
    await request({ user_email: ME, status: 'ABANDONED' });
    const id = await request({
      user_email: ME,
      origin: 'IMPORT',
      escalation_reason: null,
    });
    const res = await get(`/admin/approvals/${id}`);
    expect(res.body).toMatchObject({
      own: true,
      source: 'imported',
      renewal: null,
      escalatedAt: null,
      escalation: { orgUnit: null, project: null, reason: null },
      answers: [],
      directory: { outcome: null, status: null, accountType: null },
      previousRequests: 2,
      previousRejections: 1,
    });
    expect(res.body.history).toEqual([
      expect.objectContaining({ status: 'ABANDONED', decision: null }),
      expect.objectContaining({
        status: 'REJECTED',
        decision: {
          decision: 'REJECTED',
          at: '2026-01-02T00:00:00.000Z',
          by: OTHER,
          reason: 'not now',
        },
      }),
    ]);
  });

  it('reads a request never checked with the patterns as well as the suffix', async () => {
    const { get } = await start({
      policy: {
        accounts: {
          externalEmailSuffix: '.ext',
          externalEmailPatterns: ['*@partner.example.com', '*.x_%*@*'],
        },
      },
    });
    for (const [user_email, minute] of [
      ['ann@example.com', 0],
      ['bob.ext@example.com', 1],
      ['cat@partner.example.com', 2],
      ['dan.x_%1@example.com', 3],
      ['eve.xy@example.com', 4],
    ] as const)
      await request({
        user_email,
        origin: 'IMPORT',
        escalated_at: new Date(Date.UTC(2026, 2, 1, 0, minute)),
      });
    const listed = async (query: string) => {
      const res = await get(`/admin/approvals?${query}`);
      return res.body.items.map(
        (i: { userEmail: string; directory: { accountType: string } }) => [
          i.userEmail.split('@')[0],
          i.directory.accountType,
        ],
      );
    };
    const external = [
      ['bob.ext', 'external'],
      ['cat', 'external'],
      ['dan.x_%1', 'external'],
    ];
    expect(await listed('accountType=external')).toEqual(external);
    expect(await listed('')).toEqual([
      ['ann', null],
      ...external,
      ['eve.xy', null],
    ]);
  });

  it('filters, sorts and pages the waiting requests', async () => {
    const { get } = await start({
      policy: { accounts: { externalEmailSuffix: '.ext' } },
    });
    const snapshot = (s: Record<string, unknown>) => JSON.stringify(s);
    await request({
      user_email: 'ann@example.com',
      escalated_at: new Date('2026-03-01T10:00:00Z'),
      duration_code: '3M',
      dir_outcome: 'FUNCTIONAL_KO',
      dir_snapshot_json: snapshot({
        businessUnit: 'BU 1',
        division: 'D 1',
        site: 'S 1',
        isExternal: false,
      }),
    });
    await request({
      user_email: 'bob.ext@example.com',
      escalated_at: new Date('2026-03-02T23:00:00Z'),
      origin: 'IMPORT',
    });
    await request({
      user_email: 'cat@example.com',
      escalated_at: new Date('2026-03-03T10:00:00Z'),
      dir_outcome: 'TECHNICAL_KO',
      dir_snapshot_json: snapshot({ isExternal: true, site: 'S 2' }),
    });
    // Decided, or not escalated: never listed.
    await request({ user_email: 'dan@example.com', decision: 'APPROVED' });
    await request({ user_email: 'eve@example.com', status: 'DRAFT' });

    const emails = async (query: string) => {
      const res = await get(`/admin/approvals?${query}`);
      expect(res.status).toBe(200);
      return res.body.items.map(
        (i: { userEmail: string }) => i.userEmail.split('@')[0],
      );
    };
    expect(await emails('')).toEqual(['ann', 'bob.ext', 'cat']);
    expect(await emails('order=desc')).toEqual(['cat', 'bob.ext', 'ann']);
    expect(await emails('sort=email&order=desc')).toEqual([
      'cat',
      'bob.ext',
      'ann',
    ]);
    expect(await emails('sort=duration&order=desc')).toEqual([
      'ann',
      'bob.ext',
      'cat',
    ]);
    expect(await emails('search=BOB')).toEqual(['bob.ext']);
    expect(await emails('search=%25')).toEqual([]);
    expect(await emails('source=imported')).toEqual(['bob.ext']);
    expect(await emails('source=portal')).toEqual(['ann', 'cat']);
    expect(await emails('directoryOutcome=TECHNICAL_KO')).toEqual(['cat']);
    expect(await emails('directoryOutcome=NONE')).toEqual(['bob.ext']);
    expect(await emails('accountType=external')).toEqual(['bob.ext', 'cat']);
    expect(await emails('accountType=internal')).toEqual(['ann']);
    expect(await emails('businessUnit=BU%201')).toEqual(['ann']);
    expect(await emails('division=D%201')).toEqual(['ann']);
    expect(await emails('site=S%202')).toEqual(['cat']);
    expect(await emails('duration=3M')).toEqual(['ann']);
    expect(await emails('from=2026-03-02&to=2026-03-02')).toEqual(['bob.ext']);
    expect(await emails('limit=1&offset=1')).toEqual(['bob.ext']);
    const page = await get('/admin/approvals?limit=1&search=example');
    expect(page.body).toMatchObject({ total: 3, limit: 1 });
  });

  it.each([
    ['colour=red', 'colour'],
    ['sort=colour', 'sort'],
    ['order=up', 'order'],
    ['source=paper', 'source'],
    ['accountType=robot', 'accountType'],
    ['from=2026-02-30', 'from'],
    ['to=yesterday', 'to'],
    ['site=a&site=b', 'site'],
    ['limit=1000', 'limit'],
    ['offset=99999999999999999999', 'offset'],
    [`search=${'x'.repeat(255)}`, 'search'],
    ['search=%00', 'search'],
  ])('answers 400 to %s', async (query, field) => {
    const { get } = await start();
    const res = await get(`/admin/approvals?${query}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'INVALID_REQUEST',
      details: { field },
    });
  });

  // Issue #138: an address searched for goes in the body, never in an address a server or a browser keeps.
  describe('the search by e-mail', () => {
    const rows = async () => {
      await request({ user_email: 'ann@example.com', duration_code: '3M' });
      await request({ user_email: 'bob.ext@example.com' });
      await request({ user_email: 'bobby@example.com' });
    };
    const logged: string[] = [];
    const log = (message: string) => void logged.push(message);
    const logger: LoggerService = {
      error: log,
      warn: log,
      info: log,
      debug: log,
      child: () => logger,
    };

    it('finds the requests of a part of an address, with the filters and the paging of the list', async () => {
      const plugin = await start({ logger });
      await rows();
      logged.length = 0;
      const find = async (body: object) => {
        const res = await plugin.post('/admin/approvals/search').send(body);
        expect(res.status).toBe(200);
        return res.body;
      };
      const names = (page: { items: Array<{ userEmail: string }> }) =>
        page.items.map(i => i.userEmail.split('@')[0]);
      expect(names(await find({ search: 'BOB' }))).toEqual([
        'bob.ext',
        'bobby',
      ]);
      expect(await find({ search: 'bob', limit: 1, offset: 1 })).toMatchObject({
        total: 2,
        limit: 1,
        offset: 1,
      });
      expect(names(await find({ search: 'example', duration: '3M' }))).toEqual([
        'ann',
      ]);
      expect(await find({ search: 'nobody@example.com' })).toMatchObject({
        items: [],
        total: 0,
      });
      expect(await find({ search: '%' })).toMatchObject({ total: 0 });
      expect(logged.filter(line => line.includes('@'))).toEqual([]);
    });

    it.each([
      [{}, 'search'],
      [{ search: '' }, 'search'],
      [{ search: 'a', colour: 'red' }, 'colour'],
      [{ search: 'a', limit: 1000 }, 'limit'],
      [{ search: 'a', offset: -1 }, 'offset'],
    ])('answers 400 to %j', async (body, field) => {
      const plugin = await start();
      const res = await plugin.post('/admin/approvals/search').send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'INVALID_REQUEST',
        details: { field },
      });
    });

    it('needs gca.admin.approvals.manage', async () => {
      const plugin = await start({ denied: [MANAGE] });
      const res = await plugin
        .post('/admin/approvals/search')
        .send({ search: 'ann' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });

  it('answers 404 for a request nobody escalated, and 400 for no id', async () => {
    const { get } = await start();
    const draft = await request({ user_email: OTHER, status: 'DRAFT' });
    for (const id of [draft, 999]) {
      const res = await get(`/admin/approvals/${id}`);
      expect(res.status).toBe(404);
    }
    expect((await get('/admin/approvals/abc')).status).toBe(400);
  });

  /** Records what reaches the hooks, the mail provider and the logs. */
  function recorders(failing = false) {
    const rejected: unknown[] = [];
    const sent: { event: string; to: string[]; text: string }[] = [];
    const logged: string[] = [];
    const log = (message: string) => {
      logged.push(message);
    };
    const logger: LoggerService = {
      error: log,
      warn: log,
      info: log,
      debug: log,
      child: () => logger,
    };
    const hooks = [
      {
        id: 'ticketing',
        async onRejected(event: unknown) {
          rejected.push(event);
          if (failing) throw new Error(`no ticket for ${OTHER}`);
        },
      },
    ];
    const notifications = {
      id: 'mail',
      async send(message: { event: string; to: string[]; text: string }) {
        sent.push(message);
        if (failing) throw new Error('relay down');
      },
    };
    return {
      options: { hooks, notifications, logger },
      rejected,
      logged,
      mails: () => sent.filter(m => m.event === 'requestRejected'),
    };
  }

  const REASON = 'No budget for <i>this</i> team.';
  const reject = (plugin: Plugin, id: number, email = ME, reason = REASON) =>
    plugin.post(`/admin/approvals/${id}/reject`, email).send({ reason });
  const audit = () =>
    db.knex('gca_audit_log').where({ action: 'request.reject' });

  it('rejects with a reason the requester reads, told once', async () => {
    const spy = recorders();
    const plugin = await start(spy.options);
    const id = await escalate(plugin);
    plugin.directory.gone.add(OTHER);

    const res = await reject(plugin, id, ME, `  ${REASON}  `);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id,
      status: 'REJECTED',
      decision: { decision: 'REJECTED', by: ME, reason: REASON },
    });
    const mine = await plugin.get('/me/status', OTHER);
    expect(mine.body).toMatchObject({
      state: 'REJECTED',
      rejections: [expect.objectContaining({ reason: REASON, decidedBy: ME })],
    });
    await plugin.settled();
    expect(spy.mails()).toEqual([
      expect.objectContaining({
        to: [OTHER],
        text: expect.stringContaining(`Reason: ${REASON}`),
      }),
    ]);
    expect(
      await db.knex('license_requests').where({ id }).first(),
    ).toMatchObject({ completed_at: expect.any(Date) });
    expect(spy.rejected).toEqual([
      {
        requestId: id,
        userEmail: OTHER,
        actor: ME,
        reason: REASON,
        at: expect.any(Date),
      },
    ]);
    expect(await audit()).toEqual([
      expect.objectContaining({
        actor: ME,
        target: OTHER,
        reason: REASON,
        details_json: { requestId: id, ownRequest: false },
      }),
    ]);
    expect((await plugin.get('/admin/approvals')).body.total).toBe(0);

    const again = await reject(plugin, id, OTHER);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe(
      `this request was already rejected by ${ME}`,
    );
    await plugin.settled();
    expect(spy.mails()).toHaveLength(1);
  });

  it('lets one of two administrators deciding at once win', async () => {
    const spy = recorders();
    const plugin = await start(spy.options);
    const id = await escalate(plugin);
    const answers = await Promise.all([
      reject(plugin, id, ME),
      reject(plugin, id, OTHER),
    ]);
    expect(answers.map(a => a.status).sort()).toEqual([200, 409]);
    expect(await audit()).toHaveLength(1);
    await plugin.settled();
    expect(spy.mails()).toHaveLength(1);
    expect(spy.rejected).toHaveLength(1);
  });

  it('marks an administrator deciding on their own request', async () => {
    const plugin = await start();
    const id = await escalate(plugin, ME);
    expect((await reject(plugin, id)).status).toBe(200);
    expect(await audit()).toEqual([
      expect.objectContaining({
        details_json: { requestId: id, ownRequest: true },
      }),
    ]);
  });

  it('leaves a request that already has a decision', async () => {
    const plugin = await start();
    const id = await escalate(plugin);
    // Approved and still being processed, as an approval will leave it.
    await db.knex('license_requests').where({ id }).update({
      decision: 'APPROVED',
      decided_at: new Date(),
      decision_by: OTHER,
    });
    const res = await reject(plugin, id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(
      `this request was already approved by ${OTHER}`,
    );
    expect(await audit()).toEqual([]);
  });

  it('writes no audit entry for a decision that does not commit', async () => {
    const plugin = await start();
    const id = await escalate(plugin);
    await db.knex.raw(`
      create function gca_test_fail_commit() returns trigger as $$
      begin raise exception 'commit refused (test)'; end $$ language plpgsql;
      create constraint trigger gca_test_fail_commit after update on license_requests
        deferrable initially deferred for each row execute function gca_test_fail_commit();
    `);
    expect((await reject(plugin, id)).status).toBe(500);
    expect(await audit()).toEqual([]);
    expect((await plugin.get('/admin/approvals')).body.total).toBe(1);
  });

  it.each([
    ['EXPIRED', 'this request expired without a decision'],
    ['ABANDONED', 'this request is not waiting for a decision anymore'],
  ])('answers 409 once the request is %s', async (status, message) => {
    const plugin = await start();
    const id = await escalate(plugin);
    await db.knex('license_requests').where({ id }).update({ status });
    const res = await reject(plugin, id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(message);
    expect(await audit()).toEqual([]);
  });

  it.each([
    ['no reason', {}],
    ['a blank reason', { reason: ' \n\u0000 ' }],
    ['a reason too long', { reason: 'x'.repeat(1001) }],
  ])('answers 400 to %s', async (_name, body) => {
    const plugin = await start();
    const id = await escalate(plugin);
    const res = await plugin.post(`/admin/approvals/${id}/reject`).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual({ field: 'reason' });
    expect((await plugin.get('/admin/approvals')).body.total).toBe(1);
  });

  it('answers 404 to the rejection of an unknown request or a draft', async () => {
    const plugin = await start();
    const draft = await request({ user_email: OTHER, status: 'DRAFT' });
    for (const id of [draft, 999])
      expect((await reject(plugin, id)).status).toBe(404);
  });

  it('decides nothing when the audit entry cannot be written', async () => {
    const spy = recorders();
    const plugin = await start(spy.options);
    const id = await escalate(plugin);
    await failAuditOf(db.knex, 'request.reject');
    expect((await reject(plugin, id)).status).toBe(500);
    expect((await plugin.get('/admin/approvals')).body.total).toBe(1);
    await plugin.settled();
    expect(spy.mails()).toEqual([]);
    expect(spy.rejected).toEqual([]);
  });

  it('keeps the decision when the hook and the e-mail fail, naming no address in the log', async () => {
    const spy = recorders(true);
    const plugin = await start(spy.options);
    const id = await escalate(plugin);
    spy.logged.length = 0;
    expect((await reject(plugin, id)).status).toBe(200);
    expect(
      await db.knex('license_requests').where({ id }).first(),
    ).toMatchObject({ status: 'REJECTED' });
    expect(spy.logged.join('\n')).toContain('ticketing.onRejected failed');
    expect(spy.logged.join('\n')).not.toContain('@example.com');
  });

  it('rejects in shadow mode, without sending anything', async () => {
    const spy = recorders();
    const plugin = await start({ ...spy.options, shadow: true });
    const id = await escalate(plugin);
    expect((await reject(plugin, id)).status).toBe(200);
    await plugin.settled();
    expect(spy.mails()).toEqual([]);
    expect(
      await db
        .knex('notifications')
        .where({ event_type: 'requestRejected' })
        .select('status'),
    ).toEqual([{ status: 'SHADOW_SKIPPED' }]);
  });

  it('refuses every route without the permission', async () => {
    const plugin = await start({ denied: [MANAGE] });
    const id = await escalate(plugin);
    for (const res of [
      await plugin.get('/admin/approvals'),
      await plugin.get(`/admin/approvals/${id}`),
      await plugin.post(`/admin/approvals/${id}/reject`).send({ reason: 'no' }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect(
      await db.knex('license_requests').where({ id }).first(),
    ).toMatchObject({ status: 'PENDING_ADMIN' });
  });
});
