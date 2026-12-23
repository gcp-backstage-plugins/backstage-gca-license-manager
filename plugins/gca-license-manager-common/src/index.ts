/**
 * Isomorphic contracts, permissions and pure engines of the GCA license manager.
 *
 * @packageDocumentation
 */

/** Plugin id shared by every package of the GCA license manager. @public */
export const GCA_LICENSE_MANAGER_PLUGIN_ID = 'gca-license-manager';

/** Root key of the plugin configuration in `app-config.yaml`. @public */
export const GCA_LICENSE_MANAGER_CONFIG_ROOT = 'gcaLicenseManager';
export * from './engine';
export * from './permissions';
export * from './config/config';
export * from './api/schemas';
export * from './api/admin';
export * from './notifications/templates';
