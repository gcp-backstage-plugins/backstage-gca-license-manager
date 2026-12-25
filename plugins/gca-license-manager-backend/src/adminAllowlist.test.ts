// The authorised eligibility codes through the started plugin, live (issues #87 to #89).
import type { LoggerService } from '@backstage/backend-plugin-api';
import { mockCredentials } from '@backstage/backend-test-utils';
import { gcaLicenseManagerPermissions } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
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
    const google = fakeGoogle();
    const directory = fakeDirectory();
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const plugin = await startPlugin(
      { knex: db.knex, ...options },
      { directory, groups },
    );
    started.push(plugin);
    return { ...plugin, directory: directory.state, google };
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

  it('records each change in full, so that look-alike codes stay apart', async () => {
    const { post } = await start();
    await post('/admin/allowlist').send({
      codes: 'ENG-4711-X ENG-4811-X',
      description: 'Engineering',
    });
    await post('/admin/allowlist/remove').send({ codes: ['eng-4811-x'] });
    expect(
      (await audit()).map(a => [a.action, a.target, a.details_json]),
    ).toEqual([
      ['allowlist.add', 'eng-4711-x', { description: 'Engineering' }],
      ['allowlist.add', 'eng-4811-x', { description: 'Engineering' }],
      ['allowlist.remove', 'eng-4811-x', null],
    ]);
  });

  it('takes over a code the simulator had seeded, which then counts', async () => {
    const { post } = await start();
    await db.knex('allowed_eligibility_codes').insert({
      code: 'eng1',
      added_by: 'system:simulator',
      added_at: new Date('2020-01-01'),
    });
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
    expect((await rows())[0].added_at.getTime()).toBeGreaterThan(
      Date.now() - 60_000,
    );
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
        waitingRequests: 0,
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

  it('removes a code: its holder keeps the license until the re-check flags it', async () => {
    const { post, get, run, google } = await start();
    google.seats = 1;
    await run('subscription-refresh');
    await post('/admin/allowlist').send({ codes: 'ENG1' });
    for (const user of [ME, OTHER]) {
      const check = await post('/me/requests', user).send(CHECK);
      await post(`/me/requests/${check.body.requestId}/submit`, user);
    }
    // The next monthly check of the holder is overdue.
    await db.knex('license_assignments').update({
      assigned_at: new Date(Date.now() - 40 * 86_400_000),
    });

    // Issue #90: the list counts what the confirmation of a removal tells.
    expect((await get('/admin/allowlist')).body.items).toEqual([
      expect.objectContaining({ activeLicenses: 1, waitingRequests: 1 }),
    ]);

    const res = await post('/admin/allowlist/remove').send({
      codes: [' ENG1 ', 'eng1', 'gone'],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      removed: [{ code: 'eng1', activeLicenses: 1, waitingRequests: 1 }],
      notFound: ['gone'],
    });
    expect(await rows()).toEqual([]);
    expect((await audit()).map(a => [a.action, a.actor, a.target])).toEqual([
      ['allowlist.add', ME, 'eng1'],
      ['allowlist.remove', ME, 'eng1'],
    ]);

    await run('directory-recheck');
    expect(await db.knex('license_assignments').first()).toMatchObject({
      dir_check_result: 'INELIGIBLE',
      ended_at: null,
    });
    expect([...google.licensed]).toEqual([ME]);
  });

  it('removes several codes in one call, each with its audit entry', async () => {
    const { post } = await start();
    await post('/admin/allowlist').send({ codes: 'ops1 ENG-4711-X kept .' });
    const res = await post('/admin/allowlist/remove').send({
      codes: ['OPS1', 'eng-4711-x', '.'],
    });
    expect(res.body).toEqual({
      removed: [
        { code: '.', activeLicenses: 0, waitingRequests: 0 },
        { code: 'eng-4711-x', activeLicenses: 0, waitingRequests: 0 },
        { code: 'ops1', activeLicenses: 0, waitingRequests: 0 },
      ],
      notFound: [],
    });
    expect((await rows()).map(r => r.code)).toEqual(['kept']);
    expect(
      (await audit())
        .filter(a => a.action === 'allowlist.remove')
        .map(a => [a.actor, a.target]),
    ).toEqual([
      [ME, '.'],
      [ME, 'eng-4711-x'],
      [ME, 'ops1'],
    ]);
  });

  it('removes a code whatever the format configured today', async () => {
    const { post } = await start();
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'two words', added_by: 'system:test' });
    const res = await post('/admin/allowlist/remove').send({
      codes: ['two words'],
    });
    expect(res.body.removed).toEqual([
      expect.objectContaining({ code: 'two words' }),
    ]);
  });

  it('counts delayed requests with the waiting ones', async () => {
    const { post } = await start();
    await post('/admin/allowlist').send({ codes: 'eng1' });
    await db.knex('license_requests').insert({
      user_email: OTHER,
      status: 'BUFFERED',
      duration_code: '1M',
      dir_snapshot_json: JSON.stringify({ eligibilityCode: ' ENG1 ' }),
    });
    const res = await post('/admin/allowlist/remove').send({ codes: ['eng1'] });
    expect(res.body.removed).toEqual([
      { code: 'eng1', activeLicenses: 0, waitingRequests: 1 },
    ]);
  });

  it('removes nothing when the counts fail', async () => {
    const { post } = await start();
    await post('/admin/allowlist').send({ codes: 'eng1' });
    await db.knex.raw(
      'ALTER TABLE license_requests RENAME COLUMN dir_snapshot_json TO gone',
    );
    const res = await post('/admin/allowlist/remove').send({ codes: ['eng1'] });
    expect(res.status).toBe(500);
    expect(await rows()).toHaveLength(1);
    expect((await audit()).map(a => a.action)).toEqual(['allowlist.add']);
  });

  // "é" composed (NFC) and decomposed (NFD): two spellings that look the same.
  const NFC = 'caf\u00e9';
  const NFD = 'cafe\u0301';

  it('matches a code whatever its Unicode composition', async () => {
    const plugin = await start();
    const { post } = plugin;
    const added = await post('/admin/allowlist').send({ codes: NFD });
    expect(added.body.added).toEqual([NFC]);
    expect(
      (await post('/admin/allowlist').send({ codes: NFC })).body.existing,
    ).toEqual([NFC]);
    plugin.directory.code = NFD.toUpperCase();
    expect((await post('/me/requests').send(CHECK)).body).toMatchObject({
      outcome: 'DRAFT',
    });
    const res = await post('/admin/allowlist/remove').send({ codes: [NFD] });
    expect(res.body.removed).toEqual([expect.objectContaining({ code: NFC })]);
    expect(await rows()).toEqual([]);
  });

  it('keeps accepting a code stored decomposed or with an invisible character, and removes it', async () => {
    const plugin = await start();
    const { post } = plugin;
    const hidden = 'eng\u200b1';
    await db
      .knex('allowed_eligibility_codes')
      .insert([NFD, hidden].map(code => ({ code, added_by: 'system:test' })));
    for (const [code, user] of [
      [NFD, ME],
      [hidden, OTHER],
    ]) {
      plugin.directory.code = code;
      expect((await post('/me/requests', user).send(CHECK)).body).toMatchObject(
        { outcome: 'DRAFT' },
      );
    }
    const res = await post('/admin/allowlist/remove').send({
      codes: [NFC, hidden],
    });
    expect(res.body.notFound).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it.each([
    ['offset=99999999999999999999', 'offset'],
    ['offset=-1', 'offset'],
    ['offset=1.5', 'offset'],
    ['offset=1&offset=2', 'offset'],
    ['limit=0', 'limit'],
    ['limit=1001', 'limit'],
    ['page=2', 'page'],
  ])('answers 400 to %s', async (query, field) => {
    const { get } = await start();
    const res = await get(`/admin/allowlist?${query}`);
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual({ field });
  });

  it('takes the configured format into account for the empty list', async () => {
    const policy = { eligibility: { codePattern: '^[A-Z]{3}[0-9]$' } };
    await start({ policy });
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'old-format', added_by: 'system:test' });
    const log = recorder();
    const { get, post } = await start({ policy, logger: log.logger });
    expect(log.empty()).toHaveLength(1);
    expect((await get('/admin/allowlist')).body.noUsableCode).toBe(true);
    // Stored in lower case: the directory's own spelling may fit.
    await post('/admin/allowlist').send({ codes: 'ENG1' });
    expect((await get('/admin/allowlist')).body.noUsableCode).toBe(false);
  });

  it.each([
    ['no codes field', {}],
    ['an empty list', { codes: [] }],
    ['a text instead of a list', { codes: 'eng1' }],
    ['an empty code', { codes: ['eng1', ' '] }],
    ['a code over the length cap', { codes: ['eng1', 'x'.repeat(129)] }],
    ['a control character', { codes: ['eng1', 'a\u0000b'] }],
    ['a lone surrogate', { codes: ['eng1', '\ud800'] }],
    ['too many codes', { codes: Array.from({ length: 201 }, () => 'eng1') }],
  ])('removes nothing for %s', async (_name, body) => {
    const { post } = await start();
    await post('/admin/allowlist').send({ codes: 'eng1' });
    const res = await post('/admin/allowlist/remove').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(String(res.body.error.details.field)).toMatch(/^codes/);
    expect(await rows()).toHaveLength(1);
  });

  it('keeps the code when the audit entry cannot be written', async () => {
    const { post } = await start();
    await post('/admin/allowlist').send({ codes: 'eng1 eng2' });
    await failAuditOf(db.knex, 'allowlist.remove');
    const res = await post('/admin/allowlist/remove').send({
      codes: ['eng1', 'eng2'],
    });
    expect(res.status).toBe(500);
    expect(await rows()).toHaveLength(2);
  });

  it.each([
    ['no code', { codes: ' ,; ' }, 'codes'],
    ['no codes field', {}, 'codes'],
    ['a list of codes', { codes: ['a'] }, 'codes'],
    ['a code over the length cap', { codes: `ok ${'x'.repeat(129)}` }, 'codes'],
    ['a control character', { codes: 'ok a\u0000b' }, 'codes'],
    ['a lone surrogate', { codes: 'ok a\ud800' }, 'codes'],
    ['an invisible character', { codes: 'ok a\u200bb' }, 'codes'],
    ['a direction mark', { codes: 'ok a\u202eb' }, 'codes'],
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

  /** A logger that keeps the warnings of the plugin. */
  function recorder() {
    const warnings: string[] = [];
    const logger: LoggerService = {
      error: () => {},
      warn: message => {
        warnings.push(message);
      },
      info: () => {},
      debug: () => {},
      child: () => logger,
    };
    const empty = () =>
      warnings.filter(w => w.includes('no authorised eligibility code'));
    return { logger, warnings, empty };
  }

  it('warns at a live start, and in the list, while no code counts', async () => {
    const log = recorder();
    const { post, get } = await start({ logger: log.logger });
    expect(log.empty()).toHaveLength(1);
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'sim1', added_by: 'system:simulator' });
    expect((await get('/admin/allowlist')).body.noUsableCode).toBe(true);
    await post('/admin/allowlist').send({ codes: 'eng1' });
    expect((await get('/admin/allowlist')).body.noUsableCode).toBe(false);
    await post('/admin/allowlist/remove').send({ codes: ['eng1'] });
    expect((await get('/admin/allowlist')).body.noUsableCode).toBe(true);
  });

  it('warns at a live start whose only codes are the simulator ones', async () => {
    const first = await start();
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'sim1', added_by: 'system:simulator' });
    const log = recorder();
    await start({ logger: log.logger });
    expect(log.empty()).toHaveLength(1);

    await first.post('/admin/allowlist').send({ codes: 'eng1' });
    const later = recorder();
    await start({ logger: later.logger });
    expect(later.empty()).toEqual([]);
  });

  it('says nothing of an empty list in shadow mode', async () => {
    const log = recorder();
    const { get } = await start({
      shadow: true,
      directory: 'simulated',
      logger: log.logger,
    });
    await db.knex('allowed_eligibility_codes').delete();
    expect((await get('/admin/allowlist')).body.noUsableCode).toBe(false);
    expect(log.empty()).toEqual([]);
  });

  it('starts although the codes cannot be counted', async () => {
    await start();
    await db.knex.raw('ALTER TABLE allowed_eligibility_codes RENAME TO gone');
    const log = recorder();
    const { get } = await start({ logger: log.logger });
    expect(log.warnings).toContain(
      'the authorised eligibility codes could not be counted (allowlist database error (42P01))',
    );
    expect((await get('/admin/allowlist')).status).toBe(500);
  });

  it('refuses every route without the permission, before reading the body', async () => {
    const { post, get, anonymous } = await start({ denied: [MANAGE] });
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'ops1', added_by: 'system:test' });
    const calls = [
      get('/admin/allowlist'),
      post('/admin/allowlist/remove').send({ codes: ['ops1'] }),
      post('/admin/allowlist').send({ codes: 'eng1' }),
      post('/admin/allowlist')
        .set('content-type', 'application/json')
        .send('{"codes":'),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect(await rows()).toHaveLength(1);
    const res = await anonymous().get(
      '/api/gca-license-manager/v1/admin/allowlist',
    );
    // Which of the two the barrier of the test backend answers is issue #57.
    expect([401, 403]).toContain(res.status);
  });

  // Issue #90: the admin page asks what the caller may do before it offers or opens a view.
  it('tells an administrator the views to offer, with the label of the codes and the shadow mode', async () => {
    const { get } = await start({ shadow: true });
    const res = await get('/admin/capabilities');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      permissions: expect.arrayContaining([MANAGE, 'gca.admin.audit.read']),
      codeLabel: 'Eligibility code',
      shadowMode: true,
      rejectionEmail: true,
      closeEmail: true,
      // Issue #93: what an approval may give, without asking the user routes.
      durations: expect.arrayContaining([{ code: '1M', label: '1 month' }]),
    });
    expect(res.body.durations.map((d: { code: string }) => d.code)).toEqual([
      '7d',
      '1M',
      '3M',
      '6M',
      '1Y',
    ]);
    expect(res.body.permissions).not.toContain('gca.license.self.read');
  });

  it('leaves out a permission the policy refuses, and says a live plugin is not in shadow mode', async () => {
    const { get } = await start({ denied: [MANAGE] });
    const res = await get('/admin/capabilities');
    expect(res.body.permissions).toContain('gca.admin.audit.read');
    expect(res.body.permissions).not.toContain(MANAGE);
    expect(res.body.shadowMode).toBe(false);
  });

  // The page must not promise an e-mail that the settings switch off.
  it('says when no e-mail goes out for a rejection', async () => {
    const { get } = await start({
      config: { notifications: { events: { requestRejected: false } } },
    });
    const res = await get('/admin/capabilities');
    expect(res.body.rejectionEmail).toBe(false);
  });

  it('answers a user without any administration permission with nothing, not even the shadow mode', async () => {
    const { get, anonymous } = await start({
      shadow: true,
      denied: gcaLicenseManagerPermissions.map(p => p.name),
    });
    const res = await get('/admin/capabilities');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      permissions: [],
      codeLabel: 'Eligibility code',
      shadowMode: false,
      rejectionEmail: false,
      closeEmail: false,
      durations: [],
    });
    const none = await anonymous()
      .get('/api/gca-license-manager/v1/admin/capabilities')
      .set('authorization', mockCredentials.none.header());
    expect(none.status).toBe(401);
  });
});
