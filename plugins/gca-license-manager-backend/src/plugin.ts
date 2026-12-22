import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import {
  GCA_LICENSE_MANAGER_CONFIG_ROOT,
  GCA_LICENSE_MANAGER_PLUGIN_ID,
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
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import Router from 'express-promise-router';
import { applyMigrations } from './database/migrations';
import { GcaExtensions } from './extensions';
import { createJobsRouter } from './jobs/router';
import { registerGcaJobs } from './jobs/registry';
import { JobRunner } from './jobs/runner';
import { scheduleJobs } from './jobs/schedule';
import { createMeRouter } from './service/meRouter';
import { createGcaServices, seedSimulation } from './wiring';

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
        if (settings.fatal) {
          throw new Error(
            `gca-license-manager: invalid configuration: ${settings.issues
              .map(i => i.path)
              .join(', ')}`,
          );
        }
        // gcp-core refuses every group write while its own switch is on (CONFIG_INVALID): a live plugin would fail
        // each grant and empty the waiting list. An adopter's credentials module or a simulated client is not held.
        if (
          !settings.config.shadowMode &&
          !extensions.credentials &&
          settings.config.credentials.mode === 'cloud-identity-groups' &&
          gcpCore.settings.clientsMode !== 'simulated' &&
          gcpCore.settings.shadowMode
        ) {
          throw new Error(
            'gca-license-manager: invalid configuration: gcaLicenseManager.shadowMode is false while gcpCore.shadowMode is true (its default), so every group write would be refused; set gcpCore.shadowMode: false, or gcaLicenseManager.shadowMode: true',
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
        if (extensions.rules.length > 0) {
          logger.info(
            `custom eligibility rules: ${extensions
              .orderedRules()
              .map(r => r.id)
              .join(', ')}`,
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
        registerGcaJobs({
          runner,
          knex,
          config: settings.config,
          services,
          extensions,
          logger,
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
