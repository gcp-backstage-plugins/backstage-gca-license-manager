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
import type { Knex } from 'knex';

export async function guardedShadowWrite<T>(
  options: ShadowWriteOptions<T>,
): Promise<ShadowWriteResult<T>> {
  let done: { result: T } | undefined;
  try {
    return await shadowWrite({
      ...options,
      write: async () => {
        const result = await options.write();
        done = { result };
        return result;
      },
    });
  } catch (e) {
    if (!done) throw e;
    options.logger.error(
      `${options.action} on ${
        options.target
      } succeeded but its audit row was not written: ${
        e instanceof Error ? e.message : String(e)
      }`,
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
export function auditIn(trx: Knex.Transaction): AuditLog {
  return createDatabaseAuditLog({ knex: trx, table: AUDIT_TABLE });
}
