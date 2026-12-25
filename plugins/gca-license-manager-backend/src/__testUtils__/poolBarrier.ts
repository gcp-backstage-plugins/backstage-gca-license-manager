import { Knex } from 'knex';
import { advisoryLockKeys } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { POOL_LOCK } from '../service/pool';

/**
 * Holds the pool lock from another connection until `release()` (defect class 3 tests). Resolves once the lock is
 * held, so the code under test is known to wait on it: a barrier on the database state, never a delay.
 */
export async function holdPoolLock(
  knex: Knex,
): Promise<{ release: () => Promise<void> }> {
  const trx = await knex.transaction();
  const [k1, k2] = advisoryLockKeys(POOL_LOCK);
  await trx.raw('select pg_advisory_xact_lock(?, ?)', [k1, k2]);
  return { release: async () => void (await trx.commit()) };
}

/**
 * Waits until `n` sessions of this database wait for an advisory lock (`pg_locks.granted = false`). `pg_locks` lists
 * the whole server (https://www.postgresql.org/docs/16/view-pg-locks.html): without the database filter, a test
 * running at the same time on another database would open the barrier before the code under test reached it.
 */
export async function waitForLockWaiters(knex: Knex, n: number): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    const { rows } = await knex.raw(
      "select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted " +
        'and database = (select oid from pg_database where datname = current_database())',
    );
    if (rows[0].n >= n) return;
    await new Promise(r => setImmediate(r));
  }
  throw new Error(`fewer than ${n} lock waiters`);
}

/** Waits until `n` sessions of this database wait for a lock of any kind, row locks included. */
export async function waitForBlockedSessions(
  knex: Knex,
  n: number,
): Promise<void> {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    const { rows } = await knex.raw(
      "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' " +
        'and datname = current_database()',
    );
    if (rows[0].n >= n) return;
    await new Promise(r => setImmediate(r));
  }
  throw new Error(`fewer than ${n} blocked sessions`);
}
