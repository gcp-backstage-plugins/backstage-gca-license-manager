// The real directory sources of gcp-core, through the started plugin and the real gcp-core service, with fakes at the
// network boundary only (issue #78). No error, ambiguity or outage is ever read as a departure.
import { mockServices } from '@backstage/backend-test-utils';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { fakeLdap, LdapEntry } from './__testUtils__/fakeLdap';
import { fakeWorkspace, WorkspaceUser } from './__testUtils__/fakeWorkspace';
import {
  CHECK,
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ME,
  ORDER,
  OTHER,
  StartOptions,
  startPlugin,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

type Person =
  | 'eligible'
  | 'unknownCode'
  | 'suspended'
  | 'departed'
  | 'absent'
  | 'severalEntries';

interface Source {
  id: string;
  /** `gcpCore.directory`. */
  config(): Record<string, unknown>;
  /** `hrStatus` is read as the account status when `fieldMapping.status` names it (`STATUS_MAPPING`). */
  add(email: string, person: Person, hrStatus?: string): void;
  outages: Record<string, () => void>;
  close(): Promise<void>;
}

/** The plugin's name of the eligibility code; each source maps its own field to it. */
const MAPPING = { eligibilityCode: 'roleCode' };
/** An adopter who maps an attribute of their own to the account status. */
const STATUS_MAPPING = { ...MAPPING, status: 'hrState' };

async function ldapSource(): Promise<Source> {
  const server = await fakeLdap();
  const add = (email: string, person: Person, hrStatus?: string) => {
    if (person === 'absent') return;
    const entry = (rdn: string, base = 'people'): LdapEntry => ({
      dn: `uid=${rdn},ou=${base},dc=example,dc=com`,
      mail: email,
      ...(hrStatus ? { hrState: hrStatus } : {}),
      employeeStatus: person === 'suspended' ? 'suspended' : 'active',
      employeeType: person === 'unknownCode' ? 'OTHER9' : 'ENG1',
    });
    if (person === 'departed') {
      server.state.entries.push(entry(email, 'departed'));
    } else {
      server.state.entries.push(entry(email));
      if (person === 'severalEntries')
        server.state.entries.push(entry(`second-${email}`));
    }
  };
  return {
    id: 'ldap',
    config: () => ({
      mode: 'ldap',
      ldap: {
        url: server.url,
        ca: server.ca,
        bindDn: 'cn=reader,dc=example,dc=com',
        bindPassword: 'not-a-secret',
        baseDn: 'ou=people,dc=example,dc=com',
        departed: { baseDn: 'ou=departed,dc=example,dc=com' },
        fields: {
          active: 'employeeStatus',
          activeValues: ['active'],
          inactiveValues: ['suspended'],
          attributes: { roleCode: 'employeeType', hrState: 'hrState' },
        },
      },
    }),
    add,
    outages: {
      'the server drops the connection': () => {
        server.state.down = true;
      },
      'the bind account is refused': () => {
        server.state.bindCode = 49;
      },
    },
    close: server.close,
  };
}

async function workspaceSource(): Promise<Source> {
  const google = await fakeWorkspace();
  const add = (email: string, person: Person, hrStatus?: string) => {
    if (person === 'absent') return;
    const user = (id: string): WorkspaceUser => ({
      id,
      primaryEmail: email,
      suspended: person === 'suspended',
      customSchemas: {
        Licensing: {
          code: person === 'unknownCode' ? 'OTHER9' : 'ENG1',
          ...(hrStatus ? { state: hrStatus } : {}),
        },
      },
    });
    if (person === 'departed') google.state.deleted.push(user(email));
    else if (person === 'severalEntries')
      google.state.deleted.push(user(`1-${email}`), user(`2-${email}`));
    else google.state.users.push(user(email));
  };
  return {
    id: 'google-workspace',
    config: () => ({
      mode: 'google-workspace',
      googleWorkspace: {
        customerId: 'C000example',
        domains: ['example.com'],
        fields: {
          attributes: {
            roleCode: 'customSchemas.Licensing.code',
            hrState: 'customSchemas.Licensing.state',
          },
        },
      },
    }),
    add,
    outages: {
      'the API answers 503': () => {
        google.state.status = 503;
      },
      'the role of the service account is missing': () => {
        google.state.status = 403;
      },
    },
    close: async () => {},
  };
}

const HTTP_API = 'https://directory.example.com/api/people';

/** The `http` source of gcp-core, the HR API faked on `fetch` (call after `fakeGoogle`). */
async function httpSource(): Promise<Source> {
  const records = new Map<string, unknown>();
  const state = { status: 0 };
  const fetchMock = global.fetch as jest.MockedFunction<typeof fetch>;
  const others = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith(HTTP_API)) return others(input, init);
    const record = records.get(
      decodeURIComponent(url.slice(HTTP_API.length + 1)),
    );
    const status = state.status || (record ? 200 : 404);
    return new Response(JSON.stringify(status === 200 ? record : {}), {
      status,
    });
  });
  const add = (email: string, person: Person, hrStatus?: string) => {
    if (person === 'absent') return;
    const record = {
      state: ['suspended', 'departed'].includes(person) ? 'left' : 'active',
      job: { code: person === 'unknownCode' ? 'OTHER9' : 'ENG1' },
      ...(hrStatus ? { hrState: hrStatus } : {}),
    };
    // Several people for one address: a list, which is not a record.
    records.set(email, person === 'severalEntries' ? [record, record] : record);
  };
  return {
    id: 'http',
    config: () => ({
      mode: 'http',
      http: {
        url: `${HTTP_API}/{email}`,
        authType: 'bearer',
        token: 'not-a-secret',
        fields: {
          active: 'state',
          activeValues: ['active'],
          inactiveValues: ['left'],
          attributes: { roleCode: 'job.code', hrState: 'hrState' },
        },
      },
    }),
    add,
    outages: {
      'the API answers 503': () => {
        state.status = 503;
      },
      'the token is refused': () => {
        state.status = 401;
      },
    },
    close: async () => {},
  };
}

const DAY = 24 * 60 * 60 * 1000;
const MAPPING_CONFIG = { mode: 'gcp-core', fieldMapping: MAPPING };

jest.setTimeout(60_000);

describeWithDatabase('directory sources (PostgreSQL 16)', () => {
  let db: TestDatabase;
  let source: Source | undefined;
  let plugins: Array<Awaited<ReturnType<typeof startPlugin>>>;
  let consumer: ReturnType<typeof fakeGoogle>;

  beforeEach(async () => {
    db = await createTestDatabase();
    consumer = fakeGoogle();
    plugins = [];
  });
  afterEach(async () => {
    for (const p of plugins) await p.stop();
    await source?.close();
    source = undefined;
    jest.restoreAllMocks();
    await db.drop();
  });

  async function start(opts: Omit<StartOptions, 'knex'> = {}) {
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const plugin = await startPlugin(
      { knex: db.knex, config: { directory: MAPPING_CONFIG }, ...opts },
      { directory: fakeDirectory(), groups },
    );
    plugins.push(plugin);
    return plugin;
  }
  describe.each([
    ['ldap', ldapSource],
    ['google-workspace', workspaceSource],
    ['http', httpSource],
  ])('%s', (id, create) => {
    async function live(
      opts: Omit<StartOptions, 'knex' | 'coreDirectory'> = {},
    ) {
      source = await create();
      const plugin = await start({ coreDirectory: source.config(), ...opts });
      await db
        .knex('allowed_eligibility_codes')
        .insert({ code: 'eng1', added_by: 'system:test' });
      await plugin.run('subscription-refresh');
      // The refresh starts a queue run in the background: over before a test fills the list.
      for (let i = 0; i < 500; i++) {
        const done = await db
          .knex('job_runs')
          .where({ job_name: 'queue' })
          .whereNotNull('finished_at')
          .first('id');
        if (done) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return { ...plugin, source };
    }
    const request = () => db.knex('license_requests').first();

    it.each<[Person, string, string | null]>([
      ['eligible', 'DRAFT', null],
      ['unknownCode', 'DIRECTORY_KO', 'CODE_NOT_ALLOWED'],
      ['suspended', 'DIRECTORY_KO', 'ACCOUNT_STATUS'],
      ['departed', 'DIRECTORY_KO', 'ACCOUNT_STATUS'],
      ['absent', 'DIRECTORY_KO', 'ACCOUNT_NOT_FOUND'],
      ['severalEntries', 'DIRECTORY_UNAVAILABLE', null],
    ])('request: %s', async (person, outcome, reason) => {
      const plugin = await live();
      plugin.source.add(ME, person);
      const res = await plugin.post('/me/requests').send(CHECK);
      expect(res.body).toMatchObject({ outcome });
      expect(await request()).toMatchObject({
        dir_provider: `gcp-core:${id}`,
        dir_reason_code: reason,
      });
    });

    it('request: an outage is never a refusal', async () => {
      const plugin = await live();
      plugin.source.add(ME, 'eligible');
      // Each outage stays on: the next one comes on top of it.
      for (const [name, outage] of Object.entries(plugin.source.outages)) {
        outage();
        const res = await plugin.post('/me/requests').send(CHECK);
        expect([name, res.body.outcome]).toEqual([
          name,
          'DIRECTORY_UNAVAILABLE',
        ]);
        expect(await request()).toMatchObject({
          status: 'DRAFT',
          dir_outcome: 'TECHNICAL_KO',
        });
      }
    });

    const holders: Array<[Person, string]> = [
      ['eligible', 'OK'],
      ['unknownCode', 'INELIGIBLE'],
      ['suspended', 'INELIGIBLE'],
      ['departed', 'INELIGIBLE'],
      ['absent', 'INELIGIBLE'],
      ['severalEntries', 'ERROR'],
    ];
    async function holdLicenses() {
      for (const [person] of holders) {
        await db.knex('license_assignments').insert({
          user_email: `${person.toLowerCase()}@example.com`,
          subscription_id: ORDER,
          source: 'AUTO',
          duration_code: '1Y',
          assigned_at: new Date(Date.now() - 60 * DAY),
          expires_at: new Date(Date.now() + 300 * DAY),
        });
      }
    }
    const checks = async () =>
      Object.fromEntries(
        (await db.knex('license_assignments')).map(a => [
          a.user_email.split('@')[0],
          a.ended_at ? 'ENDED' : a.dir_check_result,
        ]),
      );
    const expected = (result?: string) =>
      Object.fromEntries(
        holders.map(([p, r]) => [p.toLowerCase(), result ?? r]),
      );

    it('re-check: flags what the directory says, removes nothing', async () => {
      const plugin = await live();
      for (const [person] of holders)
        plugin.source.add(`${person.toLowerCase()}@example.com`, person);
      await holdLicenses();
      expect(await plugin.run('directory-recheck')).toMatchObject({
        status: 'OK',
      });
      expect(await checks()).toEqual(expected());
    });

    it.each([0, 1])(
      're-check: during outage %i nobody is ineligible',
      async n => {
        const plugin = await live();
        for (const [person] of holders)
          plugin.source.add(`${person.toLowerCase()}@example.com`, person);
        await holdLicenses();
        Object.values(plugin.source.outages)[n]();
        await plugin.run('directory-recheck');
        expect(await checks()).toEqual(expected('ERROR'));
      },
    );

    let minute = 0;
    /** A request waiting since before the live start: the queue checks it again. */
    async function waiting(person: Person) {
      const email = `${person.toLowerCase()}@example.com`;
      const enqueued = new Date(Date.UTC(2030, 0, 1, 0, minute++));
      const [row] = await db
        .knex('license_requests')
        .insert({
          user_email: email,
          status: 'QUEUED',
          duration_code: '1M',
          dir_outcome: 'OK',
          training_ack: true,
          queued_at: enqueued,
        })
        .returning('id');
      await db.knex('queue_entries').insert({
        request_id: row.id,
        user_email: email,
        priority: 0,
        enqueued_at: enqueued,
      });
    }
    const statuses = async () =>
      Object.fromEntries(
        (await db.knex('license_requests')).map(r => [
          r.user_email.split('@')[0],
          r.status,
        ]),
      );

    it('queue: serves the eligible, refuses the departed, keeps the ambiguous', async () => {
      const plugin = await live();
      for (const person of [
        'severalEntries',
        'departed',
        'absent',
        'eligible',
      ] as const) {
        plugin.source.add(`${person.toLowerCase()}@example.com`, person);
        await waiting(person);
      }
      await plugin.run('queue');
      expect(await statuses()).toEqual({
        severalentries: 'QUEUED',
        departed: 'DIRECTORY_KO',
        absent: 'DIRECTORY_KO',
        eligible: 'ASSIGNED',
      });
    });

    it('buffer: retries the eligible, refuses the departed, keeps the ambiguous', async () => {
      const plugin = await live();
      for (const person of [
        'severalEntries',
        'departed',
        'absent',
        'eligible',
      ] as const) {
        const email = `${person.toLowerCase()}@example.com`;
        plugin.source.add(email, person);
        const [row] = await db
          .knex('license_requests')
          .insert({
            user_email: email,
            status: 'BUFFERED',
            duration_code: '1M',
            dir_outcome: 'OK',
            training_ack: true,
          })
          .returning('id');
        await db.knex('buffer_entries').insert({
          request_id: row.id,
          user_email: email,
          stage: 'LICENSE',
        });
      }
      await plugin.run('buffer-retry');
      expect(await statuses()).toEqual({
        severalentries: 'BUFFERED',
        departed: 'DIRECTORY_KO',
        absent: 'DIRECTORY_KO',
        eligible: 'ASSIGNED',
      });
    });

    it.each([0, 1])(
      'queue: during outage %i everybody keeps waiting',
      async n => {
        const plugin = await live();
        for (const person of ['departed', 'eligible'] as const) {
          plugin.source.add(`${person}@example.com`, person);
          await waiting(person);
        }
        Object.values(plugin.source.outages)[n]();
        await plugin.run('queue');
        expect(await statuses()).toEqual({
          departed: 'QUEUED',
          eligible: 'QUEUED',
        });
      },
    );
  });

  describe.each([
    ['ldap', ldapSource],
    ['google-workspace', workspaceSource],
    ['http', httpSource],
  ])('%s, with a mapped account status', (_id, create) => {
    async function live() {
      source = await create();
      const plugin = await start({
        coreDirectory: source.config(),
        config: {
          directory: { mode: 'gcp-core', fieldMapping: STATUS_MAPPING },
        },
      });
      await db
        .knex('allowed_eligibility_codes')
        .insert({ code: 'eng1', added_by: 'system:test' });
      await plugin.run('subscription-refresh');
      return { ...plugin, source };
    }

    it.each<[Person, string, string, string | null]>([
      // The source says the account left: no mapped value hides it.
      ['departed', 'ACTIVE', 'DIRECTORY_KO', 'ACCOUNT_STATUS'],
      ['suspended', 'ACTIVE', 'DIRECTORY_KO', 'ACCOUNT_STATUS'],
      // Otherwise the mapped value decides, whatever its case.
      ['eligible', 'active', 'DRAFT', null],
      ['eligible', 'notice-period', 'DIRECTORY_KO', 'ACCOUNT_STATUS'],
    ])('request: %s with %s', async (person, mapped, outcome, reason) => {
      const plugin = await live();
      plugin.source.add(ME, person, mapped);
      const res = await plugin.post('/me/requests').send(CHECK);
      expect(res.body).toMatchObject({ outcome });
      expect(await db.knex('license_requests').first()).toMatchObject({
        dir_reason_code: reason,
      });
    });

    it('re-check: a departed holder is flagged whatever the mapped value says', async () => {
      const plugin = await live();
      for (const person of ['departed', 'eligible'] as const) {
        plugin.source.add(`${person}@example.com`, person, 'ACTIVE');
        await db.knex('license_assignments').insert({
          user_email: `${person}@example.com`,
          subscription_id: ORDER,
          source: 'AUTO',
          duration_code: '1Y',
          assigned_at: new Date(Date.now() - 60 * DAY),
          expires_at: new Date(Date.now() + 300 * DAY),
        });
      }
      await plugin.run('directory-recheck');
      expect(
        await db
          .knex('license_assignments')
          .orderBy('user_email')
          .pluck('dir_check_result'),
      ).toEqual(['INELIGIBLE', 'OK']);
    });
  });

  describe('logs of a source that cannot answer', () => {
    const lines = (logger: ReturnType<typeof mockServices.logger.mock>) =>
      [logger.info, logger.warn, logger.error, logger.debug].flatMap(level =>
        level.mock.calls.map(c => JSON.stringify(c)),
      );

    it('name the step and the key, never an address or the password', async () => {
      const ldap = await ldapSource();
      source = ldap;
      const logger = mockServices.logger.mock();
      // A job logs on a child logger.
      logger.child.mockReturnValue(logger);
      const plugin = await start({ coreDirectory: ldap.config(), logger });
      ldap.outages['the bind account is refused']();
      await db.knex('license_assignments').insert({
        user_email: OTHER,
        subscription_id: ORDER,
        source: 'AUTO',
        duration_code: '1Y',
        assigned_at: new Date(Date.now() - 60 * DAY),
        expires_at: new Date(Date.now() + 300 * DAY),
      });
      await plugin.post('/me/requests').send(CHECK);
      await plugin.run('directory-recheck');
      const logged = lines(logger);
      const diagnosed = logged.filter(
        l =>
          l.includes('bind failed') &&
          l.includes('gcpCore.directory.ldap.bindDn, bindPassword'),
      );
      expect(diagnosed).toEqual([
        expect.stringContaining('enterprise directory unavailable'),
        expect.stringContaining('directory re-check'),
      ]);
      for (const secret of [ME, OTHER, 'not-a-secret', 'cn=reader'])
        expect(logged.filter(l => l.includes(secret))).toEqual([]);
    });

    it('say nothing of the text of an error that is not from gcp-core', async () => {
      const logger = mockServices.logger.mock();
      const directory = fakeDirectory();
      directory.state.down = true;
      const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
      const failing = directory.provider;
      failing.getAccount = async email => {
        throw new TypeError(`no answer for ${email} with token abc123`);
      };
      const plugin = await startPlugin(
        { knex: db.knex, config: { directory: MAPPING_CONFIG }, logger },
        { directory: { ...directory, provider: failing }, groups },
      );
      plugins.push(plugin);
      await plugin.post('/me/requests').send(CHECK);
      const logged = lines(logger);
      expect(
        logged.filter(l => l.includes('enterprise directory unavailable')),
      ).toEqual([expect.stringContaining('TypeError')]);
      expect(
        logged.filter(l => l.includes('abc123') || l.includes(ME)),
      ).toEqual([]);
    });
  });

  it('buffer: a request whose check cannot finish holds no seat, and takes one again', async () => {
    const directory = fakeDirectory();
    directory.state.noStatus.add(ME);
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const plugin = await startPlugin(
      // The fake directory names the eligibility code as the plugin does.
      { knex: db.knex, config: { directory: { mode: 'gcp-core' } } },
      { directory, groups },
    );
    plugins.push(plugin);
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'system:test' });
    await plugin.run('subscription-refresh');
    const [row] = await db
      .knex('license_requests')
      .insert({
        user_email: ME,
        status: 'BUFFERED',
        duration_code: '1M',
        dir_outcome: 'OK',
        training_ack: true,
        reserved_at: new Date(),
        reserved_order: ORDER,
      })
      .returning('id');
    await db.knex('buffer_entries').insert({
      request_id: row.id,
      user_email: ME,
      stage: 'LICENSE',
    });
    const request = () => db.knex('license_requests').first();
    await plugin.run('buffer-retry');
    expect(await request()).toMatchObject({
      status: 'BUFFERED',
      reserved_at: null,
    });
    directory.state.noStatus.clear();
    await plugin.run('buffer-retry');
    expect(await request()).toMatchObject({ status: 'ASSIGNED' });
  });

  it('google-workspace: asks for the read-only directory scope and no other', async () => {
    const workspace = await workspaceSource();
    workspace.add(ME, 'eligible');
    const google = await fakeWorkspace();
    google.state.users.push({ id: '1', primaryEmail: ME, suspended: false });
    const plugin = await start({ coreDirectory: workspace.config() });
    await plugin.post('/me/requests').send(CHECK);
    expect([...new Set(google.state.scopes)]).toEqual([
      expect.stringMatching(/\/auth\/admin\.directory\.user\.readonly$/),
    ]);
  });

  describe('catalog mode', () => {
    const labelled = (name: string, email: string) => ({
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'User',
      metadata: { name, labels: { eligibilityCode: 'ENG1' } },
      spec: { profile: { email } },
    });
    const PRESENT = 'present@example.com';
    const GONE = 'gone@example.com';

    async function live(
      entities: Array<Record<string, any>>,
      logger?: StartOptions['logger'],
    ) {
      const mail: Array<{ template: string; to: string }> = [];
      const plugin = await start({
        coreDirectory: { mode: 'catalog' },
        config: { directory: { mode: 'gcp-core' } },
        entities,
        ...(logger ? { logger } : {}),
        notifications: {
          id: 'spy',
          send: async (n: any) => void mail.push(n),
        } as any,
      });
      await db
        .knex('allowed_eligibility_codes')
        .insert({ code: 'eng1', added_by: 'system:test' });
      await plugin.run('subscription-refresh');
      await plugin.settled();
      return { ...plugin, mail };
    }
    async function waiting(email: string, minute: number, status = 'QUEUED') {
      const at = new Date(Date.UTC(2030, 0, 1, 0, minute));
      const [row] = await db
        .knex('license_requests')
        .insert({
          user_email: email,
          status,
          duration_code: '1M',
          dir_outcome: 'OK',
          training_ack: true,
          queued_at: at,
        })
        .returning('id');
      if (status === 'QUEUED')
        await db.knex('queue_entries').insert({
          request_id: row.id,
          user_email: email,
          priority: 0,
          enqueued_at: at,
        });
      else
        await db.knex('buffer_entries').insert({
          request_id: row.id,
          user_email: email,
          stage: 'LICENSE',
        });
      return Number(row.id);
    }
    const request = (id: number) =>
      db.knex('license_requests').where({ id }).first();

    it('queue: an absent person keeps their place, flagged, and holds nobody back', async () => {
      const plugin = await live([labelled('present', PRESENT)]);
      const gone = await waiting(GONE, 0);
      const present = await waiting(PRESENT, 1);
      const run = await plugin.run('queue');
      expect(run).toMatchObject({
        status: 'OK',
        summary: { served: 1, refused: 0, checkFailed: [gone] },
      });
      expect(await request(present)).toMatchObject({ status: 'ASSIGNED' });
      expect(await request(gone)).toMatchObject({
        status: 'QUEUED',
        dir_reason_code: 'ACCOUNT_NOT_FOUND',
        dir_reason: expect.stringContaining('catalog'),
      });
      expect(
        await db.knex('queue_entries').where({ request_id: gone }).first(),
      ).toMatchObject({ status: 'WAITING', check_failed_at: expect.any(Date) });
      await plugin.settled();
      expect(plugin.mail.filter(m => m.to === GONE)).toEqual([]);
    });

    it('buffer: an absent person is kept and flagged', async () => {
      const plugin = await live([]);
      const gone = await waiting(GONE, 0, 'BUFFERED');
      await plugin.run('buffer-retry');
      expect(await request(gone)).toMatchObject({
        status: 'BUFFERED',
        dir_reason_code: 'ACCOUNT_NOT_FOUND',
      });
      expect(
        await db.knex('buffer_entries').where({ request_id: gone }).first(),
      ).toMatchObject({ status: 'PENDING' });
    });

    /** A buffered request that reserved its seat before its first retry. */
    async function reserved(email: string, processingUntil?: Date) {
      const id = await waiting(email, 0, 'BUFFERED');
      await db.knex('license_requests').where({ id }).update({
        reserved_at: new Date(),
        reserved_order: ORDER,
        processing_until: processingUntil,
      });
      return id;
    }

    it('buffer: an absent person holds no seat, someone else gets it', async () => {
      const plugin = await live([labelled('present', PRESENT)]);
      consumer.seats = 1;
      const gone = await reserved(GONE);
      const present = await waiting(PRESENT, 1);
      await plugin.run('buffer-retry');
      await plugin.run('queue');
      expect(await request(gone)).toMatchObject({
        status: 'BUFFERED',
        reserved_at: null,
      });
      expect(await request(present)).toMatchObject({ status: 'ASSIGNED' });
    });

    it('buffer: a seat Google already counts is not held a second time', async () => {
      const plugin = await live([labelled('present', PRESENT)]);
      consumer.seats = 2;
      consumer.licensed.add(GONE);
      const gone = await reserved(GONE);
      const present = await waiting(PRESENT, 1);
      await plugin.run('buffer-retry');
      await plugin.run('queue');
      expect(await request(gone)).toMatchObject({ reserved_at: null });
      expect(await request(present)).toMatchObject({ status: 'ASSIGNED' });
    });

    it('buffer: the seat stays reserved while a worker holds the request', async () => {
      const plugin = await live([]);
      const gone = await reserved(GONE, new Date(Date.now() + DAY));
      await plugin.run('buffer-retry');
      expect(await request(gone)).toMatchObject({
        reserved_at: expect.any(Date),
      });
    });

    // A retry of a waiting request does not ask Google whether an earlier assignment went through.
    it.each([
      ['Google already licenses them', () => void consumer.licensed.add(GONE)],
      [
        'Google cannot be asked',
        () => {
          consumer.down = true;
        },
      ],
    ])('queue: the seat stays reserved while %s', async (_, arrange) => {
      const plugin = await live([]);
      const gone = await waiting(GONE, 0);
      await db
        .knex('license_requests')
        .where({ id: gone })
        .update({ reserved_at: new Date(), reserved_order: ORDER });
      arrange();
      await plugin.run('queue');
      expect(await request(gone)).toMatchObject({
        status: 'QUEUED',
        reserved_at: expect.any(Date),
      });
    });

    it('buffer: a request kept for want of a code holds no seat', async () => {
      const plugin = await live([]);
      const gone = await reserved(GONE);
      await db.knex('allowed_eligibility_codes').del();
      await plugin.run('buffer-retry');
      expect(await request(gone)).toMatchObject({
        status: 'BUFFERED',
        reserved_at: null,
      });
    });

    it('warns once, when the request is first flagged, in both jobs', async () => {
      const logger = mockServices.logger.mock();
      logger.child.mockReturnValue(logger);
      const plugin = await live([], logger);
      const queued = await waiting(GONE, 0);
      const buffered = await waiting('lost@example.com', 1, 'BUFFERED');
      for (let i = 0; i < 2; i++) {
        await plugin.run('queue');
        await plugin.run('buffer-retry');
      }
      await plugin.settled();
      const warned = logger.warn.mock.calls
        .map(c => String(c[0]))
        .filter(m => m.includes('not in the catalog'));
      expect(warned.sort()).toEqual(
        [queued, buffered]
          .map(id => expect.stringContaining(`request ${id} `))
          .sort(),
      );
    });

    it('queue: an absent person alone counts as an answer of the directory', async () => {
      const plugin = await live([]);
      const gone = await waiting(GONE, 0);
      await plugin.run('queue');
      expect(
        await db.knex('queue_entries').where({ request_id: gone }).first(),
      ).toMatchObject({ check_failed_at: expect.any(Date) });
    });

    it('request: an absent person is refused and may escalate', async () => {
      const plugin = await live([]);
      // Jane is in the catalog of the started plugin, without an eligibility code.
      const res = await plugin.post('/me/requests').send(CHECK);
      expect(res.body).toMatchObject({ outcome: 'DIRECTORY_KO' });
    });

    const warnings = async (opts: Omit<StartOptions, 'knex'>) => {
      const logger = mockServices.logger.mock();
      await start({ ...opts, logger });
      return logger.warn.mock.calls
        .map(c => String(c[0]))
        .filter(m => m.includes('gcpCore.directory.mode is catalog'));
    };

    it('warns at start when writes are live', async () => {
      expect(await warnings({ coreDirectory: { mode: 'catalog' } })).toEqual([
        expect.stringContaining('cannot confirm that a person has left'),
      ]);
    });

    it('says nothing in shadow mode', async () => {
      expect(
        await warnings({ coreDirectory: { mode: 'catalog' }, shadow: true }),
      ).toEqual([]);
    });

    it('says nothing with another directory', async () => {
      expect(await warnings({})).toEqual([]);
    });

    it('says nothing when the plugin does not read it', async () => {
      expect(
        await warnings({
          coreDirectory: { mode: 'catalog' },
          shadow: true,
          config: { directory: { mode: 'simulated' } },
        }),
      ).toEqual([]);
    });
  });
});
