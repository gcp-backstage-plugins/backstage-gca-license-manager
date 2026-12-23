// Waiting escalations through the started plugin, live (issues #91 and #92). ME administers, OTHER asks.
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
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

  async function start(options: Partial<StartOptions> = {}) {
    fakeGoogle();
    const directory = fakeDirectory();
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
    };
    expect(list.body.items).toEqual([item]);
    const detail = await plugin.get(`/admin/approvals/${id}`);
    expect(detail.body).toEqual({ ...item, history: [] });
    expect(plugin.directory.lookups).toHaveLength(lookups);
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

  it('answers 404 for a request nobody escalated, and 400 for no id', async () => {
    const { get } = await start();
    const draft = await request({ user_email: OTHER, status: 'DRAFT' });
    for (const id of [draft, 999]) {
      const res = await get(`/admin/approvals/${id}`);
      expect(res.status).toBe(404);
    }
    expect((await get('/admin/approvals/abc')).status).toBe(400);
  });

  it('refuses every route without the permission', async () => {
    const plugin = await start({ denied: [MANAGE] });
    const id = await escalate(plugin);
    for (const res of [
      await plugin.get('/admin/approvals'),
      await plugin.get(`/admin/approvals/${id}`),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });
});
