// The authorised eligibility codes through the started plugin, live (issues #87 to #89).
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

const MANAGE = 'gca.admin.allowlist.manage';

describeWithDatabase('authorised eligibility codes (PostgreSQL 16)', () => {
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
    return { ...plugin, directory };
  }

  const rows = () => db.knex('allowed_eligibility_codes').orderBy('code');
  const audit = () =>
    db
      .knex('gca_audit_log')
      .where('action', 'like', 'allowlist.%')
      .orderBy('id');

  it('a code added through the API approves a request on its own', async () => {
    const { post, run } = await start();
    await run('subscription-refresh');
    const added = await post('/admin/allowlist').send({
      codes: ' ENG1 ',
      description: 'Engineering',
    });
    expect(added.status).toBe(200);
    expect(added.body).toEqual({ added: ['eng1'], existing: [] });

    const check = await post('/me/requests', OTHER).send(CHECK);
    expect(check.body).toMatchObject({ outcome: 'DRAFT' });
    const submit = await post(
      `/me/requests/${check.body.requestId}/submit`,
      OTHER,
    );
    expect(submit.body).toMatchObject({ outcome: 'ASSIGNED' });
  });

  it('adds several codes once each and leaves the existing ones unchanged', async () => {
    const { post } = await start();
    await post('/admin/allowlist').send({ codes: 'A1', description: 'first' });
    const res = await post('/admin/allowlist').send({
      codes: 'a1, B2;c3\tb2\r\nC3',
      description: 'second',
    });
    expect(res.body).toEqual({ added: ['b2', 'c3'], existing: ['a1'] });
    expect(await rows()).toEqual([
      expect.objectContaining({
        code: 'a1',
        description: 'first',
        added_by: ME,
      }),
      expect.objectContaining({ code: 'b2', description: 'second' }),
      expect.objectContaining({ code: 'c3', description: 'second' }),
    ]);
    const again = await post('/admin/allowlist').send({ codes: 'b2' });
    expect(again.body).toEqual({ added: [], existing: ['b2'] });
    expect((await audit()).map(a => [a.action, a.actor, a.target])).toEqual([
      ['allowlist.add', ME, 'a1'],
      ['allowlist.add', ME, 'b2'],
      ['allowlist.add', ME, 'c3'],
    ]);
  });

  it('keeps a long code out of the audit log', async () => {
    const { post } = await start();
    await post('/admin/allowlist').send({ codes: 'ENG-4711-X' });
    const [row] = await audit();
    expect(row.target).toBe('en••••••-x');
    expect(JSON.stringify(row)).not.toContain('eng-4711-x');
  });

  it('takes over a code the simulator had seeded, which then counts', async () => {
    const { post } = await start();
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'system:simulator' });
    expect((await post('/me/requests').send(CHECK)).body).toMatchObject({
      outcome: 'DIRECTORY_KO',
    });

    const res = await post('/admin/allowlist').send({
      codes: 'ENG1',
      description: 'Engineering',
    });
    expect(res.body).toEqual({ added: ['eng1'], existing: [] });
    expect(await rows()).toEqual([
      expect.objectContaining({ added_by: ME, description: 'Engineering' }),
    ]);
    expect((await post('/me/requests', OTHER).send(CHECK)).body).toMatchObject({
      outcome: 'DRAFT',
    });
  });

  it('lists the codes in pages, with their active licenses and the ignored ones', async () => {
    const { post, get } = await start();
    await post('/admin/allowlist').send({ codes: 'eng1 ops2' });
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'sim1', added_by: 'system:simulator' });
    await db.knex('subscriptions').insert({
      id: 'o-1',
      state: 'ACTIVE',
      is_current: false,
    });
    const license = (user_email: string, ended: boolean) => ({
      user_email,
      subscription_id: 'o-1',
      source: 'AUTO',
      duration_code: '1M',
      eligibility_code: 'ENG1',
      assigned_at: new Date(),
      expires_at: new Date(Date.now() + 86_400_000),
      ...(ended ? { ended_at: new Date(), end_reason: 'EXPIRED' } : {}),
    });
    await db
      .knex('license_assignments')
      .insert([license(ME, false), license(OTHER, true)]);

    const res = await get('/admin/allowlist');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 3, limit: 50, offset: 0 });
    expect(res.body.items).toEqual([
      {
        code: 'eng1',
        description: '',
        addedBy: ME,
        addedAt: expect.any(String),
        activeLicenses: 1,
        ignored: false,
      },
      expect.objectContaining({ code: 'ops2', activeLicenses: 0 }),
      expect.objectContaining({ code: 'sim1', ignored: true }),
    ]);
    const page = await get('/admin/allowlist?limit=1&offset=1');
    expect(page.body).toMatchObject({ total: 3, limit: 1, offset: 1 });
    expect(page.body.items.map((i: { code: string }) => i.code)).toEqual([
      'ops2',
    ]);
  });

  it.each([
    ['no code', { codes: ' ,; ' }, 'codes'],
    ['no codes field', {}, 'codes'],
    ['a list of codes', { codes: ['a'] }, 'codes'],
    ['a code over the length cap', { codes: `ok ${'x'.repeat(129)}` }, 'codes'],
    ['a control character', { codes: 'ok a\u0000b' }, 'codes'],
    ['a dot segment, which no URL can name', { codes: 'ok ..' }, 'codes'],
    [
      'too many codes',
      { codes: Array.from({ length: 201 }, (_, i) => `c${i}`).join(' ') },
      'codes',
    ],
    [
      'a long description',
      { codes: 'ok', description: 'x'.repeat(201) },
      'description',
    ],
  ])('refuses %s', async (_name, body, field) => {
    const { post } = await start();
    const res = await post('/admin/allowlist').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'INVALID_REQUEST',
      details: { field },
    });
    expect(await rows()).toEqual([]);
  });

  it('writes nothing when the audit entry cannot be written', async () => {
    const { post } = await start();
    await failAuditOf(db.knex, 'allowlist.add');
    const res = await post('/admin/allowlist').send({ codes: 'ENG-4711-X' });
    expect(res.status).toBe(500);
    expect(await rows()).toEqual([]);
  });

  it('answers 413 and 400 for a body it cannot read', async () => {
    const { post } = await start();
    const large = await post('/admin/allowlist').send({
      codes: 'x '.repeat(40_000),
    });
    expect(large.status).toBe(413);
    expect(large.body.error.details).toEqual({ reason: 'body-too-large' });
    const bad = await post('/admin/allowlist')
      .set('content-type', 'application/json')
      .send('{"codes":');
    expect(bad.status).toBe(400);
    expect(bad.body.error.details).toEqual({ reason: 'malformed-body' });
  });

  it('refuses every route without the permission, before reading the body', async () => {
    const { post, get, anonymous } = await start({ denied: [MANAGE] });
    const calls = [
      get('/admin/allowlist'),
      post('/admin/allowlist').send({ codes: 'eng1' }),
      post('/admin/allowlist')
        .set('content-type', 'application/json')
        .send('{"codes":'),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect(await rows()).toEqual([]);
    const res = await anonymous().get(
      '/api/gca-license-manager/v1/admin/allowlist',
    );
    // Which of the two the barrier of the test backend answers is issue #57.
    expect([401, 403]).toContain(res.status);
  });
});
