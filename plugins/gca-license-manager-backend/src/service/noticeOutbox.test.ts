import { mockServices } from '@backstage/backend-test-utils';
import { GCA_EVENTS } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from '../__testUtils__/testDatabase';
import { applyMigrations } from '../database/migrations';
import { NoticeOutbox, NoticeOutboxOptions } from './noticeOutbox';

const events = Object.fromEntries(
  GCA_EVENTS.map(e => [e, true]),
) as NoticeOutboxOptions['events'];

describeWithDatabase('NoticeOutbox (PostgreSQL 16)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
    await applyMigrations(db.knex);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.drop();
  });

  function replica(
    sent: string[],
    emails: string[],
    over: {
      noRecipient?: () => void;
      onSend?: () => void;
      hang?: boolean;
      sendWaitMs?: number;
      stopWaitMs?: number;
      onRead?: () => void;
    } = {},
  ) {
    let now = 0;
    let most = 0;
    const outbox = new NoticeOutbox({
      shadowMode: false,
      knex: db.knex,
      notifier: {
        notify: async (_event, vars) => {
          most = Math.max(most, ++now);
          over.onSend?.();
          if (over.hang) await new Promise(() => {});
          await new Promise(resolve => setTimeout(resolve, 20));
          sent.push(vars.email);
          now--;
          return 'SENT';
        },
      },
      roster: {
        read: async () => {
          over.onRead?.();
          return { emails, complete: true };
        },
        noRecipient: over.noRecipient ?? (() => {}),
      },
      sendWaitMs: over.sendWaitMs,
      stopWaitMs: over.stopWaitMs,
      events,
      externalAccounts: {},
      retentionDays: 90,
      logger: mockServices.logger.mock(),
    });
    return { outbox, most: () => most };
  }

  const emails = Array.from({ length: 12 }, (_, i) => `admin${i}@example.com`);
  const write = () =>
    db.knex('notification_outbox').insert({
      event_type: 'adminNewEscalation',
      audience: 'ADMINS',
      vars_json: JSON.stringify({ at: new Date(), requester: 'a@example.com' }),
      next_attempt_at: new Date(),
      created_at: new Date(),
    });

  it('sends each address once when two replicas pass at the same time', async () => {
    await write();
    const sent: string[] = [];
    const a = replica(sent, emails);
    const b = replica(sent, emails);
    await Promise.all([a.outbox.pass(), b.outbox.pass()]);
    await Promise.all([a.outbox.pass(), b.outbox.pass()]);
    expect([...sent].sort()).toEqual([...emails].sort());
  });

  // The two passes read the row before either takes it: the claim alone keeps the second one off.
  it('lets one replica only take a row both have read', async () => {
    await db.knex('notification_outbox').insert({
      event_type: 'requestFailed',
      request_id: 1,
      audience: 'REQUESTER',
      recipient: 'a@example.com',
      vars_json: JSON.stringify({ at: new Date() }),
      next_attempt_at: new Date(Date.now() - 1000),
      created_at: new Date(),
    });
    const sent: string[] = [];
    const lock = await db.knex.transaction();
    await lock('notification_outbox').select('id').forUpdate();
    const passes = Promise.all([
      replica(sent, []).outbox.pass(),
      replica(sent, []).outbox.pass(),
    ]);
    let waiting = 0;
    for (let i = 0; waiting < 2 && i < 500; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      // Outside the transaction: inside one, pg_stat_activity is read once and kept.
      const { rows } = await db.knex.raw(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      waiting = rows[0].n;
    }
    await lock.commit();
    await passes;
    expect(waiting).toBe(2);
    expect(sent).toEqual(['a@example.com']);
  });

  it('sends to a few addresses at once, never to all of them', async () => {
    await write();
    const sent: string[] = [];
    const a = replica(sent, emails);
    await a.outbox.pass();
    expect(sent).toHaveLength(12);
    expect(a.most()).toBe(5);
  });

  it('starts nothing more once stopped, and leaves the rest due', async () => {
    await write();
    const sent: string[] = [];
    const a = replica(sent, emails);
    let asked = 0;
    let stopping: Promise<void> | undefined;
    const b = replica(sent, emails, {
      onSend: () => {
        if (++asked === 1) stopping = b.outbox.stop();
      },
    });
    await b.outbox.kick();
    await stopping;
    expect(sent.length).toBeLessThanOrEqual(5);
    const left = await db
      .knex('notification_outbox')
      .where({ audience: 'ADMIN' })
      .whereNull('done_at');
    expect(left).toHaveLength(12 - sent.length);
    expect(left.every(r => r.attempts === 0)).toBe(true);
    await b.outbox.kick();
    expect(sent.length).toBeLessThanOrEqual(5);
    // Another process takes them up.
    await a.outbox.pass();
    expect(new Set(sent).size).toBe(12);
  });

  it('expands no further notice once stopped', async () => {
    await write();
    await write();
    let stopping: Promise<void> | undefined;
    const a = replica([], emails, {
      onRead: () => void (stopping ??= a.outbox.stop()),
    });
    await a.outbox.kick();
    await stopping;
    expect(
      await db
        .knex('notification_outbox')
        .where({ audience: 'ADMINS', attempts: 0 }),
    ).toHaveLength(1);
  });

  it('stops waiting for a delivery that does not end', async () => {
    await write();
    let sending!: () => void;
    const started = new Promise<void>(resolve => (sending = resolve));
    const a = replica([], ['a@example.com'], {
      hang: true,
      onSend: () => sending(),
      sendWaitMs: 2000,
      stopWaitMs: 100,
    });
    const pass = a.outbox.kick();
    await started;
    let passed = false;
    void pass.then(() => (passed = true));
    await a.outbox.stop();
    expect(passed).toBe(false);
    // The pass ends by itself before the database is dropped.
    await pass;
  });

  it('keeps the notice and says so when there is no administrator', async () => {
    await write();
    const noRecipient = jest.fn();
    const a = replica([], [], { noRecipient });
    await a.outbox.pass();
    expect(noRecipient).toHaveBeenCalledWith(true);
    expect(
      await db.knex('notification_outbox').whereNull('done_at'),
    ).toHaveLength(1);
  });

  it('starts no delivery once the time of a pass is over', async () => {
    await write();
    const sent: string[] = [];
    let time = Date.now() + 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => time);
    const a = replica(sent, emails, {
      onSend: () => {
        time += 61 * 1000;
      },
    });
    await a.outbox.pass();
    expect(sent.length).toBeLessThanOrEqual(5);
    expect(sent.length).toBeGreaterThan(0);
  });

  it('stops waiting for a delivery that does not answer', async () => {
    await write();
    const a = replica([], emails.slice(0, 1), {
      hang: true,
      sendWaitMs: 50,
    });
    await a.outbox.pass();
  }, 5000);

  it('can be undone, and applied again', async () => {
    const migration = require('../../migrations/20261224100000_notification_outbox');
    await migration.down(db.knex);
    expect(await db.knex.schema.hasTable('notification_outbox')).toBe(false);
    await migration.up(db.knex);
    expect(await db.knex.schema.hasTable('notification_outbox')).toBe(true);
  });
});
