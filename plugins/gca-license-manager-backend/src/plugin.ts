import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import {
  GCA_LICENSE_MANAGER_CONFIG_ROOT,
  GCA_LICENSE_MANAGER_PLUGIN_ID,
  GcaConfig,
  gcaLicenseManagerPermissions,
  readGcaConfig,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  gcaApprovalHookExtensionPoint,
  gcaCredentialsProviderExtensionPoint,
  gcaDirectoryProviderExtensionPoint,
  gcaEligibilityRuleExtensionPoint,
  gcaExternalGrantsSourceExtensionPoint,
  gcaNotificationProviderExtensionPoint,
  gcaUsageProviderExtensionPoint,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import {
  createUserIdentityResolver,
  GcpCoreService,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import Router from 'express-promise-router';
import { applyMigrations } from './database/migrations';
import { GcaExtensions } from './extensions';
import { createJobsRouter } from './jobs/router';
import { registerGcaJobs } from './jobs/registry';
import { JobRunner } from './jobs/runner';
import { scheduleJobs } from './jobs/schedule';
import { createAdminRouter } from './service/adminRouter';
import { DelayedService } from './service/delayed';
import { STOP_WAIT_MS } from './service/noticeOutbox';
import { createMeRouter } from './service/meRouter';
import { WaitingService } from './service/waiting';
import { createGcaServices, seedSimulation } from './wiring';

/**
 * A live plugin runs on real access and real providers only, and on a gcp-core that sends its writes. Returns what
 * stops the start, with every key to change and no configured value.
 *
 * The effective values count: gcp-core's authentication mode and provider ids (overrides included), its settings with
 * their defaults, and the plugin's adopter modules. gcp-core does not tell whether a client or the authentication is
 * overridden, so the groups check reads its settings only; an adopter's credentials module is checked for the
 * authentication only.
 */
function liveStartProblem(
  config: GcaConfig,
  extensions: GcaExtensions,
  gcpCore: Pick<
    GcpCoreService,
    'auth' | 'settings' | 'directory' | 'notifications'
  >,
): string | undefined {
  if (config.shadowMode) return undefined;
  // `simulated` credentials already stop a live start: their replacement may well be the groups.
  const groups = !extensions.credentials && config.credentials.mode !== 'none';
  // The effective mode of the service, an adopter's authentication override included.
  const simulatedAuth = gcpCore.auth.mode === 'simulated';
  const simulatedClients = gcpCore.settings.clientsMode === 'simulated';
  const reasons: string[] = [];
  const changes: string[] = [];
  if (simulatedAuth) {
    reasons.push(
      'gcp-core authentication is simulated (every call to Google would be refused)',
    );
  }
  if (groups && simulatedClients) {
    reasons.push(
      'the gcp-core groups client is simulated (no user would get access)',
    );
  }
  if (simulatedAuth && simulatedClients) {
    // Which of the two simulates the authentication is not exposed: both are named.
    changes.push(
      `set gcpCore.clients.mode: google and remove any simulated authentication override${
        groups ? '' : ' (or supply a real authentication override instead)'
      }`,
    );
  } else if (simulatedAuth) {
    changes.push(
      'replace the simulated authentication override by a real authentication override, or remove it',
    );
  } else if (groups && simulatedClients) {
    changes.push('set gcpCore.clients.mode: google');
  }
  if (groups && gcpCore.settings.shadowMode) {
    reasons.push(
      'gcpCore.shadowMode is true, its default (every group write would be refused)',
    );
    changes.push('set gcpCore.shadowMode: false');
  }
  // Without the groups, gcp-core's shadow mode would still swallow every notification.
  if (!groups && !extensions.notifications && gcpCore.settings.shadowMode) {
    reasons.push(
      'gcpCore.shadowMode is true, its default (every notification would be skipped)',
    );
    changes.push('set gcpCore.shadowMode: false');
  }
  if (!extensions.directory) {
    const simulatedProvider = config.directory.mode === 'simulated';
    const simulatedCore = gcpCore.directory.id === 'simulated';
    if (simulatedProvider || simulatedCore) {
      reasons.push('the directory is simulated');
      if (simulatedProvider)
        changes.push('set gcaLicenseManager.directory.mode: gcp-core');
      if (simulatedCore)
        changes.push(
          'set gcpCore.directory.mode: http, ldap or google-workspace (catalog is degraded) and remove any simulated directory override',
        );
    }
  }
  if (!extensions.notifications && gcpCore.notifications.id === 'simulated') {
    reasons.push('notifications are simulated');
    changes.push(
      'set gcpCore.notifications.mode: smtp, backstage-notifications or log and remove any simulated notification override',
    );
  }
  if (reasons.length === 0) return undefined;
  return `gcaLicenseManager.shadowMode is false while ${reasons.join(
    ' and ',
  )}: ${changes.join(' and ')}; or set gcaLicenseManager.shadowMode: true`;
}

/**
 * Backend plugin of the GCA license manager (New Backend System, ADR 0001).
 *
 * @public
 */
export const gcaLicenseManagerPlugin = createBackendPlugin({
  pluginId: GCA_LICENSE_MANAGER_PLUGIN_ID,
  register(env) {
    const extensions = new GcaExtensions();
    env.registerExtensionPoint(gcaDirectoryProviderExtensionPoint, {
      setProvider: p => extensions.set('directory', 'directory provider', p),
    });
    env.registerExtensionPoint(gcaEligibilityRuleExtensionPoint, {
      addRule: rule => {
        extensions.rules.push(rule);
      },
    });
    env.registerExtensionPoint(gcaCredentialsProviderExtensionPoint, {
      setProvider: p =>
        extensions.set('credentials', 'credentials provider', p),
    });
    env.registerExtensionPoint(gcaUsageProviderExtensionPoint, {
      setProvider: p => extensions.set('usage', 'usage provider', p),
    });
    env.registerExtensionPoint(gcaNotificationProviderExtensionPoint, {
      setProvider: p =>
        extensions.set('notifications', 'notification provider', p),
    });
    env.registerExtensionPoint(gcaApprovalHookExtensionPoint, {
      addHook: hook => {
        extensions.hooks.push(hook);
      },
    });
    env.registerExtensionPoint(gcaExternalGrantsSourceExtensionPoint, {
      setSource: s =>
        extensions.set('externalGrants', 'external grants source', s),
    });
    env.registerInit({
      deps: {
        httpRouter: coreServices.httpRouter,
        logger: coreServices.logger,
        permissionsRegistry: coreServices.permissionsRegistry,
        config: coreServices.rootConfig,
        database: coreServices.database,
        scheduler: coreServices.scheduler,
        httpAuth: coreServices.httpAuth,
        permissions: coreServices.permissions,
        auth: coreServices.auth,
        userInfo: coreServices.userInfo,
        catalog: catalogServiceRef,
        gcpCore: gcpCoreServiceRef,
        lifecycle: coreServices.lifecycle,
      },
      async init({
        httpRouter,
        logger,
        permissionsRegistry,
        config,
        database,
        scheduler,
        httpAuth,
        permissions,
        auth,
        userInfo,
        catalog,
        gcpCore,
        lifecycle,
      }) {
        const settings = readGcaConfig(
          config.getOptional(GCA_LICENSE_MANAGER_CONFIG_ROOT),
          {
            production: process.env.NODE_ENV === 'production',
          },
        );
        for (const issue of settings.issues) {
          // The key and the rule only: a value may be a secret.
          logger.warn(`${issue.path}: ${issue.message}; the default applies`);
        }
        // One error for the plugin's own keys and gcp-core's, so that every key is changed in one go.
        const problems = settings.fatal
          ? [settings.issues.map(i => i.path).join(', ')]
          : [];
        const live = liveStartProblem(settings.config, extensions, gcpCore);
        if (live) problems.push(live);
        if (problems.length > 0) {
          throw new Error(
            `gca-license-manager: invalid configuration: ${problems.join(
              '; ',
            )}`,
          );
        }
        const knex = await database.getClient();
        if (!database.migrations?.skip) {
          // SUITE.md §3: PostgreSQL 16; SQLite is never a target (partial indexes, triggers, TIMESTAMPTZ).
          if (knex.client.dialect !== 'postgresql') {
            throw new Error(
              `gca-license-manager needs PostgreSQL, not ${knex.client.dialect}`,
            );
          }
          await applyMigrations(knex);
        }
        const services = createGcaServices({
          knex,
          config: settings.config,
          extensions,
          gcpCore,
          catalog: {
            getEntities: async request =>
              catalog.getEntities(request, {
                credentials: await auth.getOwnServiceCredentials(),
              }),
          },
          logger,
        });
        if (!database.migrations?.skip) {
          await seedSimulation(knex, settings.config, services.procurement);
        }
        if (settings.config.shadowMode) {
          logger.info(
            'gca-license-manager runs in shadow mode: no write to Google',
          );
        }
        // docs/DECISIONS.md `directory.sources`: `catalog` is the degraded mode.
        if (
          !settings.config.shadowMode &&
          !extensions.directory &&
          settings.config.directory.mode === 'gcp-core' &&
          gcpCore.directory.id === 'catalog'
        ) {
          logger.warn(
            'gcpCore.directory.mode is catalog while gcaLicenseManager.shadowMode is false: the catalog cannot confirm that a person has left (an absent user is only "not found"); use http, ldap or google-workspace',
          );
        }
        if (extensions.rules.length > 0) {
          logger.info(
            `custom eligibility rules: ${extensions
              .orderedRules()
              .map(r => r.id)
              .join(', ')}`,
          );
        }
        // The operator has not finished going live (issue #89): said, never a reason not to start.
        try {
          if (await services.allowlist.noUsableCode()) {
            logger.warn(
              'gca-license-manager is live with no authorised eligibility code that can match: no request is approved ' +
                'automatically; add the codes with POST /v1/admin/allowlist',
            );
          }
        } catch (e) {
          logger.warn(
            `the authorised eligibility codes could not be counted (${
              (e as Error).message
            })`,
          );
        }
        permissionsRegistry.addPermissions(gcaLicenseManagerPermissions);
        const router = Router();
        // SUITE.md §5: `GET /v1/health` is public.
        router.get('/v1/health', (_req, res) => {
          res.json({ status: 'ok' });
        });
        // Each run is locked and recorded in job_runs.
        const runner = new JobRunner({ knex, logger });
        const jobs = registerGcaJobs({
          runner,
          knex,
          config: settings.config,
          services,
          extensions,
          logger,
        });
        // What goes on after an answer, the queue run of a freed seat then the e-mails, ends before the database
        // closes; one limit for both.
        lifecycle.addShutdownHook(async () => {
          const started = Date.now();
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            jobs.settled(),
            new Promise<void>(resolve => {
              timer = setTimeout(resolve, STOP_WAIT_MS);
            }),
          ]);
          clearTimeout(timer);
          await services.adminAlerts.stop(
            Math.max(0, STOP_WAIT_MS - (Date.now() - started)),
          );
        });
        await scheduleJobs({ scheduler, runner, jobs: settings.config.jobs });
        const identity = createUserIdentityResolver({
          userInfo,
          catalog,
          auth,
          logger,
        });
        router.use(
          createJobsRouter({ runner, httpAuth, permissions, identity }),
        );
        // Before the user routes, whose body parser would otherwise read an admin body before the permission check.
        const entries = {
          ...services.entries,
          onSeatFreed: () => jobs.kickQueue('admin'),
        };
        router.use(
          createAdminRouter({
            allowlist: services.allowlist,
            approvals: services.approvals,
            waiting: new WaitingService(entries),
            delayed: new DelayedService(entries),
            httpAuth,
            permissions,
            identity,
            codeLabel: settings.config.policy.eligibility.codeLabel,
            shadowMode: settings.config.shadowMode,
            rejectionEmail:
              settings.config.notifications.events.requestRejected,
            closeEmail: settings.config.notifications.events.requestCancelled,
            durations: settings.config.policy.durations.map(
              ({ code, label }) => ({ code, label }),
            ),
          }),
        );
        router.use(
          createMeRouter({
            service: services.requests,
            httpAuth,
            permissions,
            identity,
          }),
        );
        httpRouter.use(router);
        httpRouter.addAuthPolicy({
          path: '/v1/health',
          allow: 'unauthenticated',
        });
        logger.info('gca-license-manager backend started');
      },
    });
  },
});
