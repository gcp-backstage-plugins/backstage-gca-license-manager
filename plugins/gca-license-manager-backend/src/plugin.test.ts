import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import request from 'supertest';
import { gcaLicenseManagerPlugin } from './plugin';
import { noDatabase } from './__testUtils__/testFeatures';

describe('gcaLicenseManagerPlugin', () => {
  it('registers under the id gca-license-manager and answers GET /v1/health without credentials', async () => {
    const { server } = await startTestBackend({
      features: [gcaLicenseManagerPlugin, noDatabase()],
    });

    const res = await request(server).get('/api/gca-license-manager/v1/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('mounts Run now behind authentication', async () => {
    const { server } = await startTestBackend({
      features: [gcaLicenseManagerPlugin, noDatabase()],
    });
    const anonymous = await request(server)
      .post('/api/gca-license-manager/v1/admin/jobs/nope/run')
      .set('authorization', mockCredentials.none.header());
    expect(anonymous.status).toBe(401);
    const admin = await request(server)
      .post('/api/gca-license-manager/v1/admin/jobs/nope/run')
      .set('authorization', mockCredentials.user.header());
    expect(admin.status).toBe(404);
    expect(admin.body.error.code).toBe('NOT_FOUND');
  });
});

describe('gcaLicenseManagerPlugin jobs', () => {
  it('schedules every job it implements, each under its own task id', async () => {
    const scheduleTask = jest.fn(async (_task: { id: string }) => {});
    await startTestBackend({
      features: [
        gcaLicenseManagerPlugin,
        noDatabase(),
        mockServices.scheduler.mock({ scheduleTask }).factory,
      ],
    });
    const ids = scheduleTask.mock.calls.map(([task]) => task.id);
    expect(ids.sort()).toEqual(
      [
        'buffer-retry',
        'directory-recheck',
        'housekeeping',
        'purge',
        'queue',
        'subscription-refresh',
      ].map(j => `gca-license-manager:${j}`),
    );
  });
});

describe('gcaLicenseManagerPlugin /v1/me', () => {
  it('mounts the end-user routes behind authentication', async () => {
    const { server } = await startTestBackend({
      features: [gcaLicenseManagerPlugin, noDatabase()],
    });
    const anonymous = await request(server)
      .get('/api/gca-license-manager/v1/me/status')
      .set('authorization', mockCredentials.none.header());
    expect(anonymous.status).toBe(401);
  });

  it('refuses a catalog e-mail outside the suite format and logs the address once, from the identity resolver', async () => {
    const logger = mockServices.logger.mock();
    const { server } = await startTestBackend({
      features: [
        gcaLicenseManagerPlugin,
        noDatabase(),
        logger.factory,
        catalogServiceMock.factory({
          entities: [
            {
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'User',
              metadata: { name: 'user-001', namespace: 'default' },
              spec: { profile: { email: 'x-@example.com' }, memberOf: [] },
            },
          ],
        }),
      ],
    });
    for (let i = 0; i < 2; i++) {
      const res = await request(server)
        .get('/api/gca-license-manager/v1/me/status')
        .set(
          'authorization',
          mockCredentials.user.header('user:default/user-001'),
        );
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
    const refused = logger.warn.mock.calls.filter(([message]) =>
      String(message).includes(
        "an e-mail outside the suite's e-mail format was ignored",
      ),
    );
    expect(refused).toHaveLength(1);
    expect(refused[0][1]).toMatchObject({ source: 'identity' });
  });
});

describe('gcaLicenseManagerPlugin permissions', () => {
  it('registers the permissions of spec §3.4 in the permission metadata', async () => {
    const { server } = await startTestBackend({
      features: [gcaLicenseManagerPlugin, noDatabase()],
    });

    const res = await request(server).get(
      '/api/gca-license-manager/.well-known/backstage/permissions/metadata',
    );

    expect(res.status).toBe(200);
    const names = (res.body.permissions as Array<{ name: string }>).map(
      p => p.name,
    );
    expect(names).toContain('gca.license.self.request');
    expect(names).toContain('gca.superadmin.import.execute');
    expect(names).toHaveLength(14);
  });
});

describe('gcaLicenseManagerPlugin configuration', () => {
  const env = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = env;
  });

  it('refuses to start in production with a placeholder link, naming the key', async () => {
    process.env.NODE_ENV = 'production';
    await expect(
      startTestBackend({
        features: [
          gcaLicenseManagerPlugin,
          noDatabase(),
          mockServices.rootConfig.factory({
            data: {
              // gcp-core refuses implicit simulators in production: its modes are set explicitly.
              gcpCore: {
                clients: { mode: 'simulated' },
                accessResolver: { mode: 'simulated' },
                itsm: { mode: 'simulated' },
                gitops: { provider: 'simulated' },
                directory: { mode: 'simulated' },
                notifications: { mode: 'simulated' },
              },
              gcaLicenseManager: {
                links: { help: 'https://docs.example.com/faq' },
              },
            },
          }),
        ],
      }),
    ).rejects.toThrow(/gcaLicenseManager\.links\.help/);
  });

  it('starts with a wrong value replaced by its default and logs the key, not the value', async () => {
    const logger = mockServices.logger.mock();
    const { server } = await startTestBackend({
      features: [
        gcaLicenseManagerPlugin,
        noDatabase(),
        logger.factory,
        mockServices.rootConfig.factory({
          data: { gcaLicenseManager: { gcp: { mode: 'secret-value' } } },
        }),
      ],
    });
    expect(
      (await request(server).get('/api/gca-license-manager/v1/health')).status,
    ).toBe(200);
    const warned = logger.warn.mock.calls.map(c => String(c[0])).join('\n');
    expect(warned).toContain('gcaLicenseManager.gcp.mode');
    expect(warned).not.toContain('secret-value');
  });
});

// gcp-core's shadow boundary refuses every group write while its own switch is on (CONFIG_INVALID): a live plugin
// would fail each grant and empty the waiting list, so that combination stops the start.
describe('gcaLicenseManagerPlugin and gcpCore.shadowMode', () => {
  const start = (plugin: boolean, core: boolean | undefined) =>
    startTestBackend({
      features: [
        gcaLicenseManagerPlugin,
        noDatabase(),
        mockServices.scheduler.mock().factory,
        mockServices.rootConfig.factory({
          data: {
            gcpCore: {
              clients: { mode: 'google' },
              ...(core === undefined ? {} : { shadowMode: core }),
            },
            gcaLicenseManager: {
              shadowMode: plugin,
              gcp: {
                mode: 'live',
                billingAccountId: 'SIMULATED-BILLING-ACCOUNT',
              },
              credentials: {
                mode: 'cloud-identity-groups',
                groups: ['gca-users@example.com'],
              },
            },
          },
        }),
      ],
    });

  it.each([
    ['true', true],
    ['absent (its default is true)', undefined],
  ])(
    'refuses to start live while gcpCore.shadowMode is %s, naming both keys',
    async (_name, core) => {
      await expect(start(false, core)).rejects.toThrow(
        /gcaLicenseManager\.shadowMode is false while gcpCore\.shadowMode is true.*set gcpCore\.shadowMode: false/,
      );
    },
  );

  it.each([
    [false, false],
    [true, true],
    [true, false],
  ])(
    'starts with gcaLicenseManager.shadowMode %s and gcpCore.shadowMode %s',
    async (plugin, core) => {
      const { server } = await start(plugin, core);
      expect(
        (await request(server).get('/api/gca-license-manager/v1/health'))
          .status,
      ).toBe(200);
    },
  );
});
