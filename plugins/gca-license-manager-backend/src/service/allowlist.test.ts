import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from '../__testUtils__/testDatabase';
import { applyMigrations } from '../database/migrations';
import { AllowlistService } from './allowlist';

describeWithDatabase('AllowlistService (PostgreSQL 16)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
    await applyMigrations(db.knex);
  });
  afterEach(async () => {
    await db.drop();
  });

  const service = (codePattern?: string) =>
    new AllowlistService({
      knex: db.knex,
      codePattern,
      shadowMode: false,
      directorySource: 'hr-system',
    });

  it('applies the configured format to each code as typed', async () => {
    const allowlist = service('^[A-Z]{3}\\d+$');
    await expect(
      allowlist.add('a@example.com', {
        codes: 'ENG1 eng2 OPS3 x',
        description: '',
      }),
    ).rejects.toMatchObject({
      message: 'invalid code(s): eng2, x',
      details: { field: 'codes', invalid: ['eng2', 'x'] },
    });
    await expect(
      allowlist.add('a@example.com', { codes: 'ENG1', description: '' }),
    ).resolves.toEqual({ added: ['eng1'], existing: [] });
  });

  it('keeps the values of a failed statement out of its error', async () => {
    await db.knex.raw(
      'ALTER TABLE allowed_eligibility_codes ADD CONSTRAINT test_refused CHECK (false) NOT VALID',
    );
    const failure = await service()
      .add('a@example.com', { codes: 'ENG-4711-X', description: '' })
      .catch((e: Error) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(String((failure as Error).message)).toBe(
      'allowlist database error (23514)',
    );
  });
});
