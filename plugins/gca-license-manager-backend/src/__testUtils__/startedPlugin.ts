/**
 * The plugin started as a deployment runs it, on a test database, with fakes at the Google and directory boundaries
 * only. Two starts on one database play a restart with another configuration.
 */
import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import {
  BackendFeature,
  coreServices,
  createBackendModule,
  createServiceFactory,
  LoggerService,
} from '@backstage/backend-plugin-api';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import {
  createSimulatedCloudIdentityGroupsClient,
  directoryFromLookup,
  GcpAuth,
  gcpCoreServiceFactory,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  GcaApprovalHook,
  gcaApprovalHookExtensionPoint,
  GcaEligibilityRule,
  gcaEligibilityRuleExtensionPoint,
  GcaNotificationProvider,
  gcaNotificationProviderExtensionPoint,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { Knex } from 'knex';
import request from 'supertest';
import { gcaLicenseManagerPlugin } from '../plugin';

export const ME = 'jane.doe@example.com';
export const OTHER = 'john.roe@example.com';
export const GROUP = 'gca-users@example.com';
export const ORDER = 'billingAccounts/BA/orders/order-1';
export const BASE = '/api/gca-license-manager/v1';
export const CHECK = { trainingAck: true, duration: '1M', answers: {} };
/** The columns of a request row that the fake directory checked. */
export const CHECKED = {
  dir_provider: 'gcp-core:hr-system',
  dir_provider_at: new Date('2030-01-01T00:00:00Z'),
  dir_checked_at: new Date('2030-01-01T00:00:00Z'),
};

/**
 * The body of a call a test builds on. Any other answer than 200 fails here, naming the call, its status and its body:
 * without this, the next call of the test fails on a missing field and hides the cause (issue #127).
 */
export function answered(res: request.Response) {
  if (res.status !== 200)
    throw new Error(
      `${(res as any).req?.method} ${(res as any).req?.path}: ${res.status} ${
        res.text
      }`,
    );
  return res.body;
}

/** The Consumer Procurement REST API: one order, five seats unless changed. */
export function fakeGoogle() {
  const state = {
    licensed: new Set<string>(),
    seats: 5,
    down: false,
    /** HTTP status answered to `licensePool:assign`, when set. */
    assignStatus: 0,
    /** HTTP status refusing every assignment, or the pool read. */
    refuseAssign: undefined as number | undefined,
    refusePool: undefined as number | undefined,
    /** HTTP status refusing the assignment of one e-mail. */
    refuseFor: new Map<string, number>(),
    /** Every e-mail an assignment was asked for. */
    assignCalls: [] as string[],
    /** Google does not say who is licensed. */
    enumerateDown: false,
    /** Runs before the licensed users are answered. */
    onEnumerate: undefined as undefined | (() => Promise<unknown>),
  };
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
    });
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (state.down) throw new TypeError('fetch failed');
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
    if (url.endsWith(`${ORDER}/licensePool`) && state.refusePool)
      return new Response('{}', { status: state.refusePool });
    if (url.endsWith(`${ORDER}/licensePool`))
      return json({
        licenseAssignmentProtocol: { manualAssignmentType: {} },
        availableLicenseCount: state.seats - state.licensed.size,
        totalLicenseCount: state.seats,
      });
    if (url.endsWith(`${ORDER}/licensePool:assign`)) {
      const users: string[] = JSON.parse(String(init?.body)).usernames;
      state.assignCalls.push(...users);
      const status =
        state.assignStatus ||
        state.refuseAssign ||
        users.map(u => state.refuseFor.get(u)).find(Boolean);
      if (status) return new Response('{}', { status });
      for (const u of users) state.licensed.add(u);
      return json({});
    }
    if (url.endsWith(`${ORDER}/licensePool:unassign`)) {
      for (const u of JSON.parse(String(init?.body)).usernames)
        state.licensed.delete(u);
      return json({});
    }
    if (url.includes(`${ORDER}/licensePool:enumerateLicensedUsers`)) {
      if (state.enumerateDown) return new Response('{}', { status: 503 });
      await state.onEnumerate?.();
      return json({
        licensedUsers: [...state.licensed].map(username => ({ username })),
      });
    }
    return new Response('{}', { status: 404 });
  });
  return state;
}

/** The enterprise directory: an active account with the code `ENG1`, unless changed per e-mail. */
export function fakeDirectory(id = 'hr-system') {
  const state = {
    down: false,
    /** E-mails without an eligibility code. */
    noCode: new Set<string>(),
    /** E-mails of accounts the directory names inactive. */
    inactive: new Set<string>(),
    /** E-mails the directory knows without saying whether they are active. */
    noStatus: new Set<string>(),
    /** E-mails whose lookup always errors, the directory answering for the others. */
    broken: new Set<string>(),
    lookups: [] as string[],
    /** Runs once a lookup is asked, before it is answered. */
    onLookup: undefined as undefined | ((email: string) => Promise<unknown>),
    /** E-mails the directory does not know. */
    gone: new Set<string>(),
    /** Attributes added to every account. */
    attributes: {} as Record<string, string>,
    /** The eligibility code of every account that has one. */
    code: 'ENG1',
    /** Further directory attributes per e-mail. */
    attributesOf: new Map<string, Record<string, string>>(),
  };
  const provider = directoryFromLookup(id, async email => {
    state.lookups.push(email);
    await state.onLookup?.(email);
    if (state.down || state.broken.has(email))
      throw new Error('directory HTTP 503');
    if (state.gone.has(email)) return undefined;
    const attributes: Record<string, string> = { ...state.attributes };
    if (!state.noCode.has(email)) attributes.eligibilityCode = state.code;
    let activity: 'active' | 'inactive' | 'unknown' = 'active';
    if (state.inactive.has(email)) activity = 'inactive';
    if (state.noStatus.has(email)) activity = 'unknown';
    Object.assign(attributes, state.attributesOf.get(email));
    return { email, activity, attributes };
  });
  return { state, provider };
}

export interface StartOptions {
  knex: Knex;
  /** Default false: the plugin is live. */
  shadow?: boolean;
  /** `gcaLicenseManager.directory.mode`; `simulated` is the plugin's own simulator. */
  directory?: 'gcp-core' | 'simulated';
  /** What obtaining a Google access token answers (default: a token). */
  accessToken?: () => Promise<string>;
  /** `policy.eligibility.requireTrainingAttestation`; left to `policy` or the default when absent. */
  training?: boolean;
  /** `gcaLicenseManager.credentials.mode`; default the groups. */
  credentials?: 'none';
  /** Adopter eligibility rules, installed as a module would. */
  rules?: GcaEligibilityRule[];
  /** Lifecycle hooks, installed as a module would. */
  hooks?: GcaApprovalHook[];
  /** Permissions the policy refuses; every other one is allowed. */
  denied?: string[];
  logger?: LoggerService;
  /** `gcaLicenseManager.policy`. */
  policy?: any;
  /** A notification provider, installed as a module would. */
  notifications?: GcaNotificationProvider;
  /** Further `gcaLicenseManager` keys (`roles`, `notifications`...). */
  config?: Record<string, unknown>;
  /** Further backend features, such as a logger to read. */
  features?: BackendFeature[];
  /** Further catalog entities. */
  entities?: Array<Record<string, any>>;
  /** `gcpCore.directory`: gcp-core's own source then answers, instead of the fake provider. */
  coreDirectory?: Record<string, any>;
}

export async function startPlugin(
  opts: StartOptions,
  fakes: {
    /** Unused with `coreDirectory`. */
    directory?: ReturnType<typeof fakeDirectory>;
    groups: ReturnType<typeof createSimulatedCloudIdentityGroupsClient>;
  },
) {
  const auth: GcpAuth = {
    mode: 'adc',
    getAccessToken: opts.accessToken ?? (async () => 'token'),
    getRequestHeaders: async () => ({}),
  };
  const user = (name: string, email: string) => ({
    apiVersion: 'backstage.io/v1alpha1',
    kind: 'User',
    metadata: { name, namespace: 'default' },
    spec: { profile: { email } },
  });
  const backend = await startTestBackend({
    features: [
      gcaLicenseManagerPlugin,
      ...(opts.features ?? []),
      createBackendModule({
        pluginId: 'gca-license-manager',
        moduleId: 'test-rules',
        register(env) {
          env.registerInit({
            deps: {
              rules: gcaEligibilityRuleExtensionPoint,
              hooks: gcaApprovalHookExtensionPoint,
            },
            async init({ rules, hooks }) {
              for (const rule of opts.rules ?? []) rules.addRule(rule);
              for (const hook of opts.hooks ?? []) hooks.addHook(hook);
            },
          });
        },
      }),
      ...(opts.notifications
        ? [
            createBackendModule({
              pluginId: 'gca-license-manager',
              moduleId: 'test-notifications',
              register(env) {
                env.registerInit({
                  deps: {
                    notifications: gcaNotificationProviderExtensionPoint,
                  },
                  async init({ notifications }) {
                    notifications.setProvider(opts.notifications!);
                  },
                });
              },
            }),
          ]
        : []),
      gcpCoreServiceFactory({
        overrides: {
          auth,
          ...(opts.coreDirectory
            ? {}
            : { directory: fakes.directory!.provider }),
          clients: { cloudIdentityGroups: fakes.groups },
        },
      }),
      catalogServiceMock.factory({
        entities: [
          user('jane', ME),
          user('john', OTHER),
          ...((opts.entities ?? []) as any[]),
        ],
      }),
      mockServices.database.mock({
        getClient: async () => opts.knex,
        migrations: { skip: false },
      }).factory,
      mockServices.scheduler.mock().factory,
      mockServices.permissions.mock({
        authorize: async requests =>
          requests.map(r => ({
            result: opts.denied?.includes(r.permission.name)
              ? AuthorizeResult.DENY
              : AuthorizeResult.ALLOW,
          })),
      }).factory,
      ...(opts.logger
        ? [
            createServiceFactory({
              service: coreServices.logger,
              deps: {},
              factory: () => opts.logger!,
            }),
          ]
        : []),
      mockServices.rootConfig.factory({
        data: {
          gcpCore: {
            shadowMode: Boolean(opts.shadow),
            clients: { mode: 'google' },
            ...(opts.coreDirectory ? { directory: opts.coreDirectory } : {}),
          },
          gcaLicenseManager: {
            shadowMode: Boolean(opts.shadow),
            gcp: { mode: 'live', billingAccountId: 'BA' },
            credentials:
              opts.credentials === 'none'
                ? { mode: 'none' }
                : { mode: 'cloud-identity-groups', groups: [GROUP] },
            directory: { mode: opts.directory ?? 'gcp-core' },
            ...(opts.policy ? { policy: opts.policy } : {}),
            ...(opts.training === undefined
              ? {}
              : {
                  policy: {
                    ...opts.policy,
                    eligibility: {
                      ...opts.policy?.eligibility,
                      requireTrainingAttestation: opts.training,
                    },
                  },
                }),
            ...opts.config,
          },
        },
      }),
    ],
  });
  const as = (email: string) =>
    mockCredentials.user.header(
      `user:default/${email === OTHER ? 'john' : 'jane'}`,
    );
  const post = (path: string, email = ME) =>
    request(backend.server)
      .post(`${BASE}${path}`)
      .set('authorization', as(email));
  const get = (path: string, email = ME) =>
    request(backend.server)
      .get(`${BASE}${path}`)
      .set('authorization', as(email));
  const del = (path: string, email = ME) =>
    request(backend.server)
      .delete(`${BASE}${path}`)
      .set('authorization', as(email));
  /** Without credentials. */
  const anonymous = () => request(backend.server);
  /** *Run now*, waiting while a run started by another job holds the lock. */
  const run = async (job: string) => {
    for (let i = 0; i < 100; i++) {
      const res = await post(`/admin/jobs/${job}/run`);
      if (res.status !== 409) return answered(res);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`job ${job} stayed locked`);
  };
  /** Waits for the work the plugin does after it answered (the database pool idle). */
  const settled = async () => {
    const { pool } = opts.knex.client;
    for (let idle = 0, i = 0; idle < 5 && i < 500; i++) {
      idle = pool.numUsed() + pool.numPendingAcquires() === 0 ? idle + 1 : 0;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  /** A job may start another one in the background: the pool is left idle before the test drops its database. */
  const stop = async () => {
    await settled();
    await backend.stop();
  };
  /** The stop of the backend alone, without waiting first: what its own shutdown hooks wait for. */
  const stopNow = () => backend.stop();
  return { post, get, del, anonymous, run, stop, stopNow, settled };
}
