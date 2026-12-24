/**
 * The configured recognition of external accounts (issue #117) as the services use it: the policy read by the engine,
 * what a check stores for the administrators, and the warnings about values no setting declares.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type {
  ExternalAccountPolicy,
  ExternalRecognition,
  GcaConfig,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';

export const externalAccountPolicy = (
  config: GcaConfig,
): ExternalAccountPolicy => ({
  ...config.policy.accounts,
  externalFlagAttribute: config.directory.fieldMapping.isExternal,
});

/**
 * The fields of `dir_snapshot_json`: `isExternal` true or false only when something says so, and the settings that
 * made the account external or unknown (keys and attribute names, never a value).
 */
export function externalSnapshot(r: ExternalRecognition) {
  const by = r.status === 'unknown' ? r.unknownBy : r.matchedBy;
  let isExternal: boolean | undefined;
  if (r.status === 'external') isExternal = true;
  else if (r.saidInternal) isExternal = false;
  return { isExternal, externalBy: by.length > 0 ? by : undefined };
}

const PERIOD_MS = 24 * 60 * 60 * 1000;
const REMEMBERED_MAX = 1000;

/**
 * One warning per setting and value and day, per process. It names the setting only: the value is kept in memory to
 * tell values apart and is never written.
 */
export class ExternalValueWarnings {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly logger: Pick<LoggerService, 'warn'>,
    private readonly now: () => Date,
  ) {}

  report(r: ExternalRecognition) {
    for (const setting of r.unknownBy)
      this.once(
        `unknown\n${setting}`,
        `external accounts: ${setting} got a value it does not declare: not approved automatically`,
      );
    for (const { setting, value } of r.unrecognised)
      this.once(
        `${setting}\n${value}`,
        `external accounts: ${setting} got a missing or undeclared value: the account is read as internal`,
      );
  }

  private once(key: string, message: string) {
    const at = this.now().getTime();
    const before = this.last.get(key);
    if (before !== undefined && at - before < PERIOD_MS) return;
    if (this.last.size >= REMEMBERED_MAX) this.last.clear();
    this.last.set(key, at);
    this.logger.warn(message);
  }
}
