/**
 * Payloads of the user REST API `/api/gca-license-manager/v1/me/*` (spec §9.2, ADR 0005 for the `/v1` prefix). The
 * backend validates every body with these schemas; the frontend uses the response types.
 */
import { z } from 'zod';
import type { EndReason, RequestStatus } from '../engine/domain';
import type { Step, UserState } from '../engine/steps';

// oracle: internal/service/request.go:226-230
export const ESCALATION_REASON_MIN = 10;
export const ESCALATION_REASON_MAX = 1000;
const FIELD_MAX = 120;
const COMMENT_MAX = 2000;

const LINE_BREAKS = new RegExp('\\r\\n|\\r|\\u2028|\\u2029', 'g');
const CONTROLS = new RegExp(
  // eslint-disable-next-line no-control-regex
  '[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\uFFFD]',
  'g',
);

/**
 * Normalises a multi-line text typed by a user: line endings become `\n`, other control characters are dropped,
 * the result is trimmed (oracle: internal/service/request.go:232-247).
 */
export function cleanFreeText(raw: string): string {
  return raw.replace(LINE_BREAKS, '\n').replace(CONTROLS, '').trim();
}

const text = (max: number) =>
  z
    .string()
    .transform(cleanFreeText)
    .pipe(z.string().min(1, 'required').max(max));

/** `POST /v1/me/requests`: steps 1-4 of the wizard, then the directory check (step 5). */
export const directoryCheckBodySchema = z.object({
  trainingAck: z.boolean().default(false),
  duration: z.string().min(1),
  answers: z.record(z.string(), z.string()).default({}),
});
export type DirectoryCheckBody = z.infer<typeof directoryCheckBodySchema>;

/** `POST /v1/me/requests/:id/escalate`: justification form of the Directory KO state (spec §4.3). */
export const escalateBodySchema = z.object({
  orgUnit: text(FIELD_MAX),
  project: text(FIELD_MAX),
  reason: z
    .string()
    .transform(cleanFreeText)
    .pipe(
      z
        .string()
        .min(1, 'the reason is required')
        .min(
          ESCALATION_REASON_MIN,
          `at least ${ESCALATION_REASON_MIN} characters`,
        )
        .max(
          ESCALATION_REASON_MAX,
          `at most ${ESCALATION_REASON_MAX} characters`,
        ),
    ),
  comment: z
    .string()
    .transform(cleanFreeText)
    .pipe(z.string().max(COMMENT_MAX))
    .optional(),
});
export type EscalateBody = z.infer<typeof escalateBodySchema>;

/** `POST /v1/me/renew`: the new duration (default: the duration of the license). */
export const renewBodySchema = z.object({
  duration: z.string().min(1).optional(),
});
export type RenewBody = z.infer<typeof renewBodySchema>;

/** A configured form question (`gcaLicenseManager.policy.questions`). */
export interface FormQuestion {
  id: string;
  label: string;
  type: 'select' | 'text' | 'textarea';
  required: boolean;
  options?: string[];
  minLength?: number;
  maxLength?: number;
}

/**
 * Validates the answers against the configured questions: unknown keys are dropped, values trimmed; the first
 * failing question is named. Oracle: internal/policy/policy.go (ValidateAnswers) at 1cb8855.
 */
export function validateAnswers(
  questions: readonly FormQuestion[],
  raw: Record<string, string>,
): { answers?: Record<string, string>; error?: string } {
  const answers: Record<string, string> = {};
  for (const q of questions) {
    const value = cleanFreeText(raw[q.id] ?? '');
    if (value === '') {
      if (q.required) return { error: `${q.label}: an answer is required.` };
      continue;
    }
    if (q.type === 'select' && !(q.options ?? []).includes(value))
      return { error: `${q.label}: choose one of the proposed options.` };
    const n = Array.from(value).length;
    if (q.minLength !== undefined && n < q.minLength)
      return { error: `${q.label}: at least ${q.minLength} characters.` };
    if (q.maxLength !== undefined && n > q.maxLength)
      return { error: `${q.label}: at most ${q.maxLength} characters.` };
    answers[q.id] = value;
  }
  return { answers };
}

/**
 * The state of a renewal that was not accepted at once: refused by the checks, waiting for an administrator, then
 * decided or expired. Refused, rejected or expired, the license is as it was.
 */
export type RenewalOutcome =
  | 'REFUSED'
  | 'PENDING_ADMIN'
  | 'APPROVED'
  | 'REJECTED'
  | 'EXPIRED';

/** Response of `GET /v1/me/status` (spec §4.3): everything the *My License* page renders. Dates are ISO strings. */
export interface MeStatus {
  email: string;
  state: UserState;
  /** Shown to administrators only (gcp-core `ShadowModeBadge`). */
  shadowMode: boolean;
  isAdmin: boolean;
  /** Google counters; `null` when Google is unreachable or no current order. */
  pool: {
    assigned: number;
    total: number;
    effectiveAvailable: number;
    exhausted: boolean;
    /** The position a new request would take in the waiting list. */
    nextPosition: number;
  } | null;
  steps: Step[];
  /** The waiting or delayed request needs an administrator; no reason is given to the person. */
  held?: boolean;
  /**
   * The open request replaced a renewal whose license ended on this day before an administrator answered: it keeps a
   * place in the waiting list as of that day, and needs an administrator's agreement.
   */
  licenseEndedAt?: string;
  activeLicense?: {
    assignedAt: string;
    expiresAt: string;
    lastUsageAt: string | null;
    /** `null` for an admin reservation (never reclaimed for idleness). */
    idleRemovalAt: string | null;
    adminReserved: boolean;
    durationCode: string;
    renewable: boolean;
    renewalOpensAt: string;
    credentials: 'OK' | 'MISSING' | 'UNKNOWN';
    /** `false`: the portal provisions no access and checks none; `credentials` then says nothing. */
    credentialsManaged?: boolean;
    /** The last renewal request about this license; absent when there is nothing to say of it. */
    renewalRequest?: NonNullable<MeStatus['request']> & {
      outcome: RenewalOutcome;
      decidedAt: string | null;
      decidedBy: string | null;
      decisionReason: string | null;
    };
  };
  request?: {
    id: number;
    status: RequestStatus;
    createdAt: string;
    durationCode: string;
    answers: Record<string, string>;
    trainingAck: boolean;
    dirReasonCode: string | null;
    dirReason: string | null;
    /** The last directory check: `null` before any, `TECHNICAL_KO` when the directory could not answer. */
    dirOutcome?: 'OK' | 'FUNCTIONAL_KO' | 'TECHNICAL_KO' | null;
    /** Until when a draft validated by the directory can be submitted; `null` when it is not validated. */
    dirValidUntil?: string | null;
    /** Whether the user may escalate this request: the server's answer, not to be derived from the reason. */
    canEscalate?: boolean;
    /**
     * Why a refused request cannot be escalated: `record`, the directory says the person is absent or inactive;
     * `new-check`, the check cannot be used anymore. `null` or absent: nothing blocks it.
     */
    escalationBlocked?: 'record' | 'new-check' | null;
    escalation: {
      orgUnit: string | null;
      project: string | null;
      reason: string | null;
    } | null;
    failureReason: string | null;
  };
  buffer?: {
    stage: string;
    attempts: number;
    createdAt: string;
    position: number;
    total: number;
  };
  queue?: {
    position: number;
    total: number;
    enqueuedAt: string;
    requestedAt: string;
  };
  counts: { requests: number; rejections: number };
  rejections: Array<{
    decidedAt: string | null;
    escalationReason: string | null;
    decidedBy: string | null;
    reason: string | null;
  }>;
  previousLicenses: Array<{
    assignedAt: string;
    endedAt: string;
    durationCode: string;
    endReason: EndReason;
  }>;
  /** Why the last request ended without a license, a technical error or an expiry (shown on *New Request*). */
  lastFailure: string | null;
  form: {
    durations: Array<{ code: string; label: string; days: number }>;
    defaultDuration: string;
    questions: FormQuestion[];
    trainingRequired: boolean;
    codeLabel: string;
    renewalWindowDays: number;
  };
  /** Configured links; an empty one is hidden. */
  links: Record<string, string>;
}

/** Response of the request routes. */
export interface RequestResult {
  requestId: number;
  outcome:
    | 'DRAFT'
    | 'DIRECTORY_KO'
    | 'DIRECTORY_UNAVAILABLE'
    | 'PENDING_ADMIN'
    | 'ABANDONED'
    | 'ASSIGNED'
    | 'QUEUED'
    | 'BUFFERED'
    | 'FAILED'
    | 'RENEWED'
    | 'LEFT_QUEUE';
  message: string;
  queuePosition?: number;
  queueTotal?: number;
}
