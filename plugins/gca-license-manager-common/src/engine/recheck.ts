/**
 * Monthly directory re-check: which licenses are due tonight, and the outcome of one check. Nothing is removed
 * automatically: administrators decide.
 *
 * Behavioural oracle (ADR 0003) at 1cb8855: internal/store/role_code_notifications.go:48-62 (due rule),
 * internal/service/recheck.go:80-126 (outcome), docs/wiki/Scheduled-Jobs.md:30-52.
 */
import { DAY_MS } from './domain';
import { EligibilityDecision } from './eligibility';

export const RECHECK_FIRST_DAYS = 20;
export const RECHECK_MIN_INTERVAL_DAYS = 20;
export const RECHECK_CATCH_UP_DAYS = 35;

export interface RecheckSchedule {
  assignedAt: Date;
  /** Last successful check (an ERROR does not count). */
  lastCheckedAt: Date | null;
}

function calendarDay(
  at: Date,
  timeZone: string,
): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

/**
 * Due tonight when the day of month of the assignment is today (in `timeZone`; licenses of the 29th-31st on the
 * last day of a shorter month), or after RECHECK_CATCH_UP_DAYS without a successful check; never in the first
 * RECHECK_FIRST_DAYS of a license nor twice within RECHECK_MIN_INTERVAL_DAYS.
 */
export function isRecheckDue(
  license: RecheckSchedule,
  now: Date,
  timeZone: string,
): boolean {
  const t = now.getTime();
  if (license.assignedAt.getTime() >= t - RECHECK_FIRST_DAYS * DAY_MS)
    return false;
  if (
    license.lastCheckedAt &&
    license.lastCheckedAt.getTime() >= t - RECHECK_MIN_INTERVAL_DAYS * DAY_MS
  )
    return false;
  const today = calendarDay(now, timeZone);
  const anniversary = calendarDay(license.assignedAt, timeZone).day;
  const lastDayOfMonth = new Date(
    Date.UTC(today.year, today.month, 0),
  ).getUTCDate();
  if (anniversary === today.day) return true;
  if (anniversary > today.day && today.day === lastDayOfMonth) return true;
  return (
    (license.lastCheckedAt ?? license.assignedAt).getTime() <
    t - RECHECK_CATCH_UP_DAYS * DAY_MS
  );
}

export type RecheckResult = 'OK' | 'CHANGED' | 'INELIGIBLE' | 'ERROR';

/** Values recorded at assignment; `null` means no baseline (the current value becomes it, no drift). */
export interface RecheckBaseline {
  site: string | null;
  businessUnit: string | null;
  eligibilityCode: string | null;
}

export interface RecheckInput {
  adminReserved: boolean;
  baseline: RecheckBaseline;
  lookup:
    | {
        found: {
          status: string;
          site?: string;
          businessUnit?: string;
          eligibilityCode?: string;
        };
      }
    | { notFound: true }
    | { error: string };
  /**
   * The eligibility decision on the current directory values (evaluateEligibility with the training considered
   * attested: it was at the request). Required when the account is found and not reserved.
   */
  eligibility?: EligibilityDecision;
}

export interface RecheckOutcome {
  result: RecheckResult;
  driftFields: Array<'site' | 'business_unit' | 'eligibility_code'>;
  ineligibleReason?: string;
  error?: string;
}

/**
 * ERROR when the directory fails (retried by the catch-up rule); an admin reservation is otherwise always OK;
 * not found is INELIGIBLE; then INELIGIBLE wins over CHANGED (drift of site, business unit, eligibility code).
 */
export function recheckOutcome(input: RecheckInput): RecheckOutcome {
  const { lookup } = input;
  if ('error' in lookup)
    return { result: 'ERROR', driftFields: [], error: lookup.error };
  if (input.adminReserved) return { result: 'OK', driftFields: [] };
  if ('notFound' in lookup) {
    return {
      result: 'INELIGIBLE',
      driftFields: [],
      ineligibleReason: 'Account not found in the enterprise directory.',
    };
  }
  const acc = lookup.found;
  const driftFields: RecheckOutcome['driftFields'] = [];
  const fields = [
    ['site', input.baseline.site, acc.site ?? ''],
    ['business_unit', input.baseline.businessUnit, acc.businessUnit ?? ''],
    [
      'eligibility_code',
      input.baseline.eligibilityCode,
      acc.eligibilityCode ?? '',
    ],
  ] as const;
  for (const [name, baseline, current] of fields) {
    if (baseline !== null && baseline !== current) driftFields.push(name);
  }
  if (!input.eligibility)
    throw new Error(
      'recheckOutcome: the eligibility decision is required for a found account',
    );
  if (!input.eligibility.eligible) {
    return {
      result: 'INELIGIBLE',
      driftFields,
      ineligibleReason: input.eligibility.adminDetail
        ? `${input.eligibility.message} (${input.eligibility.adminDetail})`
        : input.eligibility.message ?? '',
    };
  }
  return { result: driftFields.length > 0 ? 'CHANGED' : 'OK', driftFields };
}
