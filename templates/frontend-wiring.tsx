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
//
//    With discovery, no code is needed. `app.packages` in app-config.yaml is `all`, or a list of package names to
//    keep (`include`) or to leave out (`exclude`):
//
//    app:
//      packages:
//        include:
//          - '@gcp-backstage/backstage-plugin-gca-license-manager'
//          # ...and every other frontend plugin your application uses: one that is not listed is not loaded.
//
//    Checked in a new application (create-app 0.9.5, Backstage 1.58), with `all`, with `include` (this package and
//    the application's other plugins) and with `exclude`: the page at /gca-licenses and its navigation entry
//    "GCA licenses", with an icon, are there when the package is kept, and both are absent when it is left out.
//    An `include` list without the application's notifications plugin served the page, but the sidebar create-app
//    generates failed to render (it uses that plugin).
//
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
