import type {
  AdminCapabilities,
  AllowedCode,
  AllowedCodesPage,
  ApprovalDetail,
  ApprovalsPage,
  DelayedEntry,
  DelayedPage,
  EntryState,
  MeStatus,
  WaitingEntry,
  WaitingPage,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { GcaLicenseManagerApi } from '../api';

export const MANAGE = 'gca.admin.allowlist.manage';
export const APPROVE = 'gca.admin.approvals.manage';

export const capabilities = (
  overrides: Partial<AdminCapabilities> = {},
): AdminCapabilities => ({
  permissions: [MANAGE],
  codeLabel: 'Job code',
  shadowMode: false,
  rejectionEmail: true,
  closeEmail: true,
  durations: [
    { code: '1M', label: '1 month' },
    { code: '3M', label: '3 months' },
  ],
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

export const approval = (
  overrides: Partial<ApprovalDetail> = {},
): ApprovalDetail => ({
  id: 7,
  userEmail: 'john.doe@example.com',
  own: false,
  status: 'PENDING_ADMIN',
  source: 'portal',
  duration: '1M',
  renewal: null,
  escalatedAt: '2030-03-02T09:00:00.000Z',
  expiresAt: '2030-03-17T09:00:00.000Z',
  escalation: {
    orgUnit: 'Unit A',
    project: 'Project B',
    reason: 'I need it for a migration',
    comment: null,
  },
  answers: [{ id: 'use_case', label: 'Main use case', value: 'Data / ML' }],
  directory: {
    outcome: 'FUNCTIONAL_KO',
    reasonCode: 'CODE_MISSING',
    reason: 'No eligibility code is set on your directory profile.',
    checkedAt: '2030-03-02T08:00:00.000Z',
    answeredAt: '2030-03-02T08:00:00.000Z',
    status: 'ACTIVE',
    accountType: 'internal',
    businessUnit: 'BU 1',
    division: null,
    site: 'Site 1',
    eligibilityCode: null,
  },
  decision: null,
  previousRequests: 0,
  previousRejections: 0,
  externalSinceRequest: false,
  history: [],
  ...overrides,
});

export const approvalsPage = (
  items: ApprovalDetail[],
  overrides: Partial<ApprovalsPage> = {},
): ApprovalsPage => ({
  items,
  total: items.length,
  limit: 20,
  offset: 0,
  ...overrides,
});

export const waitingEntry = (
  overrides: Partial<WaitingEntry> = {},
): WaitingEntry => ({
  id: 3,
  requestId: 30,
  userEmail: 'john.doe@example.com',
  own: false,
  position: 1,
  servingPosition: 1,
  priorityClass: 'normal',
  source: 'portal',
  approvedBy: null,
  duration: '1M',
  waitingSince: '2030-03-02T09:00:00.000Z',
  requestedAt: '2030-03-01T09:00:00.000Z',
  waitingFor: 'seat',
  ...overrides,
});

export const waitingPage = (items: WaitingEntry[]): WaitingPage => ({
  items,
  total: items.length,
  limit: 20,
  offset: 0,
});

export const delayedEntry = (
  overrides: Partial<DelayedEntry> = {},
): DelayedEntry => ({
  id: 5,
  requestId: 50,
  userEmail: 'john.doe@example.com',
  own: false,
  state: 'PENDING',
  stage: 'LICENSE',
  attempts: 2,
  maxAttempts: 30,
  lastError: 'timed out',
  createdAt: '2030-03-02T09:00:00.000Z',
  lastAttemptAt: '2030-03-02T10:00:00.000Z',
  resolvedAt: null,
  waitingFor: 'next-retry',
  requestStatus: 'BUFFERED',
  closedBy: null,
  closeReason: null,
  ...overrides,
});

export const delayedPage = (items: DelayedEntry[]): DelayedPage => ({
  items,
  total: items.length,
  limit: 20,
  offset: 0,
});

/** An entry read by its id: still open unless said otherwise. */
export const entryState = (
  overrides: Partial<EntryState> = {},
): EntryState => ({
  id: 3,
  state: 'WAITING',
  requestStatus: 'QUEUED',
  closedBy: null,
  closeReason: null,
  ...overrides,
});

/** The seat counters, as the administrator's own status gives them. */
export const poolStatus = (pool: MeStatus['pool']) => ({ pool } as MeStatus);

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
    codesExportUrl: jest.fn(async () => 'http://backend/allowlist.csv'),
    approvalsExportUrl: jest.fn(async () => 'http://backend/approvals.csv'),
    listApprovals: jest.fn(async () => approvalsPage([approval()])),
    getApproval: jest.fn(async () => approval()),
    approveRequest: jest.fn(async () => ({
      ...approval({ status: 'ASSIGNED' }),
      outcome: 'ASSIGNED' as const,
      message: 'Approved: the license is active.',
    })),
    rejectRequest: jest.fn(async () => approval({ status: 'REJECTED' })),
    listWaiting: jest.fn(async () => waitingPage([waitingEntry()])),
    removeWaiting: jest.fn(async () => ({
      outcome: 'CLOSED' as const,
      message: 'Removed from the waiting list.',
    })),
    waitingExportUrl: jest.fn(async () => 'http://backend/queue.csv'),
    listDelayed: jest.fn(async () => delayedPage([delayedEntry()])),
    getWaiting: jest.fn(async () => entryState()),
    getDelayed: jest.fn(async () =>
      entryState({
        state: 'PENDING',
        requestStatus: 'BUFFERED',
        attempts: 2,
        lastAttemptAt: '2030-03-02T10:00:00.000Z',
      }),
    ),
    retryDelayed: jest.fn(async () => ({
      outcome: 'ASSIGNED' as const,
      message: 'The license is assigned.',
    })),
    abandonDelayed: jest.fn(async () => ({
      outcome: 'CLOSED' as const,
      message: 'The delayed request is closed.',
    })),
    delayedExportUrl: jest.fn(async () => 'http://backend/buffer.csv'),
    ...more,
  } as any;
}
