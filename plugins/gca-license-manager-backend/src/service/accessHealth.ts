/**
 * State of the target credentials of a license holder, shown by *My License* (issue #18): what the credentials
 * provider answers now, never the date of an old grant. `UNKNOWN` when it cannot answer: no false OK, no alarm on an
 * outage. The whole member list is read once and kept, so the page does not call Google at each display.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { MeStatus } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { GcaCredentialsProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';

/** `UNMANAGED`: the portal provisions no access, so nothing is checked. */
export type AccessState =
  | NonNullable<MeStatus['activeLicense']>['credentials']
  | 'UNMANAGED';
/** `since`: when the license was assigned; an answer older than it says nothing about this holder. */
export type AccessHealth = (email: string, since: Date) => Promise<AccessState>;

/** A provider that can tell who holds the whole access (every target group), not just part of it. */
export interface EntitlementLister {
  listEntitled(): Promise<string[]>;
}

export const ACCESS_TTL_MS = 5 * 60 * 1000;
/** A failed check is remembered too, for less long. */
export const ACCESS_FAILURE_TTL_MS = 60 * 1000;
const ACCESS_TIMEOUT_MS = 5000;

export function createAccessHealth(opts: {
  credentials: GcaCredentialsProvider & Partial<EntitlementLister>;
  shadowMode: boolean;
  logger: LoggerService;
  now?: () => Date;
  timeoutMs?: number;
}): AccessHealth {
  const { credentials, logger } = opts;
  const now = opts.now ?? (() => new Date());
  /** `failed` belongs to its own read: a late failure says nothing about a newer one. */
  type Read = {
    at: number;
    failed: boolean;
    members?: Promise<Set<string> | null>;
  };
  let last: Read | undefined;

  async function read(entry: Read): Promise<Set<string> | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const list = credentials.listEntitled
        ? credentials.listEntitled()
        : credentials
            .listPrincipals()
            .then(all => all.map(principal => principal.email));
      const emails = await Promise.race([
        list,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('timed out')),
            opts.timeoutMs ?? ACCESS_TIMEOUT_MS,
          );
        }),
      ]);
      return new Set(emails.map(e => e.toLowerCase()));
    } catch (e) {
      entry.failed = true;
      logger.warn(
        `access group membership not checked: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return async (email, since) => {
    if (credentials.id === 'none') return 'UNMANAGED';
    // Shadow mode: another tool owns the groups, the plugin does not ask.
    if (opts.shadowMode) return 'UNKNOWN';
    const at = now().getTime();
    const fresh =
      last &&
      (last.failed
        ? at - last.at < ACCESS_FAILURE_TTL_MS
        : at - last.at < ACCESS_TTL_MS && last.at >= since.getTime());
    if (!fresh) {
      last = { at, failed: false };
      last.members = read(last);
    }
    const members = await last!.members;
    if (!members) return 'UNKNOWN';
    return members.has(email.toLowerCase()) ? 'OK' : 'MISSING';
  };
}
