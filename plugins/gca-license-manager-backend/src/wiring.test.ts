import { mockServices } from '@backstage/backend-test-utils';
import { readGcaConfig } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  createSimulatedCloudIdentityGroupsClient,
  createSimulatedNotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';
import { applyMigrations } from './database/migrations';
import { GcaExtensions } from './extensions';
import { LiveProcurementClient } from './procurement/client';
import {
  createGcaServices,
  createProcurement,
  seedSimulation,
  selectCredentials,
} from './wiring';

const cfg = (raw: unknown) => readGcaConfig(raw, { production: false }).config;
const gcpCore = {
  auth: { getAccessToken: async () => 'token' } as any,
  clients: {
    cloudIdentityGroups: createSimulatedCloudIdentityGroupsClient({}),
  } as any,
  directory: {
    id: 'sim',
    getAccount: async () => undefined,
  } as any,
  notifications: createSimulatedNotificationProvider(),
};

describe('provider selection', () => {
  it('the adopter module wins over the configured credentials mode', () => {
    const ext = new GcaExtensions();
    ext.set('credentials', 'credentials provider', {
      id: 'mine',
      ensure: async () => undefined,
      revoke: async () => undefined,
    } as any);
    expect(
      selectCredentials(cfg({ credentials: { mode: 'none' } }), ext, gcpCore)
        .id,
    ).toBe('mine');
  });
  it.each([
    ['cloud-identity-groups', 'cloud-identity-groups'],
    ['none', 'none'],
    ['simulated', 'simulated'],
  ])('credentials mode %s', (mode, id) => {
    expect(
      selectCredentials(
        cfg({ credentials: { mode, groups: ['g@example.com'] } }),
        new GcaExtensions(),
        gcpCore,
      ).id,
    ).toBe(id);
  });
  it('live mode builds the Consumer Procurement client with gcp-core credentials', () => {
    const recordCall = Object.assign(jest.fn(), { flush: async () => {} });
    expect(
      createProcurement({
        config: cfg({ gcp: { mode: 'live', billingAccountId: 'X' } }),
        gcpCore,
        recordCall,
      }),
    ).toBeInstanceOf(LiveProcurementClient);
  });
});

describeWithDatabase('wiring (PostgreSQL 16)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
    await applyMigrations(db.knex);
  });
  afterEach(async () => {
    await db.drop();
  });

  it('a live plugin adds no eligibility code of the simulator', async () => {
    const config = cfg({ shadowMode: false, gcp: { mode: 'live' } });
    await seedSimulation(db.knex, config, {} as never);
    expect(await db.knex('allowed_eligibility_codes')).toEqual([]);
  });

  it('simulated mode: seeds the allowed code and the current order once, records calls', async () => {
    const config = cfg({ gcp: { simulatedSeats: 4 } });
    const s = createGcaServices({
      knex: db.knex,
      config,
      extensions: new GcaExtensions(),
      gcpCore,
      logger: mockServices.logger.mock(),
    });
    await seedSimulation(db.knex, config, s.procurement);
    await seedSimulation(db.knex, config, s.procurement);
    expect(
      await db.knex('allowed_eligibility_codes').select('code', 'added_by'),
    ).toEqual([{ code: 'sim0001', added_by: 'system:simulator' }]);
    expect(
      await db.knex('subscriptions').select('is_current', 'seats_total'),
    ).toEqual([{ is_current: true, seats_total: 4 }]);
    await s.recordCall.flush();
    expect(
      Number((await db.knex('api_calls').count({ n: '*' }))[0].n),
    ).toBeGreaterThan(0);
    // End to end through the simulated directory and Google.
    const r = await s.requests.directoryCheck('jane.doe@example.com', {
      trainingAck: false,
      duration: '1M',
      answers: {},
    });
    expect(r.outcome).toBe('DRAFT');
  });
});
