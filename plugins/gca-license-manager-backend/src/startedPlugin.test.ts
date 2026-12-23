// The HTTP routes of the started plugin, live, with fakes at the Google and directory boundaries only: no test adds
// anything in front of the router that production does not have (issue #84).
import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import {
  createSimulatedCloudIdentityGroupsClient,
  directoryFromLookup,
  GcpAuth,
  gcpCoreServiceFactory,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import request from 'supertest';
import { gcaLicenseManagerPlugin } from './plugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const ME = 'jane.doe@example.com';
const GROUP = 'gca-users@example.com';
const ORDER = 'billingAccounts/BA/orders/order-1';
const BASE = '/api/gca-license-manager/v1';
const AS_JANE = mockCredentials.user.header('user:default/jane');
const ESCALATION = {
  orgUnit: 'Unit A',
  project: 'Project B',
  reason: 'I need it for a migration project',
};
const CHECK = { trainingAck: true, duration: '1M', answers: {} };

/** The Consumer Procurement REST API: one order of five seats. */
function fakeGoogle() {
  const licensed = new Set<string>();
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
    });
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes('/orders?'))
      return json({
        orders: [
          {
            name: ORDER,
            displayName: 'Gemini Code Assist',
            lineItems: [
              {
                lineItemInfo: {
                  offer: 'services/example/standardOffers/seat',
                  subscription: { startTime: '2020-01-01T00:00:00Z' },
                },
              },
            ],
          },
        ],
      });
    if (url.endsWith(`${ORDER}/licensePool`))
      return json({
        licenseAssignmentProtocol: { manualAssignmentType: {} },
        availableLicenseCount: 5 - licensed.size,
        totalLicenseCount: 5,
      });
    if (url.endsWith(`${ORDER}/licensePool:assign`)) {
      for (const u of JSON.parse(String(init?.body)).usernames) licensed.add(u);
      return json({});
    }
    if (url.includes(`${ORDER}/licensePool:enumerateLicensedUsers`))
      return json({
        licensedUsers: [...licensed].map(username => ({ username })),
      });
    throw new Error(`unexpected call: ${url}`);
  });
  return { licensed };
}

describeWithDatabase('started plugin, live (PostgreSQL 16)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.drop();
  });

  async function start() {
    const google = fakeGoogle();
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const auth: GcpAuth = {
      mode: 'adc',
      getAccessToken: async () => 'token',
      getRequestHeaders: async () => ({}),
    };
    const directory = directoryFromLookup('hr-system', async email => ({
      email,
      activity: 'active' as const,
      attributes: { eligibilityCode: 'ENG1' },
    }));
    const { server } = await startTestBackend({
      features: [
        gcaLicenseManagerPlugin,
        gcpCoreServiceFactory({
          overrides: {
            auth,
            directory,
            clients: { cloudIdentityGroups: groups },
          },
        }),
        catalogServiceMock.factory({
          entities: [
            {
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'User',
              metadata: { name: 'jane', namespace: 'default' },
              spec: { profile: { email: ME } },
            },
          ],
        }),
        mockServices.database.mock({
          getClient: async () => db.knex,
          migrations: { skip: false },
        }).factory,
        mockServices.scheduler.mock().factory,
        mockServices.rootConfig.factory({
          data: {
            gcpCore: { shadowMode: false, clients: { mode: 'google' } },
            gcaLicenseManager: {
              shadowMode: false,
              gcp: { mode: 'live', billingAccountId: 'BA' },
              credentials: { mode: 'cloud-identity-groups', groups: [GROUP] },
              directory: { mode: 'gcp-core' },
            },
          },
        }),
      ],
    });
    const post = (path: string) =>
      request(server).post(`${BASE}${path}`).set('authorization', AS_JANE);
    const get = (path: string) =>
      request(server).get(`${BASE}${path}`).set('authorization', AS_JANE);
    return { post, get, google, groups };
  }

  const insert = async (table: string, row: Record<string, unknown>) =>
    Number((await db.knex(table).insert(row).returning('id'))[0].id);

  it('POST /v1/me/requests reads its body', async () => {
    const { post } = await start();
    const res = await post('/me/requests').send(CHECK);
    expect(res.body).toMatchObject({ requestId: expect.any(Number) });
    expect(res.status).toBe(200);
  });

  it('POST /v1/me/requests/:id/escalate reads its body', async () => {
    const { post } = await start();
    const id = await insert('license_requests', {
      user_email: ME,
      status: 'DIRECTORY_KO',
      duration_code: '1M',
    });
    const res = await post(`/me/requests/${id}/escalate`).send(ESCALATION);
    expect(res.body).toMatchObject({ outcome: 'PENDING_ADMIN' });
    expect(
      await db.knex('license_requests').where({ id }).first(),
    ).toMatchObject({ escalation_reason: ESCALATION.reason });
  });

  it('POST /v1/me/renew reads its body', async () => {
    const { post } = await start();
    const day = 24 * 60 * 60 * 1000;
    const id = await insert('license_assignments', {
      user_email: ME,
      subscription_id: ORDER,
      source: 'AUTO',
      duration_code: '3M',
      assigned_at: new Date(Date.now() - 80 * day),
      expires_at: new Date(Date.now() + 5 * day),
    });
    const res = await post('/me/renew').send({ duration: '7d' });
    expect(res.body).toMatchObject({ outcome: 'RENEWED' });
    expect(
      await db.knex('license_assignments').where({ id }).first(),
    ).toMatchObject({ duration_code: '7d' });
  });

  describe.each(['/me/requests', '/me/requests/1/escalate', '/me/renew'])(
    'POST /v1%s',
    path => {
      it.each([
        ['a malformed', '{"duration":', 400, 'malformed-body'],
        [
          'a too large',
          JSON.stringify({ duration: 'x'.repeat(70_000) }),
          413,
          'body-too-large',
        ],
      ])(
        'answers %s body with the error envelope',
        async (_name, body, status, reason) => {
          const { post } = await start();
          const res = await post(path)
            .set('content-type', 'application/json')
            .send(body);
          expect(res.status).toBe(status);
          expect(res.body.error).toMatchObject({
            code: 'INVALID_REQUEST',
            details: { reason },
          });
        },
      );
    },
  );

  it('walks a request from the directory check to the assigned license', async () => {
    const { post, get, google, groups } = await start();
    // No route manages the allow-list yet: the code is stored directly, as an administrator has to today.
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'system:test' });
    const refresh = await post('/admin/jobs/subscription-refresh/run');
    expect(refresh.body).toMatchObject({ status: 'OK' });

    const before = await get('/me/status');
    expect(before.body).toMatchObject({
      state: 'NEW_REQUEST',
      pool: { total: 5, assigned: 0 },
    });
    const check = await post('/me/requests').send(CHECK);
    expect(check.body).toMatchObject({ outcome: 'DRAFT' });
    const submit = await post(`/me/requests/${check.body.requestId}/submit`);
    expect(submit.body).toMatchObject({ outcome: 'ASSIGNED' });

    expect([...google.licensed]).toEqual([ME]);
    expect(await groups.isMember(GROUP, ME)).toBe(true);
    const after = await get('/me/status');
    expect(after.body).toMatchObject({
      state: 'ACTIVE',
      activeLicense: { credentials: 'OK' },
    });
    const audit = await db
      .knex('gca_audit_log')
      .whereIn('action', ['gca.credentials.grant', 'gca.license.assign']);
    expect(audit).toHaveLength(2);
  });
});
