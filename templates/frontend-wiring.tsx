// Frontend wiring of the GCA license manager. Template file: not compiled by this repository.
//
// Both systems: the pages use Backstage UI, whose style sheet the app loads once, in packages/app/src/index.tsx (apps
// created by create-app on Backstage 1.57 already do):
//
//    import '@backstage/ui/css/styles.css';
//
// 1) New frontend system (packages/app/src/App.tsx): the plugin is discovered from the package once it is a
//    dependency of packages/app, or added explicitly:
import { createApp } from '@backstage/frontend-defaults';
import gcaLicenseManagerPlugin from '@gcp-backstage/backstage-plugin-gca-license-manager';

export const app = createApp({
  features: [gcaLicenseManagerPlugin],
});
//    The plugin adds its REST client and its page at /gca-licenses (spec §4.1): My license, and the Administration
//    (?view=admin) for the holders of an administration permission. To serve the page under
//    another path, configure the page extension in app-config.yaml:
//
//    app:
//      extensions:
//        - page:gca-license-manager:
//            config:
//              path: /licenses

// 2) Legacy frontend system (packages/app/src/App.tsx): use the legacy export and its page under the route
//    /gca-licenses (spec §4.1); the legacy plugin provides the REST client to the app:
//
//    import { GcaLicenseManagerPage } from '@gcp-backstage/backstage-plugin-gca-license-manager';
//    <Route path="/gca-licenses" element={<GcaLicenseManagerPage />} />
