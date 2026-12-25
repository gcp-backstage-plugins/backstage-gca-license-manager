// The barrier of the pool-lock tests counts the waiters of its own database only (issue #64).
import { holdPoolLock, waitForLockWaiters } from './poolBarrier';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './testDatabase';

describeWithDatabase('waitForLockWaiters (PostgreSQL 16)', () => {
  let mine: TestDatabase;
  let other: TestDatabase;
  beforeEach(async () => {
    mine = await createTestDatabase();
    other = await createTestDatabase();
  });
  afterEach(async () => {
    await mine.drop();
    await other.drop();
  });

  // `pg_locks` lists the locks of the whole server, so of every test file running at the same time:
  // https://www.postgresql.org/docs/16/view-pg-locks.html
  it('is not satisfied by a session waiting in another database', async () => {
    const holder = await holdPoolLock(other.knex);
    const waiter = holdPoolLock(other.knex);
    try {
      await waitForLockWaiters(other.knex, 1);
      await expect(waitForLockWaiters(mine.knex, 1)).rejects.toThrow(
        'fewer than 1 lock waiters',
      );
    } finally {
      await holder.release();
      await (await waiter).release();
    }
  });
});
