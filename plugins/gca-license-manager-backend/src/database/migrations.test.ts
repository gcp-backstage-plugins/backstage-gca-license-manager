import { Knex } from 'knex';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from '../__testUtils__/testDatabase';
import { MIGRATIONS_DIRECTORY } from './migrations';

// spec §9.1, SUITE.md §5 (gca_audit_log), ADR 0004 (external_grants, history, reservations);
// oracle: internal/store/migrations/0001_init.sql .. 0009_admin_reservation.sql at 1cb8855
describeWithDatabase('migrations (PostgreSQL 16)', () => {
  let db: TestDatabase;
  let knex: Knex;
  const migrate = () =>
    knex.migrate.latest({
      directory: MIGRATIONS_DIRECTORY,
      loadExtensions: ['.js'],
    });

  beforeAll(async () => {
    db = await createTestDatabase();
    knex = db.knex;
    await migrate();
  });
  afterAll(async () => {
    await db?.drop();
  });

  const t0 = '2030-03-10T09:00:00Z';
  const subscription = (id: string, over: Record<string, unknown> = {}) =>
    knex('subscriptions').insert({ id, state: 'ACTIVE', ...over });
  const request = (email: string, status: string) =>
    knex('license_requests')
      .insert({ user_email: email, status, duration_code: '3M' })
      .returning('id');
  const assignment = (email: string, over: Record<string, unknown> = {}) =>
    knex('license_assignments').insert({
      user_email: email,
      subscription_id: 'billingAccounts/x/orders/o-1',
      source: 'AUTO',
      duration_code: '3M',
      assigned_at: t0,
      expires_at: '2030-06-10T09:00:00Z',
      ...over,
    });

  it('creates every table of the data model', async () => {
    for (const table of [
      'subscriptions',
      'license_requests',
      'license_assignments',
      'queue_entries',
      'buffer_entries',
      'deviations',
      'allowed_eligibility_codes',
      'notifications',
      'links',
      'gca_audit_log',
      'daily_stats',
      'api_calls',
      'job_runs',
      'external_grants',
    ]) {
      expect(await knex.schema.hasTable(table)).toBe(true);
    }
  });

  it('allows one current subscription and keeps the history columns', async () => {
    await subscription('billingAccounts/x/orders/o-1', {
      is_current: true,
      seats_last_known: 10,
      cancelled: false,
    });
    await subscription('billingAccounts/x/orders/o-0', {
      state: 'INACTIVE',
      replaced_by: 'billingAccounts/x/orders/o-1',
    });
    await expect(
      subscription('billingAccounts/x/orders/o-2', { is_current: true }),
    ).rejects.toThrow(/subscriptions_one_current/);
    await expect(
      subscription('billingAccounts/x/orders/o-3', { state: 'GONE' }),
    ).rejects.toThrow(/check/);
  });

  it('allows one open request per user, any number of closed ones', async () => {
    await request('a@example.com', 'ASSIGNED');
    await request('a@example.com', 'REJECTED');
    await request('a@example.com', 'QUEUED');
    await expect(request('a@example.com', 'DRAFT')).rejects.toThrow(
      /license_requests_one_open/,
    );
    // Every open status is in the index (review LOT-001 finding 7).
    for (const status of ['DIRECTORY_KO', 'PENDING_ADMIN', 'BUFFERED']) {
      const user = `${status.toLowerCase()}@example.com`;
      await request(user, status);
      await expect(request(user, 'DRAFT')).rejects.toThrow(
        /license_requests_one_open/,
      );
    }
  });

  // Review LOT-001 finding 4: spec §4.4 PENDING_ADMIN -> EXPIRED.
  it('accepts the EXPIRED request status, closed (not open)', async () => {
    await request('e@example.com', 'EXPIRED');
    await request('e@example.com', 'DRAFT');
    expect(
      await knex('license_requests')
        .where({ user_email: 'e@example.com' })
        .pluck('status'),
    ).toEqual(expect.arrayContaining(['EXPIRED', 'DRAFT']));
  });

  // Issue #51 (decision notifications.unreachable-recipient): a live notice nobody could receive has its own status.
  it('accepts the UNREACHABLE notification status, refuses an unknown one', async () => {
    const row = (status: string) =>
      knex('notifications').insert({
        event_type: 'expiryReminder',
        recipient: 'u@example.com',
        subject: 's',
        status,
      });
    await row('UNREACHABLE');
    await expect(row('LOST')).rejects.toThrow(/check/);
  });

  // spec §4.2 step 5: a directory technical error is never buffered.
  it('refuses a DIRECTORY buffer stage', async () => {
    const [{ id }] = await request('f@example.com', 'BUFFERED');
    await expect(
      knex('buffer_entries').insert({
        request_id: id,
        user_email: 'f@example.com',
        stage: 'DIRECTORY',
      }),
    ).rejects.toThrow(/check/);
  });

  it('allows one active assignment per user', async () => {
    await assignment('b@example.com', { ended_at: t0, end_reason: 'EXPIRED' });
    await assignment('b@example.com', {
      admin_reserved: true,
      admin_reserved_by: 'admin@example.com',
      admin_reserved_at: t0,
    });
    await expect(assignment('b@example.com')).rejects.toThrow(
      /license_assignments_one_active/,
    );
  });

  it('allows one waiting queue entry per user', async () => {
    const [{ id }] = await request('c@example.com', 'QUEUED');
    await knex('queue_entries').insert({
      request_id: id,
      user_email: 'c@example.com',
      priority: 15,
    });
    await expect(
      knex('queue_entries').insert({
        request_id: id,
        user_email: 'c@example.com',
      }),
    ).rejects.toThrow(/queue_entries_one_waiting/);
  });

  it('allows one open deviation per user, subscription and kind', async () => {
    const dev = {
      user_email: 'd@example.com',
      subscription_id: 'billingAccounts/x/orders/o-1',
      kind: 'GOOGLE_ONLY',
    };
    await knex('deviations').insert({
      ...dev,
      resolved_at: t0,
      resolution: 'BACKPORTED',
    });
    await knex('deviations').insert(dev);
    await knex('deviations').insert({ ...dev, kind: 'DB_ONLY' });
    await expect(knex('deviations').insert(dev)).rejects.toThrow(
      /deviations_one_open/,
    );
  });

  it('stores e-mails in lower case only', async () => {
    await expect(request('Upper@example.com', 'DRAFT')).rejects.toThrow(
      /check/,
    );
    await expect(assignment('Upper@example.com')).rejects.toThrow(/check/);
    await expect(
      knex('external_grants').insert({
        user_email: 'Upper@example.com',
        assigned_at: t0,
        expires_at: '2030-04-10T00:00:00Z',
        duration_code: '1M',
      }),
    ).rejects.toThrow(/check/);
  });

  it('refuses an external grant that ends before it starts', async () => {
    await expect(
      knex('external_grants').insert({
        user_email: 'e@example.com',
        assigned_at: t0,
        expires_at: t0,
        duration_code: '1M',
      }),
    ).rejects.toThrow(/check/);
  });

  it('keeps the audit log append-only', async () => {
    const [{ id }] = await knex('gca_audit_log')
      .insert({ actor: 'system', action: 'subscription.switch', target: 'o-1' })
      .returning('id');
    await expect(
      knex('gca_audit_log').where({ id }).update({ actor: 'x' }),
    ).rejects.toThrow(/append-only/);
    await expect(knex('gca_audit_log').where({ id }).delete()).rejects.toThrow(
      /append-only/,
    );
  });

  it('gives the requests an order switch made earlier the state of their record', async () => {
    const options = {
      directory: MIGRATIONS_DIRECTORY,
      loadExtensions: ['.js'],
    };
    const name = '20261229000000_order_switch_state.js';
    await knex.migrate.down({ ...options, name });
    const at = '2030-04-01T00:00:00Z';
    const add = async (row: Record<string, unknown>) => {
      const [{ id }] = await knex('license_requests')
        .insert({ duration_code: '3M', ...row })
        .returning('id');
      return id;
    };
    const switched = async (
      email: string,
      withheld: boolean,
      request: Record<string, unknown> = {},
    ) => {
      const origin = await add({
        user_email: email,
        status: 'ASSIGNED',
        form_answers_json: JSON.stringify({ team: 'core' }),
      });
      await assignment(email, {
        request_id: origin,
        access_withheld: withheld,
        ended_at: at,
        end_reason: 'SUBSCRIPTION_ENDED',
      });
      return add({
        user_email: email,
        status: 'QUEUED',
        origin: 'MIGRATION',
        created_at: at,
        ...request,
      });
    };
    const kept = await switched('kept@example.com', true);
    const other = await switched('other@example.com', false);
    // Not made by the switch that ended this record.
    const later = await switched('later@example.com', true, {
      created_at: '2030-04-02T00:00:00Z',
    });
    const closed = await switched('closed@example.com', true, {
      status: 'ABANDONED',
    });
    await knex.migrate.up({ ...options, name });
    const read = (id: number) =>
      knex('license_requests')
        .where({ id })
        .first('access_withheld', 'form_answers_json');
    expect(await read(kept)).toEqual({
      access_withheld: true,
      form_answers_json: { team: 'core' },
    });
    for (const id of [other, later, closed])
      expect((await read(id))?.access_withheld).toBe(false);
  });

  it('rolls back and migrates again cleanly', async () => {
    await knex.migrate.rollback(
      { directory: MIGRATIONS_DIRECTORY, loadExtensions: ['.js'] },
      true,
    );
    expect(await knex.schema.hasTable('license_requests')).toBe(false);
    await migrate();
    expect(await knex.schema.hasTable('license_requests')).toBe(true);
  });
});
