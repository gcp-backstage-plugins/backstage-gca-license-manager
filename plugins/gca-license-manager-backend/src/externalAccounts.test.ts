// External accounts recognised by e-mail patterns and directory rules (issue #117), through the started plugin, live,
// with fakes at the Google, directory, groups and mail boundaries only.
import { mockServices } from '@backstage/backend-test-utils';
import type { GcaNotification } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  CHECK,
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ME,
  OTHER,
  StartOptions,
  startPlugin,
  CHECKED,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const ADMINS = 'gca-admins@example.com';
const ADMIN = 'alice.admin@example.com';
const RAW = 'agency-worker';
const EXTERNAL_MESSAGE =
  'External accounts are never approved automatically. You can escalate your request to an administrator.';
const UNKNOWN_MESSAGE =
  'Your account could not be confirmed as internal, so it cannot be approved automatically. You can escalate your request to an administrator.';
const RULE = 'policy.accounts.externalDirectoryRules[0] (employeeType)';
const accounts = (value: Record<string, unknown>) => ({
  policy: { accounts: value },
});
const byRule = (extra: Record<string, unknown> = {}) =>
  accounts({
    externalDirectoryRules: [
      { attribute: 'employeeType', values: [RAW], ...extra },
    ],
  });
const STRICT = byRule({ internalValues: ['employee'] });

describeWithDatabase('external accounts (PostgreSQL 16)', () => {
  let db: TestDatabase;
  let google: ReturnType<typeof fakeGoogle>;
  let directory: ReturnType<typeof fakeDirectory>;
  let logger: ReturnType<typeof mockServices.logger.mock>;
  let mails: GcaNotification[];
  let stops: Array<() => Promise<void>>;

  beforeEach(async () => {
    db = await createTestDatabase();
    google = fakeGoogle();
    directory = fakeDirectory();
    logger = mockServices.logger.mock();
    logger.child.mockReturnValue(logger);
    mails = [];
    stops = [];
  });
  afterEach(async () => {
    for (const stop of stops) await stop();
    jest.restoreAllMocks();
    await db.drop();
  });

  async function start(
    config: Record<string, unknown>,
    opts: Partial<StartOptions> = {},
  ) {
    const groups = createSimulatedCloudIdentityGroupsClient({
      [GROUP]: [],
      [ADMINS]: [ADMIN],
    });
    const plugin = await startPlugin(
      {
        knex: db.knex,
        features: [logger.factory],
        notifications: {
          id: 'test-mail',
          async send(m: GcaNotification) {
            mails.push(m);
          },
        },
        config: { roles: { adminGroups: [ADMINS] }, ...config },
        ...opts,
      },
      { directory, groups },
    );
    stops.push(plugin.stop);
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'system:test' })
      .onConflict('code')
      .ignore();
    await plugin.run('subscription-refresh');
    await plugin.settled();
    return plugin;
  }

  const attribute = (email: string, employeeType: string) =>
    directory.state.attributesOf.set(email, { employeeType });
  const stored = (email = ME) =>
    db
      .knex('license_requests')
      .where({ user_email: email })
      .orderBy('id', 'desc')
      .first();
  const logged = () =>
    [logger.debug, logger.info, logger.warn, logger.error]
      .flatMap(f => f.mock.calls)
      .map(c => JSON.stringify(c))
      .join('\n');
  const warnings = (setting: string) =>
    logger.warn.mock.calls
      .map(c => String(c[0]))
      .filter(m => m.includes(setting));

  it('refuses an address a pattern matches, after asking the directory', async () => {
    const { post } = await start(
      accounts({ externalEmailPatterns: ['*.contract@*', 'JANE.*@*'] }),
    );
    const res = await post('/me/requests').send(CHECK);
    expect(res.body).toMatchObject({
      outcome: 'DIRECTORY_KO',
      message: EXTERNAL_MESSAGE,
    });
    expect(directory.state.lookups).toEqual([ME]);
    const row = await stored();
    expect(row).toMatchObject({
      dir_reason_code: 'EXTERNAL_ACCOUNT',
      dir_reason: EXTERNAL_MESSAGE,
    });
    expect(row.dir_snapshot_json).toEqual({
      isExternal: true,
      externalBy: ['policy.accounts.externalEmailPatterns[1]'],
      status: 'ACTIVE',
      eligibilityCode: 'ENG1',
      at: expect.any(String),
    });
  });

  it('refuses an account a directory rule matches, keeping the raw value to itself', async () => {
    attribute(ME, ` ${RAW.toUpperCase()} `);
    const { post } = await start(byRule());
    const res = await post('/me/requests').send(CHECK);
    expect(res.body).toMatchObject({
      outcome: 'DIRECTORY_KO',
      message: EXTERNAL_MESSAGE,
    });
    const row = await stored();
    expect(row.dir_snapshot_json).toMatchObject({
      isExternal: true,
      externalBy: [RULE],
    });
    expect(JSON.stringify(row).toLowerCase()).not.toContain(RAW);
    expect(logged().toLowerCase()).not.toContain(RAW);
  });

  it('approves a declared internal value and says so', async () => {
    attribute(ME, 'Employee');
    const { post } = await start(STRICT);
    expect((await post('/me/requests').send(CHECK)).body.outcome).toBe('DRAFT');
    expect((await stored()).dir_snapshot_json).toMatchObject({
      isExternal: false,
    });
  });

  it('sends an undeclared value to an administrator, with one warning naming the setting', async () => {
    attribute(ME, 'apprentice');
    const { post } = await start(STRICT);
    for (let i = 0; i < 2; i++) {
      expect((await post('/me/requests').send(CHECK)).body).toMatchObject({
        outcome: 'DIRECTORY_KO',
        message: UNKNOWN_MESSAGE,
      });
    }
    expect(await stored()).toMatchObject({
      dir_reason_code: 'EXTERNAL_STATUS_UNKNOWN',
    });
    expect(warnings(RULE)).toHaveLength(1);
    expect(logged()).not.toContain('apprentice');
    expect(logged()).not.toContain(ME);
  });

  it('without internal values, blocks nothing and warns once per value', async () => {
    attribute(ME, 'apprentice');
    const { post } = await start(byRule());
    for (let i = 0; i < 2; i++)
      expect((await post('/me/requests').send(CHECK)).body.outcome).toBe(
        'DRAFT',
      );
    expect(warnings(RULE)).toHaveLength(1);
    attribute(ME, 'trainee');
    await post('/me/requests').send(CHECK);
    expect(warnings(RULE)).toHaveLength(2);
    expect(logged()).not.toMatch(/apprentice|trainee/);
  });

  it('warns about a value of the external flag it does not know, and trims it', async () => {
    directory.state.attributesOf.set(ME, { isExternal: 'contractor' });
    directory.state.attributesOf.set(OTHER, { isExternal: ' true ' });
    const { post } = await start({});
    expect((await post('/me/requests').send(CHECK)).body.outcome).toBe('DRAFT');
    expect(warnings('directory.fieldMapping.isExternal')).toHaveLength(1);
    expect((await post('/me/requests', OTHER).send(CHECK)).body).toMatchObject({
      outcome: 'DIRECTORY_KO',
      message: EXTERNAL_MESSAGE,
    });
    expect(logged()).not.toContain('contractor');
  });

  it('tells the administrators which setting matched an escalated request', async () => {
    attribute(ME, RAW);
    const plugin = await start(byRule());
    const { requestId } = (await plugin.post('/me/requests').send(CHECK)).body;
    await plugin.post(`/me/requests/${requestId}/escalate`).send({
      orgUnit: 'A',
      project: 'B',
      reason: 'I need it for a migration project',
    });
    await plugin.settled();
    const text = mails.find(m => m.event === 'adminNewEscalation')?.text;
    expect(text).toContain('(external account)');
    expect(text).toContain(`Setting: ${RULE}`);
    expect(text).not.toContain(RAW);
  });

  it('flags a holder who now matches and removes nothing', async () => {
    attribute(ME, 'employee');
    const first = await start(STRICT);
    const { requestId } = (await first.post('/me/requests').send(CHECK)).body;
    await first.post(`/me/requests/${requestId}/submit`).send({});
    await first.settled();
    await db
      .knex('license_assignments')
      .update({ assigned_at: new Date(Date.now() - 40 * 24 * 3600 * 1000) });
    attribute(ME, RAW);
    await first.run('directory-recheck');
    const held = await db.knex('license_assignments').first();
    expect(held).toMatchObject({
      ended_at: null,
      dir_check_result: 'INELIGIBLE',
      ineligible_reason: `${EXTERNAL_MESSAGE} (${RULE})`,
    });
    expect(google.licensed.has(ME)).toBe(true);
  });

  it('does not let a draft validated before the pattern was set be submitted', async () => {
    const before = await start({});
    const { requestId } = (await before.post('/me/requests').send(CHECK)).body;
    stops.pop();
    await before.stop();
    const after = await start(
      accounts({ externalEmailPatterns: ['jane.*@*'] }),
    );
    const res = await after.post(`/me/requests/${requestId}/submit`).send({});
    expect(res.status).toBe(409);
    expect(await db.knex('license_assignments')).toEqual([]);
    expect(google.licensed.has(ME)).toBe(false);
  });

  it('closes a waiting request no real directory had checked when its account is external', async () => {
    attribute(ME, RAW);
    const plugin = await start(byRule());
    const enqueued = new Date(Date.UTC(2030, 0, 1));
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: ME,
        status: 'QUEUED',
        duration_code: '1M',
        dir_outcome: 'OK',
        training_ack: true,
        queued_at: enqueued,
      })
      .returning('id');
    await db.knex('queue_entries').insert({
      request_id: id,
      user_email: ME,
      priority: 0,
      enqueued_at: enqueued,
    });
    await plugin.run('queue');
    await plugin.settled();
    expect(await stored()).toMatchObject({
      status: 'DIRECTORY_KO',
      dir_reason_code: 'EXTERNAL_ACCOUNT',
    });
    expect(google.licensed.has(ME)).toBe(false);
  });

  const ESCALATION = {
    orgUnit: 'A',
    project: 'B',
    reason: 'I need it for a migration project',
  };
  async function escalated(
    plugin: Awaited<ReturnType<typeof start>>,
    email: string,
  ) {
    const { requestId } = (await plugin.post('/me/requests', email).send(CHECK))
      .body;
    await plugin
      .post(`/me/requests/${requestId}/escalate`, email)
      .send(ESCALATION);
    return Number(requestId);
  }
  /** The account type of an escalated request, as shown and as each filter finds it. */
  async function accountType(
    plugin: Awaited<ReturnType<typeof start>>,
    id: number,
  ) {
    const found = async (type: string) =>
      (
        await plugin.get(`/admin/approvals?accountType=${type}`)
      ).body.items.some((i: { id: number }) => i.id === id);
    return {
      shown: (await plugin.get(`/admin/approvals/${id}`)).body.directory
        .accountType,
      external: await found('external'),
      internal: await found('internal'),
    };
  }
  const EXTERNAL = { shown: 'external', external: true, internal: false };
  const INTERNAL = { shown: 'internal', external: false, internal: true };

  it.each([
    ['a pattern', accounts({ externalEmailPatterns: ['jane.*@*'] }), EXTERNAL],
    ['a directory rule', byRule(), EXTERNAL],
    ['a declared internal value', STRICT, INTERNAL],
  ])(
    'shows and filters the account type %s decided',
    async (_name, config, expected) => {
      attribute(ME, expected === EXTERNAL ? RAW : 'employee');
      if (expected === INTERNAL) directory.state.noCode.add(ME);
      const plugin = await start(config);
      const id = await escalated(plugin, ME);
      expect(await accountType(plugin, id)).toEqual(expected);
    },
  );

  it('keeps the account type a check stored when the settings change', async () => {
    directory.state.noCode.add(ME);
    directory.state.attributes = { isExternal: 'no' };
    const before = await start({});
    const id = await escalated(before, ME);
    stops.pop();
    await before.stop();
    const after = await start(accounts({ externalEmailSuffix: '.doe' }));
    expect(await accountType(after, id)).toEqual(INTERNAL);
  });

  it('judges the address of a request that no check stored a verdict for', async () => {
    const plugin = await start(accounts({ externalEmailSuffix: '.doe' }));
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: ME,
        status: 'PENDING_ADMIN',
        duration_code: '1M',
        escalation_reason: 'because of reasons',
        escalated_at: new Date(),
      })
      .returning('id');
    expect(await accountType(plugin, Number(id))).toEqual(EXTERNAL);
  });

  it('judges the address in the e-mail of a request never checked', async () => {
    const plugin = await start(
      accounts({ externalEmailPatterns: ['jane.*@*'] }),
    );
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: ME,
        status: 'DIRECTORY_KO',
        ...CHECKED,
        duration_code: '1M',
        dir_outcome: 'FUNCTIONAL_KO',
      })
      .returning('id');
    await plugin.post(`/me/requests/${id}/escalate`).send(ESCALATION);
    await plugin.settled();
    const text = mails.find(m => m.event === 'adminNewEscalation')?.text;
    expect(text).toContain('(external account)');
    expect(text).toContain('Setting: policy.accounts.externalEmailPatterns[0]');
  });

  it('takes a waiting external account the directory lost off the list, for good', async () => {
    const plugin = await start(
      accounts({ externalEmailPatterns: ['john.*@*'] }),
    );
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: OTHER,
        status: 'QUEUED',
        duration_code: '1M',
        dir_outcome: 'OK',
        training_ack: true,
        queued_at: new Date(Date.UTC(2030, 0, 1)),
      })
      .returning('id');
    await db.knex('queue_entries').insert({
      request_id: id,
      user_email: OTHER,
      priority: 0,
      enqueued_at: new Date(Date.UTC(2030, 0, 1)),
    });
    directory.state.gone.add(OTHER);
    await plugin.run('queue');
    await plugin.settled();
    expect(await stored(OTHER)).toMatchObject({
      status: 'DIRECTORY_KO',
      dir_reason_code: 'ACCOUNT_NOT_FOUND',
    });
    const me = await plugin.get('/me/status', OTHER);
    expect(me.body.request).toMatchObject({ canEscalate: false });
  });

  it('waits for the directory for an external address too', async () => {
    const plugin = await start(
      accounts({ externalEmailPatterns: ['john.*@*'] }),
    );
    for (const [minute, email] of [ME, OTHER].entries()) {
      const at = new Date(Date.UTC(2030, 0, 1, 0, minute));
      const [{ id }] = await db
        .knex('license_requests')
        .insert({
          user_email: email,
          status: 'QUEUED',
          duration_code: '1M',
          dir_outcome: 'OK',
          training_ack: true,
          queued_at: at,
        })
        .returning('id');
      await db.knex('queue_entries').insert({
        request_id: id,
        user_email: email,
        priority: 0,
        enqueued_at: at,
      });
    }
    directory.state.down = true;
    await plugin.run('queue');
    await plugin.settled();
    expect(await stored(OTHER)).toMatchObject({ status: 'QUEUED' });
    expect(
      await db.knex('queue_entries').where({ user_email: ME }).first(),
    ).toMatchObject({ status: 'WAITING', check_failed_at: null });
  });

  it.each([
    [
      'a regular expression',
      accounts({ externalEmailPatterns: ['.*\\.ext@.*'] }),
      /externalEmailPatterns/,
    ],
    [
      'a misspelt key of accounts',
      accounts({ externalEmailPattern: ['*.ext@*'] }),
      /policy\.accounts/,
    ],
    [
      'a pattern that can match nothing',
      accounts({ externalEmailPatterns: ['.ext'] }),
      /externalEmailPatterns/,
    ],
    [
      'a domain written without *',
      accounts({ externalEmailPatterns: ['@partner.example.com'] }),
      /externalEmailPatterns/,
    ],
    [
      'a suffix written as a pattern',
      accounts({ externalEmailSuffix: '*.ext' }),
      /externalEmailSuffix/,
    ],
    [
      'a rule with a misspelt key',
      byRule({ internalValue: ['employee'] }),
      /externalDirectoryRules/,
    ],
  ])('refuses to start on %s', async (_name, config, key) => {
    await expect(start(config)).rejects.toThrow(key);
  });
});
