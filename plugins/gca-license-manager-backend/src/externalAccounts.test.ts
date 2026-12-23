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

  it('refuses an address a pattern matches, without asking the directory', async () => {
    const { post } = await start(
      accounts({ externalEmailPatterns: ['*.contract@*', 'JANE.*@*'] }),
    );
    const res = await post('/me/requests').send(CHECK);
    expect(res.body).toMatchObject({
      outcome: 'DIRECTORY_KO',
      message: EXTERNAL_MESSAGE,
    });
    expect(directory.state.lookups).toEqual([]);
    const row = await stored();
    expect(row).toMatchObject({
      dir_reason_code: 'EXTERNAL_ACCOUNT',
      dir_reason: EXTERNAL_MESSAGE,
    });
    expect(row.dir_snapshot_json).toEqual({
      isExternal: true,
      externalBy: ['policy.accounts.externalEmailPatterns[1]'],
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

  it.each([
    [
      'a pattern that can match nothing',
      accounts({ externalEmailPatterns: ['.ext'] }),
      /externalEmailPatterns/,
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
