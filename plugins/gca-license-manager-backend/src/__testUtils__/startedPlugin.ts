/**
 * The plugin started as a deployment runs it, on a test database, with fakes at the Google and directory boundaries
 * only. Two starts on one database play a restart with another configuration.
 */
import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { createBackendModule } from '@backstage/backend-plugin-api';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import {
  createSimulatedCloudIdentityGroupsClient,
  directoryFromLookup,
  GcpAuth,
  gcpCoreServiceFactory,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  GcaEligibilityRule,
  gcaEligibilityRuleExtensionPoint,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { Knex } from 'knex';
import request from 'supertest';
import { gcaLicenseManagerPlugin } from '../plugin';

export const ME = 'jane.doe@example.com';
export const OTHER = 'john.roe@example.com';
export const GROUP = 'gca-users@example.com';
export const ORDER = 'billingAccounts/BA/orders/order-1';
const BASE = '/api/gca-license-manager/v1';
export const CHECK = { trainingAck: true, duration: '1M', answers: {} };

/** The Consumer Procurement REST API: one order, five seats unless changed. */
export function fakeGoogle() {
  const state = {
    licensed: new Set<string>(),
    seats: 5,
    down: false,
    /** HTTP status refusing every assignment, or the pool read. */
    refuseAssign: undefined as number | undefined,
    refusePool: undefined as number | undefined,
    /** HTTP status refusing the assignment of one e-mail. */
    refuseFor: new Map<string, number>(),
    /** Every e-mail an assignment was asked for. */
    assignCalls: [] as string[],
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
        state.refuseAssign ??
        users.map(u => state.refuseFor.get(u)).find(Boolean);
      if (status) return new Response('{}', { status });
      for (const u of users) state.licensed.add(u);
      return json({});
    }
    if (url.includes(`${ORDER}/licensePool:enumerateLicensedUsers`))
      return json({
        licensedUsers: [...state.licensed].map(username => ({ username })),
      });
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
    /** E-mails the directory knows without saying whether they are active. */
    noStatus: new Set<string>(),
    /** E-mails whose lookup always errors, the directory answering for the others. */
    broken: new Set<string>(),
    lookups: [] as string[],
  };
  const provider = directoryFromLookup(id, async email => {
    state.lookups.push(email);
    if (state.down || state.broken.has(email))
      throw new Error('directory HTTP 503');
    const attributes: Record<string, string> = {};
    if (!state.noCode.has(email)) attributes.eligibilityCode = 'ENG1';
    const activity = state.noStatus.has(email) ? 'unknown' : 'active';
    return { email, activity: activity as 'active' | 'unknown', attributes };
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
  /** `policy.eligibility.requireTrainingAttestation`. */
  training?: boolean;
  /** The root logger of the started backend. */
  logger?: ReturnType<typeof mockServices.logger.mock>;
  /** Adopter eligibility rules, installed as a module would. */
  rules?: GcaEligibilityRule[];
}

export async function startPlugin(
  opts: StartOptions,
  fakes: {
    directory: ReturnType<typeof fakeDirectory>;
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
      createBackendModule({
        pluginId: 'gca-license-manager',
        moduleId: 'test-rules',
        register(env) {
          env.registerInit({
            deps: { rules: gcaEligibilityRuleExtensionPoint },
            async init({ rules }) {
              for (const rule of opts.rules ?? []) rules.addRule(rule);
            },
          });
        },
      }),
      gcpCoreServiceFactory({
        overrides: {
          auth,
          directory: fakes.directory.provider,
          clients: { cloudIdentityGroups: fakes.groups },
        },
      }),
      catalogServiceMock.factory({
        entities: [user('jane', ME), user('john', OTHER)],
      }),
      mockServices.database.mock({
        getClient: async () => opts.knex,
        migrations: { skip: false },
      }).factory,
      mockServices.scheduler.mock().factory,
      ...(opts.logger ? [opts.logger.factory] : []),
      mockServices.rootConfig.factory({
        data: {
          gcpCore: {
            shadowMode: Boolean(opts.shadow),
            clients: { mode: 'google' },
          },
          gcaLicenseManager: {
            shadowMode: Boolean(opts.shadow),
            gcp: { mode: 'live', billingAccountId: 'BA' },
            credentials: { mode: 'cloud-identity-groups', groups: [GROUP] },
            directory: { mode: opts.directory ?? 'gcp-core' },
            policy: {
              eligibility: {
                requireTrainingAttestation: Boolean(opts.training),
              },
            },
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
  /** *Run now*, waiting while a run started by another job holds the lock. */
  const run = async (job: string) => {
    for (let i = 0; i < 100; i++) {
      const res = await post(`/admin/jobs/${job}/run`);
      if (res.status !== 409) return res.body;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`job ${job} stayed locked`);
  };
  /** A job may start another one in the background: the pool is left idle before the test drops its database. */
  const stop = async () => {
    const { pool } = opts.knex.client;
    for (let idle = 0, i = 0; idle < 5 && i < 500; i++) {
      idle = pool.numUsed() + pool.numPendingAcquires() === 0 ? idle + 1 : 0;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await backend.stop();
  };
  return { post, get, run, stop };
}
