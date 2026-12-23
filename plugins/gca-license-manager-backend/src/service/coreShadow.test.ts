/**
 * The plugin's group writes through the REAL gcp-core service (not a mock of its groups client), against a recording
 * Google: the shadow boundary inside `GcpCoreService.clients` (gcp-core 0.2.0, SUITE.md §5).
 * The plugin refuses to start live while gcp-core is in shadow mode (plugin.test.ts); the services are built here
 * without that check, to prove the boundary underneath holds for a wiring that reaches it anyway.
 */
import { mockServices } from '@backstage/backend-test-utils';
import { readGcaConfig } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { AuditEntry } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  AuditLog,
  createGcpCoreService,
  createSimulatedAuth,
  FetchLike,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
  allowSimulatedCode,
} from '../__testUtils__/testDatabase';
import { applyMigrations } from '../database/migrations';
import { extensionsWithDirectory } from '../__testUtils__/extensions';
import { AUDIT_TABLE, createGcaServices, seedSimulation } from '../wiring';

const GROUP = 'gca-users@example.com';
const USER = 'new.user@example.com';

/** A Google that accepts every request and records it. */
function fakeGoogle() {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    let json: object = { name: 'operations/op1', done: true };
    if (url.includes('groups:lookup')) json = { name: 'groups/g1' };
    if (url.includes('memberships:lookup'))
      json = { name: 'groups/g1/memberships/m1' };
    return { status: 200, ok: true, text: async () => JSON.stringify(json) };
  };
  return { fetch, writes: () => calls.filter(c => !c.startsWith('GET ')) };
}

describeWithDatabase('group writes through the real gcp-core service', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
    await applyMigrations(db.knex);
  });
  afterEach(async () => {
    await db.drop();
  });

  /** The plugin live (shadow mode off), gcp-core's own switch as given. */
  async function build(coreShadowMode: boolean) {
    const google = fakeGoogle();
    const coreRows: AuditEntry[] = [];
    const logger = mockServices.logger.mock();
    const gcpCore = createGcpCoreService({
      config: mockServices.rootConfig({
        data: {
          gcpCore: {
            shadowMode: coreShadowMode,
            clients: { mode: 'google' },
          },
        },
      }),
      logger,
      fetch: google.fetch,
      overrides: {
        auth: createSimulatedAuth(),
        audit: {
          append: async (e: AuditEntry) => void coreRows.push(e),
        } as unknown as AuditLog,
      },
    });
    const { config } = readGcaConfig(
      {
        shadowMode: false,
        gcp: { simulatedSeats: 5 },
        credentials: { mode: 'cloud-identity-groups', groups: [GROUP] },
      },
      { production: false },
    );
    const services = createGcaServices({
      knex: db.knex,
      config,
      extensions: extensionsWithDirectory(),
      gcpCore,
      logger,
    });
    await seedSimulation(db.knex, config, services.procurement);
    await allowSimulatedCode(db.knex);
    return { services, google, coreRows };
  }

  async function submit(
    services: Awaited<ReturnType<typeof build>>['services'],
  ) {
    const r = await services.requests.directoryCheck(USER, {
      trainingAck: false,
      duration: '1M',
      answers: {},
    });
    return services.requests.submit(USER, r.requestId);
  }

  const auditRows = async (action: string) =>
    (
      await db
        .knex(AUDIT_TABLE)
        .where({ action })
        .orderBy('id')
        .select('dry_run', 'details_json')
    ).map(r => ({
      dryRun: r.dry_run,
      outcome: r.details_json.outcome,
      error: r.details_json.error,
    }));

  async function activeLicense(subscriptionId: string) {
    const [{ id }] = await db
      .knex('license_assignments')
      .insert({
        user_email: USER,
        subscription_id: subscriptionId,
        source: 'AUTO',
        duration_code: '1M',
        assigned_at: new Date(),
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })
      .returning('id');
    return { id: Number(id), userEmail: USER, subscriptionId };
  }

  it('both switches off: a grant and a revoke reach Google, each with one audit row (the plugin one)', async () => {
    const { services, google, coreRows } = await build(false);
    expect((await submit(services)).outcome).toBe('ASSIGNED');
    expect(google.writes()).toEqual([
      expect.stringMatching(/^POST .*groups\/g1\/memberships/),
    ]);

    const current = await db
      .knex('subscriptions')
      .where({ is_current: true })
      .first();
    const license = await db
      .knex('license_assignments')
      .where({ user_email: USER })
      .first();
    await services.removal.remove(
      [{ id: Number(license.id), userEmail: USER, subscriptionId: current.id }],
      'ADMIN_REMOVAL',
      'admin@example.com',
      'ADMIN',
    );
    expect(google.writes()[1]).toMatch(/^DELETE /);

    const executed = { dryRun: false, outcome: 'executed', error: undefined };
    expect(await auditRows('gca.credentials.grant')).toEqual([executed]);
    expect(await auditRows('credentials.revoke')).toEqual([executed]);
    expect(coreRows).toEqual([]);
  });

  const refused = { dryRun: false, outcome: 'failed', error: 'CONFIG_INVALID' };

  it('gcp-core in shadow mode, the plugin live: the grant sends nothing and is not recorded as done', async () => {
    const { services, google, coreRows } = await build(true);
    // A setting of gcp-core refuses the plugin, not the person: the request waits (issue #101).
    expect((await submit(services)).outcome).toBe('QUEUED');
    expect(google.writes()).toEqual([]);
    expect(await auditRows('gca.credentials.grant')).toEqual([refused]);
    expect(coreRows).toEqual([]);
    const request = await db
      .knex('license_requests')
      .where({ user_email: USER })
      .first();
    expect(request.status).toBe('QUEUED');
    expect(request.credentials_at).toBeNull();
    expect(await db.knex('license_assignments').select('id')).toEqual([]);
  });

  it('gcp-core in shadow mode, the plugin live: the revoke sends nothing and is recorded as failed', async () => {
    const { services, google } = await build(true);
    const current = await db
      .knex('subscriptions')
      .where({ is_current: true })
      .first();
    await services.removal.remove(
      [await activeLicense(current.id)],
      'ADMIN_REMOVAL',
      'admin@example.com',
      'ADMIN',
    );
    expect(google.writes()).toEqual([]);
    expect(await auditRows('credentials.revoke')).toEqual([refused]);
  });
});
