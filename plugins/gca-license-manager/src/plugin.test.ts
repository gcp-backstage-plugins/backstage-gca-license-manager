import defaultExport, {
  gcaLicenseManagerApiRef,
  gcaLicenseManagerLegacyPlugin,
  GcaLicenseManagerPage,
} from './index';
import { gcaLicenseManagerPlugin } from './plugin';

describe('gca-license-manager frontend plugin', () => {
  it('is the default export, with the plugin id gca-license-manager', () => {
    expect(defaultExport).toBe(gcaLicenseManagerPlugin);
    expect(gcaLicenseManagerPlugin.pluginId).toBe('gca-license-manager');
  });

  it('also exports a legacy plugin with the same id', () => {
    expect(gcaLicenseManagerLegacyPlugin.getId()).toBe('gca-license-manager');
  });

  it('provides the REST client and the page in both frontend systems', () => {
    expect(gcaLicenseManagerPlugin.routes.root).toBeDefined();
    expect(
      [...gcaLicenseManagerLegacyPlugin.getApis()].map(f => f.api.id),
    ).toEqual([gcaLicenseManagerApiRef.id]);
    expect(GcaLicenseManagerPage).toBeDefined();
  });
});
