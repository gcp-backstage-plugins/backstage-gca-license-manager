/**
 * Local guard around gcp-core `shadowWrite()` (coordinator defect class 7, until the gcp-core pin that fixes it):
 * when the external write succeeded and only its audit row failed, the write is reported as executed (and the audit
 * failure logged), never as a failed write. A failed write is never retried on that error: Google already applied it.
 */
import {
  AuditLog,
  createDatabaseAuditLog,
  shadowWrite,
  ShadowWriteOptions,
  ShadowWriteResult,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { Knex } from 'knex';
import { errorText, withoutAddresses } from './logText';

/** gcp-core logs the target of a write, which may be a user: the audit row keeps it, the log does not. */
function masked(logger: LoggerService): LoggerService {
  const meta = (m?: Parameters<LoggerService['info']>[1]) => {
    const target = (m as { target?: unknown } | undefined)?.target;
    return typeof target === 'string'
      ? { ...(m as object), target: withoutAddresses(target) }
      : m;
  };
  return {
    error: (message, m) => logger.error(message, meta(m)),
    warn: (message, m) => logger.warn(message, meta(m)),
    info: (message, m) => logger.info(message, meta(m)),
    debug: (message, m) => logger.debug(message, meta(m)),
    child: m => masked(logger.child(m)),
  };
}

export async function guardedShadowWrite<T>(
  options: ShadowWriteOptions<T>,
): Promise<ShadowWriteResult<T>> {
  let done: { result: T } | undefined;
  try {
    return await shadowWrite({
      ...options,
      logger: masked(options.logger),
      write: async () => {
        const result = await options.write();
        done = { result };
        return result;
      },
    });
  } catch (e) {
    if (!done) throw e;
    options.logger.error(
      `${options.action} on ${withoutAddresses(
        options.target,
      )} succeeded but its audit row was not written: ${errorText(e)}`,
    );
    return { executed: true, result: done.result };
  }
}

/** `added_by` of the eligibility codes seeded with the simulated directory. */
export const SIMULATOR_ACTOR = 'system:simulator';

/** The plugin's audit table (SUITE.md §5, ADR 0005). */
export const AUDIT_TABLE = 'gca_audit_log';

/**
 * The audit log bound to a transaction (coordinator defect class 2): the audit row commits or rolls back with the
 * state change it records, never after it.
 */
/** The audit entry of a CSV export, written before the file is given. */
export function auditExport(
  knex: Knex,
  actor: string,
  action: string,
  target: string,
  details: Record<string, unknown>,
) {
  return createDatabaseAuditLog({ knex, table: AUDIT_TABLE }).append({
    actor,
    action,
    target,
    dryRun: false,
    details,
  });
}

export function auditIn(trx: Knex.Transaction): AuditLog {
  return createDatabaseAuditLog({ knex: trx, table: AUDIT_TABLE });
}
