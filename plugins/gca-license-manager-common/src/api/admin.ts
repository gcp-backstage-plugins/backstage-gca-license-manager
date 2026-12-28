/** Payloads of the administration REST API `/api/gca-license-manager/v1/admin/*` (spec §9.2). */
import { z } from 'zod';
import type { RequestStatus } from '../engine/domain';
import { cleanFreeText, ESCALATION_REASON_MAX } from './schemas';

/** Most codes one call adds. */
export const CODES_PER_CALL = 200;
/** Longest eligibility code accepted in the allowlist. */
export const CODE_MAX_LENGTH = 128;
export const CODE_DESCRIPTION_MAX = 200;

const count = (max: number) =>
  z
    .string()
    .regex(/^\d{1,9}$/, 'not a whole number')
    .transform(Number)
    .pipe(z.number().max(max));

/** `limit` (50 by default) and `offset` of every administration list; anything else is refused. */
export const pageQueryShape = (maxLimit: number) => ({
  limit: count(maxLimit).pipe(z.number().min(1)).default(50),
  offset: count(999_999_999).default(0),
});

/** `GET /v1/admin/allowlist`. */
export const allowlistQuerySchema = z.strictObject(pageQueryShape(1000));

/** Separator of a CSV export (spec §9.2). */
export const CSV_DELIMITERS = [';', ','] as const;
const delimiter = z.enum(CSV_DELIMITERS).default(',');

/** `GET /v1/admin/allowlist.csv`: every code, so no paging. */
export const allowlistExportSchema = z.strictObject({ delimiter });
export type AllowlistExportQuery = z.infer<typeof allowlistExportSchema>;

/**
 * `POST /v1/admin/allowlist`: one or several codes separated by commas, semicolons or white space
 * (oracle: internal/service/admin.go:694-699), with one description.
 */
export const addCodesBodySchema = z.object({
  codes: z.string(),
  description: z
    .string()
    .transform(cleanFreeText)
    .pipe(z.string().max(CODE_DESCRIPTION_MAX))
    .default(''),
});
export type AddCodesBody = z.infer<typeof addCodesBodySchema>;

/** What became of each code of a call, in the stored (lower-case) form. */
export interface AddCodesResult {
  added: string[];
  /** Already in the list: left as they were. */
  existing: string[];
}

export interface AllowedCode {
  code: string;
  description: string;
  addedBy: string;
  addedAt: string;
  /** Active licenses whose holder's code this is. */
  activeLicenses: number;
  /** Waiting and delayed requests checked with this code. */
  waitingRequests: number;
  /** Seeded by the simulator and not counted by this setup: add it again to make it count. */
  ignored: boolean;
}

/** `GET /v1/admin/allowlist?limit&offset`. */
export interface AllowedCodesPage {
  items: AllowedCode[];
  total: number;
  limit: number;
  offset: number;
  /** The plugin is live and no code of the list counts: nobody is approved automatically. */
  noUsableCode: boolean;
}

/** `POST /v1/admin/allowlist/remove`: the codes to remove, compared without case. */
export const removeCodesBodySchema = z.object({
  codes: z.array(z.string()).min(1).max(CODES_PER_CALL),
});
export type RemoveCodesBody = z.infer<typeof removeCodesBodySchema>;

export interface RemovedCode {
  code: string;
  /** Active licenses whose holder's code this is. */
  activeLicenses: number;
  /** Waiting and delayed requests checked with this code. */
  waitingRequests: number;
}

/**
 * What became of each code of a removal. Removing a code revokes nothing: the directory re-check flags the holders,
 * and a waiting or delayed request is served as checked, unless no real directory had answered its check.
 */
export interface RemoveCodesResult {
  removed: RemovedCode[];
  notFound: string[];
}

/**
 * `GET /v1/admin/capabilities`: what the signed-in user may administer, so that the interface offers only that. It
 * grants nothing: every route checks its own permission.
 */
export interface AdminCapabilities {
  /** Names of the administration permissions the user holds; empty for everybody else. */
  permissions: string[];
  /** What the policy calls the eligibility code (`policy.eligibility.codeLabel`). */
  codeLabel: string;
  /** Told to administrators only, as on `GET /v1/me/status`: `false` for the others. */
  shadowMode: boolean;
  /** `notifications.events.requestRejected`: whether a rejection is told by e-mail too. `false` for the others. */
  rejectionEmail: boolean;
  /** Whether a removal or an abandon is e-mailed (`requestCancelled`); never in shadow mode. */
  closeEmail: boolean;
  /** `policy.durations`, in their order: what an approval may give. Empty for the others. */
  durations: { code: string; label: string }[];
}

/** Largest page of waiting requests. */
export const APPROVALS_PAGE_MAX = 200;

const facet = z
  .string()
  .min(1)
  .max(254)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001F\u007F]*$/, 'holds a control character');

const approvalsFilters = {
  sort: z.enum(['escalatedAt', 'email', 'duration']).default('escalatedAt'),
  order: z.enum(['asc', 'desc']).default('asc'),
  /** Part of the requester's e-mail. */
  search: facet.optional(),
  source: z.enum(['portal', 'imported']).optional(),
  directoryOutcome: z
    .enum(['OK', 'FUNCTIONAL_KO', 'TECHNICAL_KO', 'NONE'])
    .optional(),
  accountType: z.enum(['internal', 'external']).optional(),
  businessUnit: facet.optional(),
  division: facet.optional(),
  site: facet.optional(),
  /** Requested duration code. */
  duration: facet.optional(),
  /** Escalation date range, both days included (UTC). */
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
};

/**
 * `GET /v1/admin/approvals`: paging, sort and filters of spec §5.1. An unknown parameter is refused.
 */
export const approvalsQuerySchema = z.strictObject({
  ...pageQueryShape(APPROVALS_PAGE_MAX),
  ...approvalsFilters,
});
export type ApprovalsQuery = z.infer<typeof approvalsQuerySchema>;

/**
 * Body of `POST /v1/admin/approvals/search`: the list of `GET /v1/admin/approvals` with the search in the body, so
 * that no address is in a URL, a server log or the browser history.
 */
export const approvalsSearchSchema = z.strictObject({
  ...approvalsFilters,
  search: facet,
  limit: z.number().int().min(1).max(APPROVALS_PAGE_MAX).default(50),
  offset: z.number().int().min(0).max(999_999_999).default(0),
});
export type ApprovalsSearchBody = z.input<typeof approvalsSearchSchema>;

/** `GET /v1/admin/approvals.csv`: the filters and the order of the list, every matching row. */
export const approvalsExportSchema = z.strictObject({
  ...approvalsFilters,
  delimiter,
});
export type ApprovalsExportQuery = z.infer<typeof approvalsExportSchema>;

export interface ApprovalDecision {
  decision: 'APPROVED' | 'REJECTED';
  at: string;
  by: string;
  reason: string | null;
}

/** An escalated request as an administrator decides on it. `null` reads as *Not provided*. */
export interface ApprovalRequest {
  id: number;
  userEmail: string;
  /** The caller's own request. */
  own: boolean;
  status: RequestStatus;
  /** `imported`: brought by an importer, without the form or a directory check of this plugin. */
  source: 'portal' | 'imported';
  duration: string;
  /** It replaced a renewal whose license ended before a decision: the day its place in the waiting list dates from. */
  licenseEndedAt?: string;
  /**
   * The request asks to extend a license: approving it extends that one. `licenseEndsAt`: until when it runs;
   * `null`: it ended, and an approval assigns a new license. `null` as a whole: not a renewal.
   */
  renewal: {
    licenseEndsAt: string | null;
    /** The license was renewed since this renewal was asked for: approving it is refused. Absent otherwise. */
    renewedSince?: boolean;
  } | null;
  escalatedAt: string | null;
  /** From when the waiting request expires; `null`: none can be given, or it is not waiting. */
  expiresAt: string | null;
  escalation: {
    orgUnit: string | null;
    project: string | null;
    reason: string | null;
    comment: string | null;
  };
  /** The configured questions, then the other answers stored. */
  answers: { id: string; label: string; value: string | null }[];
  /** What the directory said at the check: nothing is looked up when the request is read. */
  directory: {
    outcome: 'OK' | 'FUNCTIONAL_KO' | 'TECHNICAL_KO' | null;
    reasonCode: string | null;
    reason: string | null;
    checkedAt: string | null;
    /** When the account values below were answered; older than `checkedAt` after an outage. */
    answeredAt: string | null;
    status: string | null;
    accountType: 'internal' | 'external' | null;
    businessUnit: string | null;
    division: string | null;
    site: string | null;
    eligibilityCode: string | null;
  };
  decision: ApprovalDecision | null;
  /** Earlier requests of this user, and how many were rejected. */
  previousRequests: number;
  previousRejections: number;
}

/** `GET /v1/admin/approvals/:id`: with the latest earlier requests of the user. */
export interface ApprovalDetail extends ApprovalRequest {
  /**
   * The account is external now and was not when the request was made: approving it takes `acknowledgeExternal`.
   * `null`: the request is not waiting, or the directory cannot say at the moment.
   */
  externalSinceRequest: boolean | null;
  history: {
    id: number;
    status: RequestStatus;
    createdAt: string;
    duration: string;
    decision: ApprovalDecision | null;
    failureReason: string | null;
  }[];
}

/** `GET /v1/admin/approvals`. */
export interface ApprovalsPage {
  items: ApprovalRequest[];
  total: number;
  limit: number;
  offset: number;
}

/** `POST /v1/admin/approvals/:id/approve`: without a duration, the one requested. */
export const approveBodySchema = z.strictObject({
  duration: z.string().min(1).max(64).optional(),
  /** Required for an account that became external since its request (`externalSinceRequest`). */
  acknowledgeExternal: z.boolean().optional(),
});
export type ApproveBody = z.infer<typeof approveBodySchema>;

/**
 * The answer to an approval: the request, and where its license stands. `PROCESSING`: the decision is recorded and the
 * license follows at the next `buffer-retry` run.
 */
export interface ApprovalResult extends ApprovalDetail {
  outcome: 'ASSIGNED' | 'QUEUED' | 'BUFFERED' | 'FAILED' | 'PROCESSING';
  message: string;
  queuePosition?: number;
  /** Google refused the access of the license manager: the request is kept until that is repaired. */
  refusedByGoogle?: boolean;
}

/** `POST /v1/admin/approvals/:id/reject`: the requester reads the reason (spec §5.1). */
export const rejectBodySchema = z.object({
  reason: z
    .string()
    .transform(cleanFreeText)
    .pipe(
      z
        .string()
        .min(1, 'the reason is required')
        .max(
          ESCALATION_REASON_MAX,
          `at most ${ESCALATION_REASON_MAX} characters`,
        ),
    ),
});
export type RejectBody = z.infer<typeof rejectBodySchema>;

/** Largest page of the waiting list and of the delayed requests. */
export const ENTRIES_PAGE_MAX = 200;

/** Why a waiting request has not been served. */
export const WAITING_FOR = [
  'seat',
  'account-gone',
  'check-failed',
  'not-in-catalog',
  'no-code',
  'google-refused',
  'shadow-mode',
] as const;
export type WaitingFor = (typeof WAITING_FOR)[number];

export const PRIORITY_CLASSES = [
  'normal',
  'delayed',
  'rollover',
  'admin-reservation',
] as const;
export type PriorityClass = (typeof PRIORITY_CLASSES)[number];

export const ENTRY_SOURCES = [
  'portal',
  'imported',
  'admin',
  'subscription-change',
] as const;
export type EntrySource = (typeof ENTRY_SOURCES)[number];

const queueFilters = {
  waitingFor: z.enum(WAITING_FOR).optional(),
  priorityClass: z.enum(PRIORITY_CLASSES).optional(),
  source: z.enum(ENTRY_SOURCES).optional(),
};

/** `GET /v1/admin/queue`: no search by e-mail, which would put an address in a URL. */
export const queueQuerySchema = z.strictObject({
  ...pageQueryShape(ENTRIES_PAGE_MAX),
  ...queueFilters,
});
export type QueueQuery = z.infer<typeof queueQuerySchema>;

/** `GET /v1/admin/queue.csv`: every matching row, so no paging. */
export const queueExportSchema = z.strictObject({
  ...queueFilters,
  delimiter,
});
export type QueueExportQuery = z.infer<typeof queueExportSchema>;

/** A request waiting for a seat, as `GET /v1/admin/queue` gives it. */
export interface WaitingEntry {
  /** Id of the entry, which the removal takes. */
  id: number;
  requestId: number;
  userEmail: string;
  /** The caller's own request. */
  own: boolean;
  /** The place in the list, as its user reads it. */
  position: number;
  /**
   * The place among those that can be served now; `null` when this one is passed over (its check does not succeed) or
   * nothing is served (shadow mode).
   */
  servingPosition: number | null;
  priorityClass: PriorityClass;
  source: EntrySource;
  /** The administrator who approved it, when it was escalated or reserved. */
  approvedBy: string | null;
  duration: string;
  waitingSince: string;
  requestedAt: string;
  waitingFor: WaitingFor;
}

export interface WaitingPage {
  items: WaitingEntry[];
  total: number;
  limit: number;
  offset: number;
}

/** The body of a removal or an abandon: the requester reads the reason. */
export const closeBodySchema = rejectBodySchema;
export type CloseBody = z.infer<typeof closeBodySchema>;

/**
 * What became of a removal or an abandon. `CLOSED`: the request is closed. `LICENSED`: Google had already given the
 * license, which is now recorded instead. `UNRECORDED`: Google has given it and it could not be recorded yet: the
 * request is kept.
 */
/** One entry of the waiting list or of the delayed requests, read by its id. @public */
export interface EntryState {
  id: number;
  /** The status of the entry: `WAITING` or `PENDING` while it can be acted on. */
  state: string;
  requestStatus: RequestStatus;
  /** The administrator who removed or abandoned it, with their reason. */
  closedBy: string | null;
  closeReason: string | null;
  /** Of a delayed request only. */
  attempts?: number;
  lastAttemptAt?: string | null;
}

export interface CloseResult {
  outcome: 'CLOSED' | 'LICENSED' | 'UNRECORDED';
  message: string;
}

export const BUFFER_STAGES = ['CREDENTIALS', 'LICENSE'] as const;

const bufferFilters = {
  state: z.enum(['PENDING', 'ABANDONED']).optional(),
  stage: z.enum(BUFFER_STAGES).optional(),
};

/** `GET /v1/admin/buffer`. */
export const bufferQuerySchema = z.strictObject({
  ...pageQueryShape(ENTRIES_PAGE_MAX),
  ...bufferFilters,
});
export type BufferQuery = z.infer<typeof bufferQuerySchema>;

/** `GET /v1/admin/buffer.csv`: every matching row. */
export const bufferExportSchema = z.strictObject({
  ...bufferFilters,
  delimiter,
});
export type BufferExportQuery = z.infer<typeof bufferExportSchema>;

/** What a delayed request waits for: the next run of `buffer-retry`, unless something stops it. */
export type DelayedFor =
  | 'account-gone'
  | 'next-retry'
  | 'google-refused'
  | 'not-in-catalog'
  | 'no-code'
  | 'shadow-mode';

/** A delayed request, or one that was abandoned, as `GET /v1/admin/buffer` gives it. */
export interface DelayedEntry {
  /** Id of the entry, which the actions take. */
  id: number;
  requestId: number;
  userEmail: string;
  own: boolean;
  state: 'PENDING' | 'ABANDONED';
  /** The step that did not get through. */
  stage: string;
  attempts: number;
  /** The request fails at this many attempts (`policy.bufferMaxAttempts`). */
  maxAttempts: number;
  lastError: string | null;
  createdAt: string;
  lastAttemptAt: string | null;
  /** When an abandoned entry was closed. */
  resolvedAt: string | null;
  /** `null` once abandoned. */
  waitingFor: DelayedFor | null;
  /** What the request is now. */
  requestStatus: RequestStatus;
  closedBy: string | null;
  closeReason: string | null;
}

export interface DelayedPage {
  items: DelayedEntry[];
  total: number;
  limit: number;
  offset: number;
}

/**
 * What a retry gave. `REFUSED`: the check now refuses the request, which is closed. `KEPT`: it could not be checked,
 * nothing was tried.
 */
export interface RetryResult {
  outcome: 'ASSIGNED' | 'QUEUED' | 'BUFFERED' | 'FAILED' | 'REFUSED' | 'KEPT';
  message: string;
  refusedByGoogle?: boolean;
}
