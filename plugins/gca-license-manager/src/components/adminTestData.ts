import type {
  AdminCapabilities,
  AllowedCode,
  AllowedCodesPage,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { GcaLicenseManagerApi } from '../api';

export const MANAGE = 'gca.admin.allowlist.manage';

export const capabilities = (
  overrides: Partial<AdminCapabilities> = {},
): AdminCapabilities => ({
  permissions: [MANAGE],
  codeLabel: 'Job code',
  shadowMode: false,
  ...overrides,
});

export const code = (
  name: string,
  overrides: Partial<AllowedCode> = {},
): AllowedCode => ({
  code: name,
  description: 'Engineering',
  addedBy: 'jane.doe@example.com',
  addedAt: '2030-02-10T09:00:00.000Z',
  activeLicenses: 0,
  waitingRequests: 0,
  ignored: false,
  ...overrides,
});

export const codesPage = (
  items: AllowedCode[],
  overrides: Partial<AllowedCodesPage> = {},
): AllowedCodesPage => ({
  items,
  total: items.length,
  limit: 25,
  offset: 0,
  noUsableCode: false,
  ...overrides,
});

/** An API whose user routes fail: the administration views must not call them. */
export function adminApi(
  more: Partial<GcaLicenseManagerApi> = {},
): jest.Mocked<GcaLicenseManagerApi> {
  return {
    getStatus: jest.fn(async () => {
      throw new Error('not an administration route');
    }),
    getCapabilities: jest.fn(async () => capabilities()),
    listCodes: jest.fn(async () => codesPage([code('eng1')])),
    addCodes: jest.fn(async () => ({ added: [], existing: [] })),
    removeCodes: jest.fn(async () => ({ removed: [], notFound: [] })),
    ...more,
  } as any;
}
