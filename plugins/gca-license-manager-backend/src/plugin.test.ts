import { createBackendModule } from '@backstage/backend-plugin-api';
import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import {
  gcaCredentialsProviderExtensionPoint,
  gcaDirectoryProviderExtensionPoint,
  gcaNotificationProviderExtensionPoint,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import {
  createSimulatedDirectoryProvider,
  GcpAuth,
  gcpCoreServiceFactory,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import request from 'supertest';
import { gcaLicenseManagerPlugin } from './plugin';
import { createNoCredentials } from './service/credentials';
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

// A live plugin never runs on simulated Google access (issue #76), nor on a gcp-core that refuses its writes.
describe('gcaLicenseManagerPlugin and gcp-core at start', () => {
  const CLIENTS = 'gcpCore.clients.mode: google';
  const AUTH = 'authentication override';
  const WRITES = 'gcpCore.shadowMode: false';

  const authOverride = (mode: string) => {
    const auth: GcpAuth = {
      mode,
      getAccessToken: async () => 'token',
      getRequestHeaders: async () => ({}),
    };
    return gcpCoreServiceFactory({ overrides: { auth } });
  };
  const credentialsModule = createBackendModule({
    pluginId: 'gca-license-manager',
    moduleId: 'test-credentials',
    register(env) {
      env.registerInit({
        deps: { credentials: gcaCredentialsProviderExtensionPoint },
        async init({ credentials }) {
          credentials.setProvider(createNoCredentials());
        },
      });
    },
  });

  // How gcp-core is set up: its `clients` block (null = no `gcpCore` block at all) and an authentication override.
  const CORES = {
    'no gcpCore block': { clients: null, auth: undefined },
    'simulated clients': { clients: 'simulated', auth: undefined },
    'google clients': { clients: 'google', auth: undefined },
    'no gcpCore block, real auth override': { clients: null, auth: 'custom' },
    'simulated clients, real auth override': {
      clients: 'simulated',
      auth: 'custom',
    },
    'google clients, simulated auth override': {
      clients: 'google',
      auth: 'simulated',
    },
    'no gcpCore block, simulated auth override': {
      clients: null,
      auth: 'simulated',
    },
    'simulated clients, simulated auth override': {
      clients: 'simulated',
      auth: 'simulated',
    },
  } as const;
  // A directory module, so that these tables vary gcp-core's access only (the providers have their own below).
  const directoryModule = createBackendModule({
    pluginId: 'gca-license-manager',
    moduleId: 'test-directory',
    register(env) {
      env.registerInit({
        deps: { directory: gcaDirectoryProviderExtensionPoint },
        async init({ directory }) {
          directory.setProvider({
            id: 'test',
            lookupUser: async () => null,
          });
        },
      });
    },
  });
  type Core = keyof typeof CORES;
  type Credentials = 'cloud-identity-groups' | 'none' | 'module';

  const start = (opts: {
    shadow: boolean;
    core: Core;
    coreShadow?: boolean;
    credentials: Credentials | 'simulated';
    gcpMode?: 'live' | 'simulated';
  }) => {
    const { clients, auth } = CORES[opts.core];
    const gcpCore = {
      ...(clients ? { clients: { mode: clients } } : {}),
      ...(opts.coreShadow === undefined ? {} : { shadowMode: opts.coreShadow }),
    };
    return startTestBackend({
      features: [
        gcaLicenseManagerPlugin,
        noDatabase(),
        mockServices.scheduler.mock().factory,
        directoryModule,
        ...(auth ? [authOverride(auth)] : []),
        ...(opts.credentials === 'module' ? [credentialsModule] : []),
        mockServices.rootConfig.factory({
          data: {
            ...(Object.keys(gcpCore).length ? { gcpCore } : {}),
            gcaLicenseManager: {
              shadowMode: opts.shadow,
              gcp: {
                mode: opts.gcpMode ?? 'live',
                billingAccountId: 'BILLING-VALUE',
              },
              credentials: {
                // With a module the configured mode is never used.
                mode:
                  opts.credentials === 'module'
                    ? 'cloud-identity-groups'
                    : opts.credentials,
                groups: ['gca-users@example.com'],
              },
            },
          },
        }),
      ],
    });
  };
  const starts = async (opts: Parameters<typeof start>[0]) => {
    const { server } = await start(opts);
    const res = await request(server).get('/api/gca-license-manager/v1/health');
    expect(res.status).toBe(200);
  };
  const refusal = async (opts: Parameters<typeof start>[0]) => {
    const error = await start(opts).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(error).toBeDefined();
    return String(error?.message);
  };
  const expectNamed = (message: string, keys: string[]) => {
    for (const key of [CLIENTS, AUTH, WRITES]) {
      expect([key, message.includes(key)]).toEqual([key, keys.includes(key)]);
    }
    expect(message).not.toContain('BILLING-VALUE');
    expect(message).not.toContain('gca-users@example.com');
  };

  // Live plugin: what each combination must be told to change ([] = it starts). `unset` / `off` = the value of
  // gcpCore.shadowMode (default true / false).
  const SIM = [CLIENTS, AUTH];
  const GROUPS_SIM = [CLIENTS, AUTH, WRITES];
  const LIVE: Array<[Core, Credentials, string[], string[]]> = [
    // core, credentials, keys with gcpCore.shadowMode unset, keys with it false
    ['no gcpCore block', 'cloud-identity-groups', GROUPS_SIM, SIM],
    ['no gcpCore block', 'none', GROUPS_SIM, SIM],
    ['no gcpCore block', 'module', GROUPS_SIM, SIM],
    ['simulated clients', 'cloud-identity-groups', GROUPS_SIM, SIM],
    ['simulated clients', 'none', GROUPS_SIM, SIM],
    ['simulated clients', 'module', GROUPS_SIM, SIM],
    ['google clients', 'cloud-identity-groups', [WRITES], []],
    ['google clients', 'none', [WRITES], []],
    ['google clients', 'module', [WRITES], []],
    [
      'no gcpCore block, real auth override',
      'cloud-identity-groups',
      [CLIENTS, WRITES],
      [CLIENTS],
    ],
    ['no gcpCore block, real auth override', 'none', [WRITES], []],
    ['no gcpCore block, real auth override', 'module', [WRITES], []],
    [
      'simulated clients, real auth override',
      'cloud-identity-groups',
      [CLIENTS, WRITES],
      [CLIENTS],
    ],
    ['simulated clients, real auth override', 'none', [WRITES], []],
    ['simulated clients, real auth override', 'module', [WRITES], []],
    [
      'google clients, simulated auth override',
      'cloud-identity-groups',
      [AUTH, WRITES],
      [AUTH],
    ],
    ['google clients, simulated auth override', 'none', [AUTH, WRITES], [AUTH]],
    [
      'google clients, simulated auth override',
      'module',
      [AUTH, WRITES],
      [AUTH],
    ],
    [
      'no gcpCore block, simulated auth override',
      'cloud-identity-groups',
      GROUPS_SIM,
      SIM,
    ],
    ['no gcpCore block, simulated auth override', 'none', GROUPS_SIM, SIM],
    ['no gcpCore block, simulated auth override', 'module', GROUPS_SIM, SIM],
    [
      'simulated clients, simulated auth override',
      'cloud-identity-groups',
      GROUPS_SIM,
      SIM,
    ],
    ['simulated clients, simulated auth override', 'none', GROUPS_SIM, SIM],
    ['simulated clients, simulated auth override', 'module', GROUPS_SIM, SIM],
  ];
  const liveCases = LIVE.flatMap(([core, credentials, unset, off]) => [
    { core, credentials, coreShadow: undefined, keys: unset },
    { core, credentials, coreShadow: false, keys: off },
  ]);

  it.each(liveCases.filter(c => c.keys.length > 0))(
    'live, $core, credentials $credentials, gcpCore.shadowMode $coreShadow: refuses',
    async ({ keys, ...opts }) => {
      const message = await refusal({ ...opts, shadow: false });
      expect(message).toContain('gcaLicenseManager.shadowMode');
      expectNamed(message, keys);
    },
  );

  it.each(liveCases.filter(c => c.keys.length === 0))(
    'live, $core, credentials $credentials, gcpCore.shadowMode $coreShadow: starts',
    async ({ keys: _keys, ...opts }) => {
      await starts({ ...opts, shadow: false });
    },
  );

  // Shadow mode writes nothing: every combination starts, the fully simulated local demo included.
  it.each(
    (Object.keys(CORES) as Core[]).flatMap(core =>
      (
        ['cloud-identity-groups', 'none', 'simulated', 'module'] as const
      ).flatMap(credentials =>
        (['live', 'simulated'] as const).map(gcpMode => ({
          core,
          credentials,
          gcpMode,
        })),
      ),
    ),
  )(
    'shadow, $core, credentials $credentials, gcp.mode $gcpMode: starts',
    async opts => {
      await starts({ ...opts, shadow: true });
    },
  );

  it('starts without any configuration (local demo)', async () => {
    const { server } = await startTestBackend({
      features: [
        gcaLicenseManagerPlugin,
        noDatabase(),
        mockServices.scheduler.mock().factory,
      ],
    });
    expect(
      (await request(server).get('/api/gca-license-manager/v1/health')).status,
    ).toBe(200);
  });

  // credentials.mode `simulated` and gcp.mode `simulated` stop a live start on their own: one message holds both
  // the plugin keys and the gcp-core keys.
  it('names the simulated plugin modes and every gcp-core key in one message', async () => {
    const message = await refusal({
      shadow: false,
      core: 'no gcpCore block',
      credentials: 'simulated',
      gcpMode: 'simulated',
    });
    expect(message).toContain('gcaLicenseManager.gcp.mode');
    expect(message).toContain('gcaLicenseManager.credentials.mode');
    expectNamed(message, GROUPS_SIM);
  });
});

// The other providers of a live plugin (issue #85): the directory and the notifications.
describe('gcaLicenseManagerPlugin providers at start', () => {
  const PLUGIN_DIRECTORY = 'gcaLicenseManager.directory.mode: gcp-core';
  const CORE_DIRECTORY =
    'gcpCore.directory.mode: http, ldap or google-workspace';
  const CORE_NOTIFICATIONS =
    'gcpCore.notifications.mode: smtp, backstage-notifications or log';
  const KEYS = [PLUGIN_DIRECTORY, CORE_DIRECTORY, CORE_NOTIFICATIONS];

  const directoryModule = createBackendModule({
    pluginId: 'gca-license-manager',
    moduleId: 'test-directory',
    register(env) {
      env.registerInit({
        deps: { directory: gcaDirectoryProviderExtensionPoint },
        async init({ directory }) {
          directory.setProvider({
            id: 'test',
            lookupUser: async () => null,
          });
        },
      });
    },
  });
  const notificationModule = createBackendModule({
    pluginId: 'gca-license-manager',
    moduleId: 'test-notifications',
    register(env) {
      env.registerInit({
        deps: { notifications: gcaNotificationProviderExtensionPoint },
        async init({ notifications }) {
          notifications.setProvider({ id: 'test', send: async () => {} });
        },
      });
    },
  });
  // Overrides of gcp-core's own providers: seen through the id of the effective provider.
  const overrides = {
    'real directory override': {
      directory: { ...createSimulatedDirectoryProvider(), id: 'hr-system' },
    },
    'simulated directory override': {
      directory: createSimulatedDirectoryProvider(),
    },
    'simulated notification override': {
      notifications: {
        id: 'simulated',
        send: async () => ({
          status: 'sent' as const,
          provider: 'simulated',
        }),
      },
    },
  };

  type Setup = {
    /** `gcaLicenseManager.directory.mode`; undefined = absent. */
    directory?: 'simulated' | 'gcp-core';
    coreDirectory?: 'simulated' | 'catalog' | 'http';
    coreNotifications?:
      | 'simulated'
      | 'log'
      | 'smtp'
      | 'backstage-notifications';
    modules?: Array<'directory' | 'notifications'>;
    override?: keyof typeof overrides;
  };
  const start = (setup: Setup, shadow = false) =>
    startTestBackend({
      features: [
        gcaLicenseManagerPlugin,
        noDatabase(),
        mockServices.scheduler.mock().factory,
        ...(setup.override
          ? [gcpCoreServiceFactory({ overrides: overrides[setup.override] })]
          : []),
        ...(setup.modules?.includes('directory') ? [directoryModule] : []),
        ...(setup.modules?.includes('notifications')
          ? [notificationModule]
          : []),
        mockServices.rootConfig.factory({
          data: {
            gcpCore: {
              shadowMode: false,
              clients: { mode: 'google' },
              directory: {
                ...(setup.coreDirectory ? { mode: setup.coreDirectory } : {}),
                http: {
                  url: 'https://directory.example.com/users/{email}',
                  token: 'DIRECTORY-SECRET',
                },
              },
              notifications: {
                ...(setup.coreNotifications
                  ? { mode: setup.coreNotifications }
                  : {}),
                smtp: {
                  host: 'smtp.example.com',
                  from: 'no-reply@example.com',
                },
              },
            },
            gcaLicenseManager: {
              shadowMode: shadow,
              gcp: { mode: 'live', billingAccountId: 'BILLING-VALUE' },
              credentials: {
                mode: 'cloud-identity-groups',
                groups: ['gca-users@example.com'],
              },
              ...(setup.directory
                ? { directory: { mode: setup.directory } }
                : {}),
            },
          },
        }),
      ],
    });

  const real = {
    directory: 'gcp-core',
    coreDirectory: 'catalog',
  } as const;
  const BOTH = [PLUGIN_DIRECTORY, CORE_DIRECTORY];
  const cases: Array<[string, Setup, string[]]> = [
    // directory
    ['nothing set', {}, BOTH],
    ['plugin absent, core simulated', { coreDirectory: 'simulated' }, BOTH],
    [
      'plugin absent, core catalog',
      { coreDirectory: 'catalog' },
      [PLUGIN_DIRECTORY],
    ],
    ['plugin absent, core http', { coreDirectory: 'http' }, [PLUGIN_DIRECTORY]],
    ['plugin simulated, core absent', { directory: 'simulated' }, BOTH],
    [
      'plugin simulated, core catalog',
      { directory: 'simulated', coreDirectory: 'catalog' },
      [PLUGIN_DIRECTORY],
    ],
    [
      'plugin gcp-core, core absent',
      { directory: 'gcp-core' },
      [CORE_DIRECTORY],
    ],
    [
      'plugin gcp-core, core simulated',
      { directory: 'gcp-core', coreDirectory: 'simulated' },
      [CORE_DIRECTORY],
    ],
    ['plugin gcp-core, core catalog', real, []],
    [
      'plugin gcp-core, core http',
      { directory: 'gcp-core', coreDirectory: 'http' },
      [],
    ],
    [
      'plugin gcp-core, real directory override',
      { directory: 'gcp-core', override: 'real directory override' },
      [],
    ],
    [
      'plugin gcp-core, simulated directory override',
      {
        directory: 'gcp-core',
        coreDirectory: 'catalog',
        override: 'simulated directory override',
      },
      [CORE_DIRECTORY],
    ],
    [
      'plugin absent, real directory override',
      { override: 'real directory override' },
      [PLUGIN_DIRECTORY],
    ],
    ['plugin absent, directory module', { modules: ['directory'] }, []],
    [
      'plugin simulated, directory module',
      { directory: 'simulated', modules: ['directory'] },
      [],
    ],
    [
      'plugin gcp-core, core simulated, directory module',
      {
        directory: 'gcp-core',
        coreDirectory: 'simulated',
        modules: ['directory'],
      },
      [],
    ],
    // notifications
    ['notifications absent', real, []],
    ['notifications log', { ...real, coreNotifications: 'log' }, []],
    ['notifications smtp', { ...real, coreNotifications: 'smtp' }, []],
    [
      'notifications backstage',
      { ...real, coreNotifications: 'backstage-notifications' },
      [],
    ],
    [
      'notifications simulated',
      { ...real, coreNotifications: 'simulated' },
      [CORE_NOTIFICATIONS],
    ],
    [
      'notifications simulated by an override',
      { ...real, override: 'simulated notification override' },
      [CORE_NOTIFICATIONS],
    ],
    [
      'notifications simulated, notification module',
      { ...real, coreNotifications: 'simulated', modules: ['notifications'] },
      [],
    ],
    // one message for all
    ['both simulated', { coreNotifications: 'simulated' }, KEYS],
    [
      'both simulated, directory module',
      { coreNotifications: 'simulated', modules: ['directory'] },
      [CORE_NOTIFICATIONS],
    ],
    [
      'both modules, core simulated',
      {
        coreDirectory: 'simulated',
        coreNotifications: 'simulated',
        modules: ['directory', 'notifications'],
      },
      [],
    ],
  ];

  const starts = async (setup: Setup, shadow = false) => {
    const { server } = await start(setup, shadow);
    const res = await request(server).get('/api/gca-license-manager/v1/health');
    expect(res.status).toBe(200);
  };

  it.each(cases.filter(c => c[2].length > 0))(
    'live, %s: refuses',
    async (_name, setup, keys) => {
      const error = await start(setup).then(
        () => undefined,
        (e: Error) => e,
      );
      const message = String(error?.message);
      expect(message).toContain('gcaLicenseManager.shadowMode');
      for (const key of KEYS) {
        expect([key, message.includes(key)]).toEqual([key, keys.includes(key)]);
      }
      // A provider replaced by a simulated one is only fixed by removing the replacement.
      for (const [key, removal] of [
        [CORE_DIRECTORY, 'remove any simulated directory override'],
        [CORE_NOTIFICATIONS, 'remove any simulated notification override'],
      ]) {
        expect(message.includes(removal)).toBe(keys.includes(key));
      }
      for (const value of [
        'BILLING-VALUE',
        'gca-users@example.com',
        'DIRECTORY-SECRET',
        'directory.example.com',
        'smtp.example.com',
      ]) {
        expect(message).not.toContain(value);
      }
    },
  );

  it.each(cases.filter(c => c[2].length === 0))(
    'live, %s: starts',
    async (_name, setup) => {
      await starts(setup);
    },
  );

  it.each(cases)('shadow, %s: starts', async (_name, setup) => {
    await starts(setup, true);
  });
});
