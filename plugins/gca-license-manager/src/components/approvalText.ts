/** The words of the escalated requests, shared by the list, the detail and the dialogs. */
import type {
  ApprovalRequest,
  RequestStatus,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { day } from './format';

export type Durations = { code: string; label: string }[];

export const NOT_PROVIDED = 'Not provided';
export const or = (value: string | null | undefined) => value || NOT_PROVIDED;

/** The label of a duration; one no longer offered keeps its code. */
export const durationLabel = (durations: Durations, code: string) =>
  durations.find(d => d.code === code)?.label ?? `${code} (no longer offered)`;

export const DIRECTORY_OUTCOMES = {
  OK: 'Accepted by the directory check',
  FUNCTIONAL_KO: 'Refused by the eligibility rules',
  TECHNICAL_KO: 'The directory could not answer',
};
export const directoryOutcome = (r: ApprovalRequest) =>
  r.directory.outcome
    ? DIRECTORY_OUTCOMES[r.directory.outcome]
    : 'No directory check';

export const ACCOUNT_TYPES = { internal: 'Internal', external: 'External' };

export const STATUSES: Record<RequestStatus, string> = {
  DRAFT: 'Draft',
  DIRECTORY_KO: 'Refused by the directory check',
  PENDING_ADMIN: 'Waiting for a decision',
  REJECTED: 'Rejected',
  EXPIRED: 'Expired without a decision',
  QUEUED: 'In the waiting list',
  BUFFERED: 'Being processed',
  ASSIGNED: 'License given',
  FAILED: 'Failed',
  ABANDONED: 'Closed without a license',
};

/** A request an administrator can still decide on. */
export const isWaiting = (r: ApprovalRequest) =>
  r.status === 'PENDING_ADMIN' && !r.decision;

export const expiry = (r: ApprovalRequest, shadowMode: boolean) => {
  if (r.expiresAt) return day(r.expiresAt);
  return shadowMode ? 'Does not expire in shadow mode' : 'No date for now';
};
