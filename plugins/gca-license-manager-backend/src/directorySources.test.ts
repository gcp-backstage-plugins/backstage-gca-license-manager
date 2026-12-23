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
  add(email: string, person: Person): void;
  outages: Record<string, () => void>;
  close(): Promise<void>;
}

/** The plugin's name of the eligibility code; each source maps its own field to it. */
const MAPPING = { eligibilityCode: 'roleCode' };

async function ldapSource(): Promise<Source> {
  const server = await fakeLdap();
  const add = (email: string, person: Person) => {
    if (person === 'absent') return;
    const entry = (rdn: string, base = 'people'): LdapEntry => ({
      dn: `uid=${rdn},ou=${base},dc=example,dc=com`,
      mail: email,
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
          attributes: { roleCode: 'employeeType' },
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
  const add = (email: string, person: Person) => {
    if (person === 'absent') return;
    const user = (id: string): WorkspaceUser => ({
      id,
      primaryEmail: email,
      suspended: person === 'suspended',
      customSchemas: {
        Licensing: { code: person === 'unknownCode' ? 'OTHER9' : 'ENG1' },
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
          attributes: { roleCode: 'customSchemas.Licensing.code' },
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

const DAY = 24 * 60 * 60 * 1000;
const MAPPING_CONFIG = { mode: 'gcp-core', fieldMapping: MAPPING };

jest.setTimeout(60_000);

describeWithDatabase('directory sources (PostgreSQL 16)', () => {
  let db: TestDatabase;
  let source: Source | undefined;
  let plugins: Array<Awaited<ReturnType<typeof startPlugin>>>;

  beforeEach(async () => {
    db = await createTestDatabase();
    fakeGoogle();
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
  ])('%s', (id, create) => {
    async function live() {
      source = await create();
      const plugin = await start({ coreDirectory: source.config() });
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
        'eligible',
      ] as const) {
        plugin.source.add(`${person.toLowerCase()}@example.com`, person);
        await waiting(person);
      }
      await plugin.run('queue');
      expect(await statuses()).toEqual({
        severalentries: 'QUEUED',
        departed: 'DIRECTORY_KO',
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

  describe('catalog mode', () => {
    const warnings = async (opts: Omit<StartOptions, 'knex'>) => {
      const logger = mockServices.logger.mock();
      await start({ ...opts, logger: logger.factory });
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
