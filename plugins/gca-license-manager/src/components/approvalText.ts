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

/** The end of the license a renewal asks to extend, while there is one to extend. */
export const renewedUntil = (r: ApprovalRequest) =>
  r.renewal?.licenseEndsAt ?? undefined;

/** A renewal whose license still runs: approving extends it, no seat is taken. */
export const extendsLicense = (r: ApprovalRequest) => !!renewedUntil(r);

const ranOut = (end: string) => Date.parse(end) <= Date.now();

/** What the page of a request says when it is a renewal. */
export function renewalNote(r: ApprovalRequest): string | undefined {
  if (r.licenseEndedAt)
    return `The license ended on ${day(
      r.licenseEndedAt,
    )} while the renewal waited: this request keeps a place in the waiting list as of that day, and is given nothing without an approval.`;
  if (!r.renewal) return undefined;
  const end = renewedUntil(r);
  if (!isWaiting(r))
    return end
      ? `This was a renewal: the license now ends on ${day(end)}.`
      : 'This was a renewal of a license that has ended.';
  if (!end)
    return 'This is a renewal, and the license it asked to extend has ended meanwhile: a new request replaces this one, and approving this one is refused.';
  if (r.renewal.renewedSince && !ranOut(end))
    return `This is a renewal, and the license was renewed since this was asked for: it runs out on ${day(
      end,
    )}, and approving is refused. Reject the request.`;
  return ranOut(end)
    ? `This is a renewal, and the license ran out on ${day(
        end,
      )}: approving is refused until that license is removed, then gives a new one.`
    : `This is a renewal: the license runs out on ${day(end)}.`;
}

export const statusText = (r: ApprovalRequest) =>
  r.status === 'ASSIGNED' && extendsLicense(r)
    ? 'License renewed'
    : STATUSES[r.status];
