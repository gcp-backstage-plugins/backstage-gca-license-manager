import knexFactory, { Knex } from 'knex';
import { randomBytes } from 'node:crypto';

/**
 * A throwaway PostgreSQL 16 database for an integration test (CONTRIBUTING.md › Database tests). Needs
 * `GCA_TEST_DATABASE_URL` (an admin connection, e.g. `postgres://postgres@127.0.0.1:5432/postgres`); CI always sets
 * it. Without it the database tests are skipped with an explicit message, never reported green silently.
 */
export const TEST_DATABASE_URL = process.env.GCA_TEST_DATABASE_URL;

if (!TEST_DATABASE_URL) {
  // eslint-disable-next-line no-console
  console.warn(
    'SKIPPED: database tests need GCA_TEST_DATABASE_URL (CONTRIBUTING.md › Database tests)',
  );
}

/** `describe` when a test database is configured, else `describe.skip` (reported as skipped). */
export const describeWithDatabase = TEST_DATABASE_URL
  ? describe
  : describe.skip;

export interface TestDatabase {
  knex: Knex;
  drop(): Promise<void>;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  if (!TEST_DATABASE_URL) throw new Error('GCA_TEST_DATABASE_URL is not set');
  const name = `gca_test_${randomBytes(6).toString('hex')}`;
  const admin = knexFactory({
    client: 'pg',
    connection: TEST_DATABASE_URL,
    pool: { min: 0, max: 1 },
  });
  await admin.raw(`CREATE DATABASE ${name}`);
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${name}`;
  const knex = knexFactory({
    client: 'pg',
    connection: url.toString(),
    pool: { min: 0, max: 4 },
  });
  return {
    knex,
    async drop() {
      await knex.destroy();
      await admin.raw(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.destroy();
    },
  };
}

/** The simulated accounts' code, allowed as an administrator would: a live plugin ignores the simulator's own. */
export const allowSimulatedCode = (knex: Knex) =>
  knex('allowed_eligibility_codes')
    .insert({ code: 'sim0001', added_by: 'system:test' })
    .onConflict('code')
    .merge(['added_by']);
