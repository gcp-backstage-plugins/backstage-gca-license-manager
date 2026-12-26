/**
 * Eligibility engine: decides whether a request can be approved automatically.
 *
 * Behavioural oracle (ADR 0003, gcp-gca-lic-mgmt at 1cb8855):
 * internal/service/request.go:169-188 and internal/policy/policy.go:273-290.
 * The oracle's "role code" is the spec's eligibility code (spec §8.1).
 */
import { ExternalAccountPolicy, recogniseExternal } from './external';

/** A directory answer (spec §8.1). */
export interface DirectoryAccount {
  email: string;
  status: string;
  isExternal?: boolean;
  eligibilityCode?: string;
  businessUnit?: string;
  division?: string;
  site?: string;
  country?: string;
  jobTitle?: string;
  managerName?: string;
  costCenter?: string;
  rawAttributes?: Record<string, unknown>;
}

/** The `gcaLicenseManager.policy.accounts` and `.eligibility` settings the engine reads. */
export interface EligibilityPolicy extends ExternalAccountPolicy {
  allowedAccountStatuses: string[];
  /** Regular expression of a valid eligibility code; absent accepts any non-empty code. */
  codePattern?: string;
  /** Empty means every business unit. */
  allowedBusinessUnits: string[];
  requireTrainingAttestation: boolean;
}

/** The outcome of an eligibility check (spec §8.2). */
export interface EligibilityDecision {
  eligible: boolean;
  reasonCode?: EligibilityReasonCode | string;
  message?: string;
  /** For administrators only: which settings decided; never a directory value. */
  adminDetail?: string;
}

export const ELIGIBILITY_REASON_CODES = [
  'EXTERNAL_ACCOUNT',
  'EXTERNAL_STATUS_UNKNOWN',
  'ACCOUNT_NOT_FOUND',
  'ACCOUNT_STATUS',
  'CODE_MISSING',
  'CODE_FORMAT',
  'BUSINESS_UNIT',
  'CODE_NOT_ALLOWED',
  'TRAINING_MISSING',
] as const;
export type EligibilityReasonCode = (typeof ELIGIBILITY_REASON_CODES)[number];

export interface EligibilityInput {
  email: string;
  /** `null` when the directory does not know the account (a technical error never reaches the engine). */
  account: DirectoryAccount | null;
  /** Whether the account's code is in the allowlist managed by the administrators (database). */
  codeAllowed: boolean;
  trainingCompleted: boolean;
}

// oracle: internal/service/request.go:143
export const EXTERNAL_ACCOUNT_MESSAGE =
  'External accounts are never approved automatically. You can escalate your request to an administrator.';

export const EXTERNAL_UNKNOWN_MESSAGE =
  'Your account could not be confirmed as internal, so it cannot be approved automatically. You can escalate your request to an administrator.';

const refuse = (
  reasonCode: EligibilityReasonCode,
  message: string,
): EligibilityDecision => ({
  eligible: false,
  reasonCode,
  message,
});

/**
 * Whether the account status is one of the allowed ones, without case or surrounding spaces: a directory and a
 * configuration rarely agree on them. The one comparison of a status, everywhere.
 */
export function isAllowedAccountStatus(
  status: string,
  allowed: readonly string[],
): boolean {
  const s = status.trim().toUpperCase();
  return allowed.some(a => a.trim().toUpperCase() === s);
}

/** Masks all but the first two and last two characters (oracle: internal/service/request.go:381-386). */
export function maskEligibilityCode(code: string): string {
  const chars = Array.from(code);
  if (chars.length < 6) return code;
  return (
    chars.slice(0, 2).join('') +
    '•'.repeat(chars.length - 4) +
    chars.slice(-2).join('')
  );
}

/** The form in which a code is stored in the allowlist: trimmed, lower case, composed (NFC). */
export function normalizeEligibilityCode(code: string): string {
  return code.trim().toLowerCase().normalize('NFC');
}

/**
 * Every spelling a code is looked up under: as trimmed and lower-cased, composed and decomposed. The first keeps
 * whatever matched as stored before codes were composed.
 */
export function eligibilityCodeForms(code: string): string[] {
  const typed = code.trim().toLowerCase();
  return [...new Set([typed, typed.normalize('NFC'), typed.normalize('NFD')])];
}

/**
 * Applies the built-in rules in order: external account (`recogniseExternal`), directory presence, account status,
 * internal status not confirmed, code present, code format, business unit, allowlist, training. The first failing rule gives the reason.
 */
export function evaluateEligibility(
  policy: EligibilityPolicy,
  input: EligibilityInput,
): EligibilityDecision {
  const { account } = input;
  // oracle: internal/service/request.go:172-174
  const external = recogniseExternal(policy, input.email, account);
  if (external.status === 'external') {
    return {
      ...refuse('EXTERNAL_ACCOUNT', EXTERNAL_ACCOUNT_MESSAGE),
      adminDetail: external.matchedBy.join(', '),
    };
  }
  // oracle: internal/service/request.go:161-162
  if (account === null) {
    return refuse(
      'ACCOUNT_NOT_FOUND',
      'Your account was not found in the enterprise directory.',
    );
  }
  // oracle: internal/policy/policy.go:276-278 (compared without case here)
  if (
    !isAllowedAccountStatus(account.status, policy.allowedAccountStatuses)
  ) {
    return refuse(
      'ACCOUNT_STATUS',
      `Your directory account status is ${JSON.stringify(account.status)}.`,
    );
  }
  if (external.status === 'unknown') {
    return {
      ...refuse('EXTERNAL_STATUS_UNKNOWN', EXTERNAL_UNKNOWN_MESSAGE),
      adminDetail: external.unknownBy.join(', '),
    };
  }
  const code = account.eligibilityCode ?? '';
  // oracle: internal/policy/policy.go:279-281
  if (code.trim() === '') {
    return refuse(
      'CODE_MISSING',
      'No eligibility code is set on your directory profile.',
    );
  }
  // oracle: internal/policy/policy.go:282-284
  // operator-configured pattern
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  if (policy.codePattern && !new RegExp(policy.codePattern).test(code)) {
    return refuse(
      'CODE_FORMAT',
      'The eligibility code on your directory profile has an unexpected format.',
    );
  }
  // oracle: internal/policy/policy.go:285-287
  if (
    policy.allowedBusinessUnits.length > 0 &&
    !policy.allowedBusinessUnits.includes(account.businessUnit ?? '')
  ) {
    return refuse(
      'BUSINESS_UNIT',
      'Your business unit is not eligible for automatic approval.',
    );
  }
  // oracle: internal/service/request.go:180-185
  if (!input.codeAllowed) {
    return refuse(
      'CODE_NOT_ALLOWED',
      `Your eligibility code (${maskEligibilityCode(
        code,
      )}) is not in the list of codes authorized for automatic approval.`,
    );
  }
  // spec §5 step 2 and §8.2 (no oracle rule: the oracle has no training attestation)
  if (policy.requireTrainingAttestation && !input.trainingCompleted) {
    return refuse('TRAINING_MISSING', 'The required training is not attested.');
  }
  return { eligible: true };
}
