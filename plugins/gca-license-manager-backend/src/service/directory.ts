/**
 * Directory providers (spec §8.1): the gcp-core directory adapter (`directory.mode: gcp-core`, SUITE.md §4: catalog,
 * http... are gcp-core modes) and the deterministic simulator with the e-mail markers of spec §11.2. A technical
 * error (timeout, 5xx, network) is a `DirectoryUnavailableError`: the request stops and is never buffered (§4.2).
 */
import {
  DirectoryAccount,
  DirectoryField,
  EXTERNAL_FLAG_VALUES,
  INTERNAL_FLAG_VALUES,
  isAllowedAccountStatus,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { GcaDirectoryProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import {
  DirectoryAccount as GcpCoreDirectoryAccount,
  DirectoryActivity,
  isGcpCoreError,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { DirectoryProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { CATALOG_SOURCE } from './checkSource';
import { withoutAddresses } from './logText';

export class DirectoryUnavailableError extends Error {
  /** What a log may say of the failure: a key or a step, never an address, a value or a secret. */
  readonly diagnosis: string;

  constructor(message: string, diagnosis: string = message) {
    super(message);
    this.name = 'DirectoryUnavailableError';
    this.diagnosis = diagnosis;
  }
}

/**
 * The error of a provider as unavailable. gcp-core's messages name the configuration key or the failing step; the
 * text of any other error may quote an address or a credential, so a log only gets its class.
 */
function unavailable(e: unknown) {
  if (e instanceof DirectoryUnavailableError) return e;
  return new DirectoryUnavailableError(
    e instanceof Error ? e.message : String(e),
    isGcpCoreError(e)
      ? withoutAddresses(`${e.code}: ${e.message}`)
      : `${e instanceof Error ? e.name : 'error'} from the directory provider`,
  );
}

const local = (email: string) => email.split('@')[0];
const marker = (email: string, m: string) => local(email).endsWith(`.${m}`);

function simulatedCode(email: string, code: string): string | undefined {
  if (marker(email, 'nocode')) return undefined;
  if (marker(email, 'badcode')) return 'BADCODE9';
  return code;
}

/** spec §11.2: `.ko` inactive, `.nocode` no code, `.badcode` code not allowed, `.ghost` unknown, `.edslow` timeout,
 * `.ederr` HTTP 503, `.ext` external account. */
export function createSimulatedDirectory(opts: {
  eligibilityCode: string;
  status: string;
}): GcaDirectoryProvider {
  return {
    id: 'simulated',
    async lookupUser(raw, signal) {
      const email = raw.trim().toLowerCase();
      if (marker(email, 'edslow')) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 60_000);
          signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new DirectoryUnavailableError('directory timeout'));
          });
        });
      }
      if (marker(email, 'ederr'))
        throw new DirectoryUnavailableError('directory HTTP 503');
      if (marker(email, 'ghost')) return null;
      return {
        email,
        status: simulatedStatus(email, opts.status),
        isExternal: marker(email, 'ext'),
        eligibilityCode: simulatedCode(email, opts.eligibilityCode),
        businessUnit: 'Simulated unit',
        site: 'Simulated site',
      };
    },
  };
}

/**
 * Coordinator defect class 1: a directory account's activity has three states (gcp-core `DirectoryActivity`).
 * `INACTIVE` comes only from a lookup that names the account's activity; a missing one is unknown (`''`), and
 * unknown never refuses, revokes or reclaims.
 */
export const UNKNOWN_STATUS = '';
export type { DirectoryActivity };

/** `active` / `inactive` per the allowed statuses; `unknown` without a named status. */
export function directoryActivity(
  status: string | undefined,
  allowedStatuses: string[],
): DirectoryActivity {
  const s = status?.trim().toUpperCase() ?? '';
  if (s === '') return 'unknown';
  return isAllowedAccountStatus(s, allowedStatuses)
    ? 'active'
    : 'inactive';
}

/**
 * How a source names an inactive account: the status `INACTIVE`, whatever the case. gcp-core's sources give it for
 * their own `inactive`; a directory module of your own answers it. Any other status that is not allowed (`ON_LEAVE`)
 * refuses the automatic approval and is no departure.
 */
const INACTIVE_STATUS = 'INACTIVE';

/**
 * What a directory answer says that no administrator overrides (decisions approvals.inactive-account and
 * directory.confirmed-leaver): the account is absent, or the source names it inactive. gcp-core's catalog proves
 * neither. An outage gives no answer to read.
 */
export function departure(
  account: { status?: string } | null,
  source: string,
  allowedStatuses: string[],
): 'absent' | 'inactive' | undefined {
  if (source === CATALOG_SOURCE) return undefined;
  if (!account) return 'absent';
  return account.status?.trim().toUpperCase() === INACTIVE_STATUS &&
    directoryActivity(account.status, allowedStatuses) === 'inactive'
    ? 'inactive'
    : undefined;
}

function simulatedStatus(email: string, status: string): string {
  if (marker(email, 'nostatus')) return UNKNOWN_STATUS;
  return marker(email, 'ko') ? 'INACTIVE' : status;
}

/** gcp-core's three-state `activity`; anything else (a missing field) is unknown, never inactive. */
function gcpCoreStatus(
  account: Partial<Pick<GcpCoreDirectoryAccount, 'activity'>>,
) {
  if (account.activity === 'active') return 'ACTIVE';
  if (account.activity === 'inactive') return 'INACTIVE';
  return UNKNOWN_STATUS;
}

const str = (v: unknown) =>
  v === undefined || v === null || v === '' ? undefined : String(v);

/** The mapped external flag as said by the directory; `undefined` for a missing or unknown value. */
function externalFlag(value: unknown): boolean | undefined {
  const v = str(value)?.trim().toLowerCase() ?? '';
  if (EXTERNAL_FLAG_VALUES.includes(v)) return true;
  return INTERNAL_FLAG_VALUES.includes(v) ? false : undefined;
}

/** Adapts gcp-core's `DirectoryProvider` (SUITE.md §4) with the configured attribute names. */
export function fromGcpCoreDirectory(
  provider: DirectoryProvider,
  mapping: Record<DirectoryField, string>,
): GcaDirectoryProvider {
  return {
    id: `gcp-core:${provider.id}`,
    async lookupUser(raw) {
      const email = raw.trim().toLowerCase();
      let account;
      try {
        account = await provider.getAccount(email);
      } catch (e) {
        throw unavailable(e);
      }
      if (!account) return null;
      const a = account.attributes ?? {};
      const out: DirectoryAccount = {
        email,
        // Both signals: the source's `inactive` always wins, a mapped status never hides a departure.
        status:
          account.activity === 'inactive'
            ? 'INACTIVE'
            : str(a[mapping.status]) ?? gcpCoreStatus(account),
        // Absent or unknown is not said: never read as internal.
        isExternal: externalFlag(a[mapping.isExternal]),
        // For the directory rules of `policy.accounts`; never stored or logged.
        rawAttributes: a,
        eligibilityCode: str(a[mapping.eligibilityCode]),
        businessUnit: str(a[mapping.businessUnit]),
        division: str(a[mapping.division]),
        site: str(a[mapping.site]),
        country: str(a[mapping.country]),
        jobTitle: str(a[mapping.jobTitle]),
        managerName: str(a[mapping.managerName]),
        costCenter: str(a[mapping.costCenter]),
      };
      return out;
    },
  };
}

/** Lookup with the UX budget of spec §4.5 (5 s); a timeout is a technical KO. */
export async function lookupWithTimeout(
  provider: GcaDirectoryProvider,
  email: string,
  timeoutMs: number,
): Promise<DirectoryAccount | null> {
  const ctrl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(
        new DirectoryUnavailableError(
          'directory timeout',
          `no answer within ${timeoutMs} ms (directory.timeoutMs)`,
        ),
      );
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      provider.lookupUser(email, ctrl.signal),
      timeout,
    ]);
  } catch (e) {
    throw unavailable(e);
  } finally {
    clearTimeout(timer);
  }
}
