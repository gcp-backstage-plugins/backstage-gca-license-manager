import {
  createApiFactory as createLegacyApiFactory,
  createPlugin,
  createRoutableExtension,
  createRouteRef as createLegacyRouteRef,
  discoveryApiRef as legacyDiscoveryApiRef,
  fetchApiRef as legacyFetchApiRef,
} from '@backstage/core-plugin-api';
import {
  ApiBlueprint,
  createApiFactory,
  createFrontendPlugin,
  createRouteRef,
  discoveryApiRef,
  fetchApiRef,
  PageBlueprint,
} from '@backstage/frontend-plugin-api';
import { GCA_LICENSE_MANAGER_PLUGIN_ID } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { createElement } from 'react';
import { GcaLicenseManagerClient, gcaLicenseManagerApiRef } from './api';

/** Default path of the plugin page (spec §4.1); adopters change it with the page extension's `path` config. */
export const GCA_LICENSE_MANAGER_PATH = '/gca-licenses';

const rootRouteRef = createRouteRef();

/** A licence card, drawn here so that the navigation entry costs no icon library. */
const icon = createElement(
  'svg',
  {
    viewBox: '0 0 24 24',
    width: '1em',
    height: '1em',
    fill: 'currentColor',
    'aria-hidden': true,
  },
  createElement('path', {
    d: 'M3 4h18a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm1 2v12h16V6H4Zm2 2h5v5H6V8Zm7 1h5v2h-5V9Zm0 4h5v2h-5v-2Zm-7 2h5v1H6v-1Z',
  }),
);

const gcaLicenseManagerApi = ApiBlueprint.make({
  params: defineParams =>
    defineParams(
      createApiFactory({
        api: gcaLicenseManagerApiRef,
        deps: { discoveryApi: discoveryApiRef, fetchApi: fetchApiRef },
        factory: deps => new GcaLicenseManagerClient(deps),
      }),
    ),
});

const gcaLicensePage = PageBlueprint.make({
  params: {
    path: GCA_LICENSE_MANAGER_PATH,
    routeRef: rootRouteRef,
    title: 'GCA licenses',
    loader: () =>
      import('./components/GcaLicensePlugin').then(m =>
        createElement(m.GcaLicensePlugin),
      ),
  },
});

/**
 * Frontend plugin of the GCA license manager (new frontend system).
 *
 * @public
 */
export const gcaLicenseManagerPlugin = createFrontendPlugin({
  pluginId: GCA_LICENSE_MANAGER_PLUGIN_ID,
  title: 'GCA licenses',
  icon,
  info: { packageJson: () => import('../package.json') },
  routes: { root: rootRouteRef },
  extensions: [gcaLicenseManagerApi, gcaLicensePage],
});

const legacyRootRouteRef = createLegacyRouteRef({
  id: GCA_LICENSE_MANAGER_PLUGIN_ID,
});

/**
 * Legacy frontend system export of the same plugin (SUITE.md §3), for apps not yet on the new frontend system.
 *
 * @public
 */
export const gcaLicenseManagerLegacyPlugin = createPlugin({
  id: GCA_LICENSE_MANAGER_PLUGIN_ID,
  apis: [
    createLegacyApiFactory({
      api: gcaLicenseManagerApiRef,
      deps: {
        discoveryApi: legacyDiscoveryApiRef,
        fetchApi: legacyFetchApiRef,
      },
      factory: deps => new GcaLicenseManagerClient(deps),
    }),
  ],
  routes: { root: legacyRootRouteRef },
});

/**
 * The page of the plugin (*My license*, and the administration for those who may) for the legacy frontend system:
 * mount it at `/gca-licenses` in the app's routes.
 *
 * @public
 */
export const GcaLicenseManagerPage = gcaLicenseManagerLegacyPlugin.provide(
  createRoutableExtension({
    name: 'GcaLicenseManagerPage',
    component: () =>
      import('./components/GcaLicensePlugin').then(m => m.GcaLicensePlugin),
    mountPoint: legacyRootRouteRef,
  }),
);
