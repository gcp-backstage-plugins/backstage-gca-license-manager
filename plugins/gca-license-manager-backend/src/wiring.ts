/**
 * Builds the services from the configuration, the adopter's extensions and gcp-core (issue #17). Precedence for each
 * provider: the adopter's module (extension point), then the configured mode, then the simulator (spec §8, §11.2).
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { GcaConfig } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type {
  GcaCredentialsProvider,
  GcaDirectoryProvider,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import {
  createDatabaseAuditLog,
  GcpCoreService,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import { GcaExtensions } from './extensions';
import { externalAccountPolicy } from './service/externalAccounts';
import { AdminRoster, RoleCatalog } from './service/adminRoster';
import { LiveProcurementClient, ProcurementClient } from './procurement/client';
import {
  SIMULATED_ORDER_PREFIX,
  SimulatedProcurement,
} from './procurement/simulator';
import {
  ApiCallRecorder,
  createApiCallRecorder,
  instrumentProcurement,
} from './procurement/telemetry';
import type { EntryDeps } from './service/adminClose';
import { AllowlistService } from './service/allowlist';
import { ApprovalsService } from './service/approvals';
import {
  createGroupsCredentials,
  createNoCredentials,
  createSimulatedCredentials,
} from './service/credentials';
import { createAccessHealth } from './service/accessHealth';
import {
  createSimulatedDirectory,
  fromGcpCoreDirectory,
} from './service/directory';
import { FulfilmentService } from './service/fulfilment';
import { NoticeOutbox } from './service/noticeOutbox';
import {
  Notifier,
  sendThroughExtension,
  sendThroughGcpCore,
} from './service/notifier';
import { LicenseRemoval } from './service/removal';
import { RequestService } from './service/requests';
import { AUDIT_TABLE, SIMULATOR_ACTOR } from './service/writes';

export { AUDIT_TABLE, SIMULATOR_ACTOR };

export interface GcaServices {
  procurement: ProcurementClient;
  directory: GcaDirectoryProvider;
  credentials: GcaCredentialsProvider;
  fulfilment: FulfilmentService;
  removal: LicenseRemoval;
  notifier: Notifier;
  requests: RequestService;
  allowlist: AllowlistService;
  approvals: ApprovalsService;
  /** E-mails sent after the fact; `alert` tells the administrators. */
  adminAlerts: NoticeOutbox;
  /** What the administration of the waiting list and of the recovery buffer needs. */
  entries: EntryDeps & { directorySource: string };
  recordCall: ApiCallRecorder;
}

export function createProcurement(opts: {
  config: GcaConfig;
  gcpCore: Pick<GcpCoreService, 'auth'>;
  recordCall: ApiCallRecorder;
  now?: () => Date;
}): ProcurementClient {
  const { gcp } = opts.config;
  if (gcp.mode === 'live') {
    return new LiveProcurementClient({
      billingAccountId: gcp.billingAccountId,
      quotaProject: gcp.quotaProject || undefined,
      getAccessToken: () => opts.gcpCore.auth.getAccessToken(),
      onCall: opts.recordCall,
    });
  }
  return instrumentProcurement(
    new SimulatedProcurement({
      billingAccountId: gcp.billingAccountId || 'SIMULATED-BILLING-ACCOUNT',
      seats: gcp.simulatedSeats,
      now: opts.now,
    }),
    opts.recordCall,
  );
}

export function selectCredentials(
  config: GcaConfig,
  extensions: GcaExtensions,
  gcpCore: Pick<GcpCoreService, 'clients'>,
): GcaCredentialsProvider {
  if (extensions.credentials) return extensions.credentials;
  switch (config.credentials.mode) {
    case 'cloud-identity-groups':
      return createGroupsCredentials(
        gcpCore.clients.cloudIdentityGroups,
        config.credentials.groups,
      );
    case 'none':
      return createNoCredentials();
    default:
      return createSimulatedCredentials();
  }
}

/**
 * In simulated mode the simulated accounts' code is allowed (never by a live plugin), and the simulated order is the
 * current one.
 */
export async function seedSimulation(
  knex: Knex,
  config: GcaConfig,
  procurement: ProcurementClient,
): Promise<void> {
  if (config.directory.mode === 'simulated' && config.shadowMode) {
    await knex('allowed_eligibility_codes')
      .insert({
        code: config.directory.simulatedCode.trim().toLowerCase(),
        added_by: SIMULATOR_ACTOR,
      })
      .onConflict('code')
      .ignore();
  }
  if (config.gcp.mode === 'live') {
    // An order of the simulator, left by an earlier run, is never current once Google is real.
    await knex('subscriptions')
      .where('id', 'like', `%/orders/${SIMULATED_ORDER_PREFIX}%`)
      .update({ is_current: false, state: 'INACTIVE' });
  } else {
    if (await knex('subscriptions').where({ is_current: true }).first()) return;
    const [order] = await procurement.listOrders('JOB');
    if (!order) return;
    await knex('subscriptions')
      .insert({
        id: order.name,
        state: 'ACTIVE',
        is_current: true,
        seats_total: config.gcp.simulatedSeats,
      })
      .onConflict('id')
      .ignore();
  }
}

export function createGcaServices(opts: {
  knex: Knex;
  config: GcaConfig;
  extensions: GcaExtensions;
  gcpCore: Pick<
    GcpCoreService,
    'auth' | 'clients' | 'directory' | 'notifications'
  > &
    Partial<Pick<GcpCoreService, 'settings'>>;
  /** Reads the members of `roles.*` entries that are catalog group references. */
  catalog?: RoleCatalog;
  logger: LoggerService;
  now?: () => Date;
}): GcaServices {
  const { knex, config, extensions, gcpCore, logger } = opts;
  const recordCall = createApiCallRecorder(knex, logger);
  const procurement = createProcurement({
    config,
    gcpCore,
    recordCall,
    now: opts.now,
  });
  const credentials = selectCredentials(config, extensions, gcpCore);
  const audit = createDatabaseAuditLog({ knex, table: AUDIT_TABLE });
  const removal = new LicenseRemoval({
    knex,
    procurement,
    credentials,
    audit,
    logger,
    shadowMode: config.shadowMode,
    now: opts.now,
  });
  const notifier = new Notifier({
    knex,
    send: extensions.notifications
      ? sendThroughExtension(extensions.notifications)
      : sendThroughGcpCore(gcpCore.notifications),
    logger,
    shadowMode: config.shadowMode,
    events: config.notifications.events,
    links: {
      userGuide: config.links.userGuide,
      adminGuide: config.links.adminGuide,
    },
    now: opts.now,
    audit,
  });
  const roster = new AdminRoster({
    groups: gcpCore.clients.cloudIdentityGroups,
    groupsSimulated: gcpCore.settings?.clientsMode === 'simulated',
    catalog: opts.catalog,
    roles: config.roles,
    logger,
  });
  const adminAlerts = new NoticeOutbox({
    knex,
    notifier,
    roster,
    events: config.notifications.events,
    externalAccounts: externalAccountPolicy(config),
    shadowMode: config.shadowMode,
    retentionDays: config.retention.notificationsDays,
    logger,
  });
  const late: { requests?: RequestService } = {};
  const fulfilment = new FulfilmentService({
    knex,
    procurement,
    credentials,
    audit,
    logger,
    shadowMode: config.shadowMode,
    durations: config.policy.durations,
    bufferMaxAttempts: config.policy.bufferMaxAttempts,
    now: opts.now,
    adminAlerts,
    // The request service is built below: it needs the fulfilment.
    accessAnswer: id => late.requests!.accessAnswer(id),
  });
  let directory = extensions.directory;
  if (!directory)
    directory =
      config.directory.mode === 'gcp-core'
        ? fromGcpCoreDirectory(gcpCore.directory, config.directory.fieldMapping)
        : createSimulatedDirectory({
            eligibilityCode: config.directory.simulatedCode,
            status:
              config.policy.eligibility.allowedAccountStatuses[0] ?? 'ACTIVE',
          });
  const directorySource = extensions.directory
    ? `module:${directory.id}`
    : directory.id;
  const allowlist = new AllowlistService({
    knex,
    codePattern: config.policy.eligibility.codePattern,
    shadowMode: config.shadowMode,
    directorySource,
  });
  const requests = new RequestService({
    knex,
    config,
    fulfilment,
    directory,
    directorySource,
    rules: extensions.orderedRules(),
    hooks: extensions.hooks,
    notifier,
    adminAlerts,
    credentials,
    audit,
    logger,
    now: opts.now,
    access: createAccessHealth({
      credentials,
      shadowMode: config.shadowMode,
      logger,
      now: opts.now,
    }),
  });
  late.requests = requests;
  const entries = {
    knex,
    config,
    fulfilment,
    requests,
    credentials,
    audit,
    notices: adminAlerts,
    logger,
    now: opts.now,
    directorySource,
  };
  return {
    entries,
    procurement,
    directory,
    credentials,
    fulfilment,
    removal,
    notifier,
    requests,
    allowlist,
    approvals: new ApprovalsService({
      knex,
      config,
      notices: adminAlerts,
      fulfilment,
      requests,
      directory,
      directorySource,
      hooks: extensions.hooks,
      logger,
      now: opts.now,
    }),
    adminAlerts,
    recordCall,
  };
}
