/**
 * Job `directory-recheck` (spec §7.4, issue #23): every night, the active licenses due that night (monthly
 * anniversary of the assignment, catch-up after 35 days without a successful check; engine `isRecheckDue`) are
 * looked up in the directory, at most `maxPerRun`, with at most `concurrency` lookups at once. The result is stored
 * on the license: OK, CHANGED (drift of site, business unit or eligibility code against the values recorded at
 * assignment), INELIGIBLE, or ERROR (retried by the catch-up rule). Nothing is removed: administrators decide.
 *
 * Coordinator defect class 1: an account without a named activity is an ERROR, never INELIGIBLE.
 *
 * Behavioural oracle (ADR 0003): internal/service/recheck.go:39-126 and internal/store/role_code_notifications.go:48-99
 * at 1cb8855. The due rule runs in UTC (the oracle's `TIME_ZONE` setting has no key in this plugin's configuration).
 */
import {
  DAY_MS,
  DirectoryAccount,
  EligibilityDecision,
  isRecheckDue,
  RECHECK_FIRST_DAYS,
  RECHECK_MIN_INTERVAL_DAYS,
  recheckOutcome,
  RecheckOutcome,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { GcaDirectoryProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { Knex } from 'knex';
import {
  directoryActivity,
  DirectoryUnavailableError,
  lookupWithTimeout,
} from '../service/directory';
import type { JobFn } from './runner';

export const RECHECK_TIME_ZONE = 'UTC';

export interface DirectoryRecheckOptions {
  knex: Knex;
  directory: GcaDirectoryProvider;
  /** The eligibility decision on the current directory values (built-in and adopter rules). */
  decide: (
    email: string,
    account: DirectoryAccount | null,
  ) => Promise<EligibilityDecision>;
  /** `policy.directoryRecheck`. */
  settings: { enabled: boolean; maxPerRun: number; concurrency: number };
  /** `policy.eligibility.allowedAccountStatuses`. */
  allowedStatuses: string[];
  /** `directory.timeoutMs`; a background lookup gets twice the UX budget (oracle: recheck.go:83). */
  timeoutMs: number;
  now?: () => Date;
}

interface DueRow {
  id: string | number;
  user_email: string;
  assigned_at: Date;
  dir_checked_at: Date | null;
  admin_reserved: boolean;
  site: string | null;
  business_unit: string | null;
  eligibility_code: string | null;
}

/**
 * Runs `fn` on every item with at most `limit` calls at once. The first failure stops the run (oracle: recheck.go:55-57,
 * errgroup): no new item starts, and the calls in flight end before it is thrown, so nothing is written once the
 * caller, and its job lock, are gone (review LOT-002 finding 7).
 */
async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker),
  );
  if (failure) throw failure.error;
}

export function createDirectoryRecheckJob(
  opts: DirectoryRecheckOptions,
): JobFn {
  const now = opts.now ?? (() => new Date());
  const { knex } = opts;

  async function check(
    a: DueRow,
    failures: Set<string>,
  ): Promise<{ outcome: RecheckOutcome; account: DirectoryAccount | null }> {
    let account: DirectoryAccount | null;
    try {
      account = await lookupWithTimeout(
        opts.directory,
        a.user_email,
        2 * opts.timeoutMs,
      );
      if (
        account &&
        directoryActivity(account.status, opts.allowedStatuses) === 'unknown'
      )
        throw new DirectoryUnavailableError('account status unknown');
    } catch (e) {
      if (!(e instanceof DirectoryUnavailableError)) throw e;
      failures.add(e.diagnosis);
      return {
        outcome: recheckOutcome({
          adminReserved: a.admin_reserved,
          baseline: { site: null, businessUnit: null, eligibilityCode: null },
          lookup: { error: e.message },
        }),
        account: null,
      };
    }
    const baseline = {
      site: a.site,
      businessUnit: a.business_unit,
      eligibilityCode: a.eligibility_code,
    };
    if (!account)
      return {
        outcome: recheckOutcome({
          adminReserved: a.admin_reserved,
          baseline,
          lookup: { notFound: true },
        }),
        account: null,
      };
    const outcome = recheckOutcome({
      adminReserved: a.admin_reserved,
      baseline,
      lookup: { found: { ...account, status: account.status ?? '' } },
      eligibility: a.admin_reserved
        ? undefined
        : await opts.decide(a.user_email, account),
    });
    return { outcome, account };
  }

  async function record(
    a: DueRow,
    outcome: RecheckOutcome,
    account: DirectoryAccount | null,
  ) {
    const at = now();
    if (outcome.result === 'ERROR') {
      await knex('license_assignments')
        .where({ id: a.id })
        .update({
          dir_check_result: 'ERROR',
          dir_check_error: (outcome.error ?? '').slice(0, 500),
        });
      return;
    }
    const current = {
      status: account?.status ?? '',
      site: account?.site ?? '',
      businessUnit: account?.businessUnit ?? '',
      eligibilityCode: account?.eligibilityCode ?? '',
    };
    await knex('license_assignments')
      .where({ id: a.id })
      .update({
        dir_checked_at: at,
        dir_check_result: outcome.result,
        dir_check_error: null,
        dir_current_json: account ? JSON.stringify(current) : null,
        drift_fields: outcome.driftFields,
        drift_detected_at:
          outcome.driftFields.length === 0
            ? null
            : knex.raw('coalesce(drift_detected_at, ?)', [at]),
        // Kept through a later failed lookup: never empty for a refusal, whatever an adopter's rule says.
        ineligible_reason:
          outcome.result === 'INELIGIBLE'
            ? outcome.ineligibleReason || 'Not eligible.'
            : null,
        // A license without a baseline (assigned without directory data) adopts the current values.
        site: knex.raw('coalesce(site, ?)', [current.site || null]),
        business_unit: knex.raw('coalesce(business_unit, ?)', [
          current.businessUnit || null,
        ]),
        eligibility_code: knex.raw('coalesce(eligibility_code, ?)', [
          current.eligibilityCode || null,
        ]),
      });
  }

  return async ctx => {
    if (!opts.settings.enabled) return { skipped: 'disabled by policy' };
    const at = now();
    // The SQL keeps the candidates of the engine's first two rules; the engine decides the anniversary.
    const candidates: DueRow[] = await knex('license_assignments')
      .whereNull('ended_at')
      .where(
        'assigned_at',
        '<',
        new Date(at.getTime() - RECHECK_FIRST_DAYS * DAY_MS),
      )
      .where(q =>
        q
          .whereNull('dir_checked_at')
          .orWhere(
            'dir_checked_at',
            '<',
            new Date(at.getTime() - RECHECK_MIN_INTERVAL_DAYS * DAY_MS),
          ),
      )
      .orderByRaw('coalesce(dir_checked_at, assigned_at), id')
      .select(
        'id',
        'user_email',
        'assigned_at',
        'dir_checked_at',
        'admin_reserved',
        'site',
        'business_unit',
        'eligibility_code',
      );
    const due = candidates
      .filter(a =>
        isRecheckDue(
          {
            assignedAt: new Date(a.assigned_at),
            lastCheckedAt: a.dir_checked_at ? new Date(a.dir_checked_at) : null,
          },
          at,
          RECHECK_TIME_ZONE,
        ),
      )
      .slice(0, opts.settings.maxPerRun);
    const counts = { ok: 0, changed: 0, ineligible: 0, errors: 0 };
    const failures = new Set<string>();
    await eachLimited(due, opts.settings.concurrency, async a => {
      const { outcome, account } = await check(a, failures);
      // The current values are stored for the inventory, reserved or not.
      await record(a, outcome, account);
      if (outcome.result === 'OK') counts.ok++;
      else if (outcome.result === 'CHANGED') counts.changed++;
      else if (outcome.result === 'INELIGIBLE') counts.ineligible++;
      else counts.errors++;
    });
    // Each cause once, not once per license.
    for (const cause of failures)
      ctx.logger?.warn(
        `directory re-check: ${counts.errors} lookup(s) failed: ${cause}`,
      );
    return { checked: due.length, ...counts };
  };
}
