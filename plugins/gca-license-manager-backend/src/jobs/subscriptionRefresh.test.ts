import { mockServices } from '@backstage/backend-test-utils';
import {
  GCA_EVENTS,
  GcaEvent,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  createDatabaseAuditLog,
  createSimulatedCloudIdentityGroupsClient,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from '../__testUtils__/testDatabase';
import { applyMigrations } from '../database/migrations';
import { ProcurementError } from '../procurement/client';
import { SimulatedProcurement } from '../procurement/simulator';
import {
  createGroupsCredentials,
  createNoCredentials,
} from '../service/credentials';
import { Notifier } from '../service/notifier';
import { createSubscriptionRefreshJob } from './subscriptionRefresh';

const now = new Date('2030-03-10T09:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const GROUP = 'gca-users@example.com';
const ago = (ms: number) => new Date(now.getTime() - ms);
const ctx = {
  trigger: 'SCHEDULER' as const,
  logger: mockServices.logger.mock(),
};

// Issue #20. Behavioural oracle at 1cb8855: internal/service/subscription.go:31-406, scenarios ported from
// internal/service/service_test.go:332-445 (TestSubscriptionRollover, TestNewerSubscriptionTakesOver,
// TestDeviations), shadow_test.go:236-364 (TestShadowOrderSwitch, TestSubscriptionsHistory),
// admin_reservation_test.go:282-390 (TestAdminReservationRollover) and features_test.go:229-275
// (TestCredentialsReconciliation).
describeWithDatabase(
  'subscription-refresh job (PostgreSQL 16 + simulator)',
  () => {
    let db: TestDatabase;
    beforeEach(async () => {
      db = await createTestDatabase();
      await applyMigrations(db.knex);
    });
    afterEach(async () => {
      await db.drop();
    });

    async function setup(
      opts: {
        seats?: number;
        shadowMode?: boolean;
        credentials?: 'groups' | 'none';
        orderMatchPattern?: string;
      } = {},
    ) {
      const procurement = new SimulatedProcurement({
        billingAccountId: 'AAAAAA-BBBBBB-CCCCCC',
        seats: opts.seats ?? 3,
        now: () => now,
      });
      const [first] = await procurement.listOrders('JOB');
      const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
      const send = jest.fn(async () => undefined);
      const shadowMode = opts.shadowMode ?? false;
      const notifier = new Notifier({
        knex: db.knex,
        send,
        logger: mockServices.logger.mock(),
        shadowMode,
        events: Object.fromEntries(GCA_EVENTS.map(e => [e, true])) as Record<
          GcaEvent,
          boolean
        >,
        links: { userGuide: '' },
      });
      const refreshed = jest.fn();
      const logger = mockServices.logger.mock();
      let detection = {
        offerServices: [] as string[],
        orderMatchPattern: opts.orderMatchPattern ?? 'gemini.*code.*assist',
        orderIds: [] as string[],
      };
      const job = (procurementClient = procurement) =>
        createSubscriptionRefreshJob({
          knex: db.knex,
          procurement: procurementClient,
          credentials:
            opts.credentials === 'none'
              ? createNoCredentials()
              : createGroupsCredentials(groups, [GROUP]),
          notifier,
          audit: createDatabaseAuditLog({
            knex: db.knex,
            table: 'gca_audit_log',
          }),
          logger,
          detection: () => detection,
          shadowMode,
          maxCredentialChanges: 200,
          now: () => now,
          onRefreshed: refreshed,
        })(ctx);
      /** A license in Google, in the group and in the database, on the current order. */
      const grant = async (
        email: string,
        extra: Record<string, unknown> = {},
        order = first.name,
      ) => {
        await procurement.assign(order, [email], 'JOB');
        await groups.addMember(GROUP, email);
        const [{ id }] = await db
          .knex('license_assignments')
          .insert({
            user_email: email,
            subscription_id: order,
            source: 'AUTO',
            duration_code: '1M',
            assigned_at: ago(10 * DAY),
            expires_at: new Date(now.getTime() + 20 * DAY),
            ...extra,
          })
          .returning('id');
        return Number(id);
      };
      const queue = async () =>
        db
          .knex('queue_entries')
          .where({ status: 'WAITING' })
          .orderBy([
            { column: 'priority', order: 'desc' },
            { column: 'enqueued_at' },
            { column: 'id' },
          ])
          .select('user_email', 'priority', 'request_id');
      const active = async (email: string) =>
        db
          .knex('license_assignments')
          .where({ user_email: email })
          .whereNull('ended_at')
          .first();
      const subscription = async (id: string) =>
        db.knex('subscriptions').where({ id }).first();
      const current = async () =>
        db.knex('subscriptions').where({ is_current: true }).first();
      const members = async () =>
        (await groups.listMembers(GROUP)).map(m => m.email).sort();
      const audit = async (action: string) =>
        db
          .knex('gca_audit_log')
          .where({ action })
          .orderBy('id')
          .select('target', 'dry_run', 'details_json');
      return {
        logger,
        procurement,
        first,
        groups,
        send,
        refreshed,
        job,
        grant,
        queue,
        active,
        subscription,
        current,
        members,
        audit,
        setDetection: (d: Partial<typeof detection>) => {
          detection = { ...detection, ...d };
        },
      };
    }

    it('stores the current order on the first run, with its seats, window and last known seats', async () => {
      const s = await setup({ seats: 3 });
      const summary = await s.job();
      expect(summary).toMatchObject({
        orders: 1,
        gca: 1,
        active: 1,
        switched: { from: null, to: s.first.name },
      });
      expect(await s.current()).toMatchObject({
        id: s.first.name,
        state: 'ACTIVE',
        seats_total: 3,
        seats_available: 3,
        seats_last_known: 3,
        auto_renew: true,
        cancelled: false,
        inactive_since: null,
        replaced_by: null,
      });
      expect((await s.current()).seats_known_at).toEqual(now);
      expect(s.refreshed).toHaveBeenCalledTimes(1);
    });

    it('migrates to a smaller order: keeps the most recent users, requeues the never-used one first and tells them (TestSubscriptionRollover)', async () => {
      const s = await setup({ seats: 3 });
      await s.job();
      // `.idle`: the simulator reports no Google usage, so the stored usage decides the keep order.
      await s.grant('a.idle@example.com', { last_usage_at: ago(2 * DAY) });
      await s.grant('b.idle@example.com');
      await s.grant('c.idle@example.com', { last_usage_at: ago(HOUR) });
      // Someone already waits with the standard priority.
      const [{ id: waitingReq }] = await db
        .knex('license_requests')
        .insert({
          user_email: 'waiting.user@example.com',
          status: 'QUEUED',
          duration_code: '1M',
          queued_at: ago(DAY),
        })
        .returning('id');
      await db.knex('queue_entries').insert({
        request_id: waitingReq,
        user_email: 'waiting.user@example.com',
        priority: 0,
        enqueued_at: ago(DAY),
      });
      const next = s.procurement.renew({ seats: 2, start: ago(DAY) });

      const summary = await s.job();

      expect(summary).toMatchObject({
        switched: { from: s.first.name, to: next },
        migrated: 2,
        requeued: 1,
        // Review LOT-002 finding 4 (surviving mutant): the requeue itself revokes the roles, the reconciliation that
        // follows has nothing left to do (oracle: subscription.go:155).
        credentials: { revoked: 0, granted: 0 },
      });
      expect(await s.current()).toMatchObject({ id: next, seats_total: 2 });
      expect(await s.subscription(s.first.name)).toMatchObject({
        is_current: false,
        replaced_by: next,
      });
      for (const kept of ['a.idle@example.com', 'c.idle@example.com']) {
        expect(await s.active(kept)).toMatchObject({
          subscription_id: next,
          migrated_at: now,
          assigned_at: ago(10 * DAY),
        });
      }
      const ended = await db
        .knex('license_assignments')
        .where({ user_email: 'b.idle@example.com' })
        .first();
      expect(ended).toMatchObject({
        end_reason: 'SUBSCRIPTION_ENDED',
        ended_by: 'system:subscription-refresh',
      });
      const q = await s.queue();
      expect(q.map(e => [e.user_email, e.priority])).toEqual([
        ['b.idle@example.com', 10],
        ['waiting.user@example.com', 0],
      ]);
      expect(
        await db
          .knex('license_requests')
          .where({ id: q[0].request_id })
          .first(),
      ).toMatchObject({
        status: 'QUEUED',
        origin: 'MIGRATION',
        duration_code: '1M',
        admin_reservation: false,
      });
      expect(
        (await s.procurement.enumerateLicensedUsers(next, 'JOB')).map(
          u => u.email,
        ),
      ).toEqual(['a.idle@example.com', 'c.idle@example.com']);
      // The requeued user loses the roles; the kept ones keep them.
      expect(await s.members()).toEqual([
        'a.idle@example.com',
        'c.idle@example.com',
      ]);
      const mail = await db
        .knex('notifications')
        .where({
          recipient: 'b.idle@example.com',
          event_type: 'removedSubscription',
        })
        .first();
      expect(mail).toMatchObject({ status: 'SENT' });
      expect(mail.body_text).toContain('#1 in the waiting list');
      const [migrate] = await s.audit('subscription.migrate');
      expect(migrate).toMatchObject({
        target: next,
        details_json: { from: s.first.name, moved: 2, requeued: 1 },
      });
      expect(await s.audit('subscription.switch')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            target: next,
            details_json: { previous: s.first.name },
          }),
        ]),
      );
    });

    it.each([
      [{ dir_provider: 'gcp-core:hr' }, 'gcp-core:hr'],
      [{ decision: 'APPROVED' }, 'approval'],
      [{ dir_provider: null }, null],
      // A later check written without its directory.
      [{ dir_provider: 'gcp-core:hr', dir_checked_at: new Date() }, null],
    ])(
      'a requeued holder keeps what grounded the license: %j',
      async (grounds, expected) => {
        const s = await setup({ seats: 2 });
        await s.job();
        const [{ id }] = await db
          .knex('license_requests')
          .insert({
            user_email: 'old.idle@example.com',
            status: 'ASSIGNED',
            duration_code: '1M',
            ...grounds,
          })
          .returning('id');
        await s.grant('old.idle@example.com', { request_id: id });
        await s.grant('a.idle@example.com', { last_usage_at: ago(HOUR) });
        // One seat only in the new order: the holder never seen using it is requeued.
        s.procurement.renew({ seats: 1, start: ago(DAY) });
        await s.job();
        expect(
          await db
            .knex('license_requests')
            .where({ origin: 'MIGRATION' })
            .first('dir_provider'),
        ).toEqual({ dir_provider: expected });
      },
    );

    it('lets a newer order take over while Google still shows the previous one active (TestNewerSubscriptionTakesOver)', async () => {
      const s = await setup({ seats: 2 });
      await s.job();
      await s.grant('a.user@example.com');
      const next = s.procurement.renew({ seats: 5, start: ago(HOUR) });
      await s.job();
      expect(await s.current()).toMatchObject({ id: next, seats_total: 5 });
      expect(await s.active('a.user@example.com')).toMatchObject({
        subscription_id: next,
      });
      // The previous order stays ACTIVE in the history: Google still reports it.
      expect(await s.subscription(s.first.name)).toMatchObject({
        state: 'ACTIVE',
        is_current: false,
        replaced_by: next,
      });
      // A second run changes nothing.
      expect(await s.job()).not.toHaveProperty('switched');
    });

    it('keeps the reservations first, oldest first; requeues the newest with priority 15 when they alone exceed the pool (TestAdminReservationRollover)', async () => {
      const s = await setup({ seats: 5 });
      await s.job();
      const reserve = (at: Date, by: string) => ({
        admin_reserved: true,
        admin_reserved_by: by,
        admin_reserved_at: at,
        assigned_by: by,
        source: 'ADMIN',
      });
      await s.grant(
        'old.reserved@example.com',
        reserve(ago(9 * DAY), 'admin.a@example.com'),
      );
      await s.grant(
        'new.reserved@example.com',
        reserve(ago(8 * DAY), 'admin.b@example.com'),
      );
      await s.grant('late.holder@example.com', {
        ...reserve(ago(HOUR), 'admin.a@example.com'),
        last_usage_at: ago(HOUR),
        site: 'site-1',
        business_unit: 'bu-1',
        eligibility_code: 'code-1',
      });
      await s.grant('used.user@example.com', { last_usage_at: ago(60_000) });
      const next = s.procurement.renew({ seats: 2, start: ago(DAY) });

      const summary = await s.job();

      expect(summary).toMatchObject({ migrated: 2, requeued: 2 });
      for (const kept of [
        'old.reserved@example.com',
        'new.reserved@example.com',
      ])
        expect(await s.active(kept)).toMatchObject({ subscription_id: next });
      const q = await s.queue();
      expect(q.map(e => [e.user_email, e.priority])).toEqual([
        ['late.holder@example.com', 15],
        ['used.user@example.com', 10],
      ]);
      // Still a reservation of the same administrator when it is served again.
      expect(
        await db
          .knex('license_requests')
          .where({ id: q[0].request_id })
          .first(),
      ).toMatchObject({
        origin: 'MIGRATION',
        admin_reservation: true,
        decision: 'APPROVED',
        decision_by: 'admin.a@example.com',
        decided_at: null,
        dir_snapshot_json: {
          site: 'site-1',
          businessUnit: 'bu-1',
          eligibilityCode: 'code-1',
        },
      });
      const [migrate] = await s.audit('subscription.migrate');
      expect(migrate.details_json).toMatchObject({
        requeued: 2,
        requeued_admin_reserved: ['late.holder@example.com'],
      });
    });

    it('closes an open request of a requeued user so that the requeue keeps its priority', async () => {
      const s = await setup({ seats: 1 });
      await s.job();
      await s.grant('a.user@example.com');
      await db.knex('license_requests').insert({
        user_email: 'a.user@example.com',
        status: 'DRAFT',
        duration_code: '1M',
      });
      s.procurement.renew({ seats: 0, start: ago(DAY) });
      // A pool of 0 is not a candidate: nothing moves, the current order stays.
      expect(await s.job()).toMatchObject({ noActiveSubscription: false });
      expect(await s.current()).toMatchObject({ id: s.first.name });
      const next = s.procurement.renew({ seats: 1, start: ago(HOUR) });
      await s.procurement.assign(next, ['someone.else@example.com'], 'JOB');
      await s.job();
      const requests = await db
        .knex('license_requests')
        .where({ user_email: 'a.user@example.com' })
        .orderBy('id')
        .select('status', 'origin', 'failure_reason');
      expect(requests).toEqual([
        {
          status: 'ABANDONED',
          origin: 'FORM',
          failure_reason: 'Replaced by the requeue of a subscription rollover',
        },
        { status: 'QUEUED', origin: 'MIGRATION', failure_reason: null },
      ]);
    });

    it('in shadow mode moves the records with their dates, assigns, requeues and e-mails nobody (TestShadowOrderSwitch)', async () => {
      const s = await setup({ seats: 3, shadowMode: true });
      await s.job();
      for (const u of [
        'a.user@example.com',
        'b.user@example.com',
        'c.user@example.com',
      ])
        await s.grant(u);
      const next = s.procurement.renew({ seats: 2, start: ago(DAY) });
      // The other tool already moved a.
      await s.procurement.assign(next, ['a.user@example.com'], 'JOB');

      const summary = await s.job();

      expect(summary).toMatchObject({
        switched: { to: next },
        migrated: 3,
        requeued: 0,
        // Who the other tool still has to move: said in the run and in the log.
        notAssigned: 2,
        reconcile: { dbOnly: 2 },
      });
      expect(s.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          '2 licenses were not assigned on the new order',
        ),
      );
      for (const u of [
        'a.user@example.com',
        'b.user@example.com',
        'c.user@example.com',
      ])
        expect(await s.active(u)).toMatchObject({
          subscription_id: next,
          assigned_at: ago(10 * DAY),
        });
      expect(
        (await s.procurement.enumerateLicensedUsers(next, 'JOB')).map(
          u => u.email,
        ),
      ).toEqual(['a.user@example.com']);
      expect(await s.queue()).toEqual([]);
      expect(s.send).not.toHaveBeenCalled();
      const skips = await db
        .knex('gca_audit_log')
        .where({ action: 'license.assign', dry_run: true })
        .select('target', 'details_json');
      expect(skips).toEqual([
        {
          target: next,
          details_json: {
            users: ['b.user@example.com', 'c.user@example.com'],
            outcome: 'shadow_skip',
          },
        },
      ]);

      // The other tool catches up for b: its deviation heals, c's stays.
      await s.procurement.assign(next, ['b.user@example.com'], 'JOB');
      await s.job();
      expect(
        await db
          .knex('deviations')
          .whereNull('resolved_at')
          .select('user_email', 'kind'),
      ).toEqual([{ user_email: 'c.user@example.com', kind: 'DB_ONLY' }]);
      expect(
        await db
          .knex('deviations')
          .where({ resolution: 'SELF_HEALED' })
          .select('user_email'),
      ).toEqual([{ user_email: 'b.user@example.com' }]);
    });

    it('keeps every order seen in the history: ended, cancelled, emptied, then no longer detected (TestSubscriptionsHistory)', async () => {
      const s = await setup({ seats: 3 });
      await s.job();
      const next = s.procurement.renew({ seats: 5, start: ago(HOUR) });
      await s.job();
      // The previous order ends (its pool is emptied by Google).
      s.procurement.setSeats(s.first.name, 0);
      await s.job();
      const ended = await s.subscription(s.first.name);
      expect(ended).toMatchObject({
        state: 'INACTIVE',
        seats_total: 0,
        seats_last_known: 3,
        replaced_by: next,
        inactive_since: now,
      });
      expect(ended.start_time).not.toBeNull();

      s.procurement.cancel(s.first.name);
      await s.job();
      expect(await s.subscription(s.first.name)).toMatchObject({
        state: 'CANCELLED',
        cancelled: true,
        seats_last_known: 3,
        seats_known_at: ended.seats_known_at,
        replaced_by: next,
        start_time: ended.start_time,
      });

      s.procurement.setSeats(next, 0);
      const flagged = await s.job();
      expect(await s.subscription(next)).toMatchObject({
        seats_total: 0,
        seats_last_known: 5,
        is_current: true,
      });
      expect(flagged).toMatchObject({ noActiveSubscription: true });

      // Detection narrowed afterwards: the stored orders stay, as inactive, never used.
      s.procurement.setSeats(next, 5);
      s.setDetection({ orderMatchPattern: 'no such product' });
      await s.job();
      expect(
        await db
          .knex('subscriptions')
          .orderBy('id')
          .select('id', 'state', 'seats_last_known'),
      ).toEqual([
        { id: s.first.name, state: 'CANCELLED', seats_last_known: 3 },
        { id: next, state: 'INACTIVE', seats_last_known: 5 },
      ]);
    });

    // Review LOT-002 finding 4 (surviving mutant): an order Google no longer lists at all stays in the history,
    // inactive since the run that missed it (oracle: internal/store/subscriptions.go:59-64 at 1cb8855).
    it('keeps an order Google stopped listing, inactive, and switches away from it', async () => {
      const s = await setup({ seats: 3 });
      await s.job();
      const next = s.procurement.renew({ seats: 3, start: ago(2 * DAY) });
      const list = s.procurement.listOrders.bind(s.procurement);
      jest
        .spyOn(s.procurement, 'listOrders')
        .mockImplementation(async origin =>
          (await list(origin)).filter(o => o.name !== s.first.name),
        );
      expect(await s.job()).toMatchObject({
        switched: { from: s.first.name, to: next },
      });
      expect(await s.subscription(s.first.name)).toMatchObject({
        state: 'INACTIVE',
        inactive_since: now,
        is_current: false,
      });
    });

    it('ignores an order of another product on the same billing account', async () => {
      const s = await setup();
      const other = {
        name: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC/orders/other-product',
        displayName: 'Another product',
        lineItems: [
          {
            lineItemInfo: {
              offer: 'services/other/standardOffers/x',
              subscription: { startTime: ago(DAY).toISOString() },
            },
          },
        ],
      };
      const client = Object.create(s.procurement) as SimulatedProcurement;
      client.listOrders = async () => [
        ...(await s.procurement.listOrders('JOB')),
        other,
      ];
      expect(await s.job(client)).toMatchObject({ orders: 2, gca: 1 });
      expect(await s.subscription(other.name)).toBeUndefined();
    });

    it('skips a detected order without a license pool', async () => {
      const s = await setup();
      const client = Object.create(s.procurement) as SimulatedProcurement;
      client.getLicensePool = async () => {
        throw new ProcurementError('orders.getLicensePool', 'NOT_FOUND', 404);
      };
      expect(await s.job(client)).toMatchObject({ gca: 0, active: 0 });
      expect(await s.current()).toBeUndefined();
    });

    it('keeps the current subscription and fails the run when Google does not answer', async () => {
      const s = await setup();
      await s.job();
      s.procurement.renew({ seats: 9, start: ago(HOUR) });
      const client = Object.create(s.procurement) as SimulatedProcurement;
      client.listOrders = async () => {
        throw new ProcurementError('orders.list', 'HTTP_5XX', 503);
      };
      await expect(s.job(client)).rejects.toThrow(/orders.list/);
      expect(await s.current()).toMatchObject({ id: s.first.name });
    });

    it('rolls the whole switch back when Google refuses an assignment in the new pool', async () => {
      const s = await setup({ seats: 2 });
      await s.job();
      await s.grant('a.user@example.com');
      const next = s.procurement.renew({ seats: 2, start: ago(HOUR) });
      const client = Object.create(s.procurement) as SimulatedProcurement;
      client.assign = async () => {
        throw new ProcurementError('licensePool.assign', 'HTTP_4XX', 400);
      };
      await expect(s.job(client)).rejects.toThrow(/licensePool.assign/);
      expect(await s.current()).toMatchObject({ id: s.first.name });
      expect(await s.active('a.user@example.com')).toMatchObject({
        subscription_id: s.first.name,
        migrated_at: null,
      });
      expect(await s.subscription(next)).toMatchObject({ is_current: false });
    });

    it('opens GOOGLE_ONLY and DB_ONLY deviations once, records the newer usage and the daily counters (TestDeviations)', async () => {
      const s = await setup({ seats: 5 });
      await s.job();
      await s.grant('known.user@example.com', { last_usage_at: ago(3 * DAY) });
      await s.grant('vanished.user@example.com');
      await s.procurement.unassign(
        s.first.name,
        ['vanished.user@example.com'],
        'JOB',
      );
      await s.procurement.assign(
        s.first.name,
        ['console.only@example.com'],
        'JOB',
      );
      // In flight: its record is about to be written.
      await db.knex('license_requests').insert({
        user_email: 'flight.user@example.com',
        status: 'DRAFT',
        duration_code: '1M',
        reserved_at: now,
      });
      await s.procurement.assign(
        s.first.name,
        ['flight.user@example.com'],
        'JOB',
      );

      const summary = await s.job();
      expect(summary).toMatchObject({
        reconcile: {
          google: 3,
          db: 2,
          googleOnly: 1,
          dbOnly: 1,
          selfHealed: 0,
        },
      });
      await s.job();
      expect(
        await db
          .knex('deviations')
          .whereNull('resolved_at')
          .orderBy('user_email')
          .select('user_email', 'kind', 'subscription_id'),
      ).toEqual([
        {
          user_email: 'console.only@example.com',
          kind: 'GOOGLE_ONLY',
          subscription_id: s.first.name,
        },
        {
          user_email: 'vanished.user@example.com',
          kind: 'DB_ONLY',
          subscription_id: s.first.name,
        },
      ]);
      expect(await s.active('known.user@example.com')).toMatchObject({
        last_usage_at: now,
      });
      expect(
        await db
          .knex('daily_stats')
          .select('day', 'seats_total', 'seats_assigned'),
      ).toEqual([
        { day: expect.anything(), seats_total: 5, seats_assigned: 3 },
      ]);
      expect(await s.current()).toMatchObject({
        seats_total: 5,
        seats_available: 2,
      });
    });

    it('revokes a stray group member, restores a licensed user, keeps a GOOGLE_ONLY member (TestCredentialsReconciliation)', async () => {
      const s = await setup({ seats: 5 });
      await s.job();
      await s.grant('anna.kept@example.com');
      await s.groups.addMember(GROUP, 'stray.member@example.com');
      await s.groups.removeMember(GROUP, 'anna.kept@example.com');
      await s.procurement.assign(
        s.first.name,
        ['console.user@example.com'],
        'JOB',
      );
      await s.groups.addMember(GROUP, 'console.user@example.com');

      const summary = await s.job();

      expect(summary).toMatchObject({
        credentials: { members: 2, revoked: 1, granted: 1 },
      });
      expect(await s.members()).toEqual([
        'anna.kept@example.com',
        'console.user@example.com',
      ]);
    });

    it('gives no group access to a holder whose license ended while the run revoked others', async () => {
      const s = await setup({ seats: 5 });
      await s.job();
      await s.grant('anna.kept@example.com');
      await s.groups.addMember(GROUP, 'stray.member@example.com');
      await s.groups.removeMember(GROUP, 'anna.kept@example.com');
      const remove = s.groups.removeMember.bind(s.groups);
      s.groups.removeMember = async (group, email) => {
        await db
          .knex('license_assignments')
          .update({ ended_at: now, end_reason: 'EXPIRED' });
        return remove(group, email);
      };

      expect(await s.job()).toMatchObject({
        credentials: { revoked: 1, granted: 0, failed: 0 },
      });
      expect(await s.members()).toEqual([]);
    });

    it('leaves the group to a requeued holder who is served before their access is revoked', async () => {
      const s = await setup({ seats: 5 });
      await s.job();
      await s.grant('used.user@example.com', { last_usage_at: ago(HOUR) });
      await s.grant('a.idle@example.com');
      await s.grant('b.idle@example.com');
      const next = s.procurement.renew({ seats: 1, start: ago(HOUR) });
      const remove = s.groups.removeMember.bind(s.groups);
      let served: string | undefined;
      s.groups.removeMember = async (group, email) => {
        if (!served) {
          served =
            email === 'a.idle@example.com'
              ? 'b.idle@example.com'
              : 'a.idle@example.com';
          // What the queue job records when it serves them.
          await db.knex('license_assignments').insert({
            user_email: served,
            subscription_id: next,
            source: 'AUTO',
            duration_code: '1M',
            assigned_at: now,
            expires_at: new Date(now.getTime() + 20 * DAY),
          });
        }
        return remove(group, email);
      };

      await s.job();

      expect(served).toBeDefined();
      expect(await s.members()).toContain(served);
    });

    it('reports the credentials changes it would make in shadow mode, without making them', async () => {
      const s = await setup({ seats: 5, shadowMode: true });
      await s.job();
      await s.groups.addMember(GROUP, 'stray.member@example.com');
      const summary = await s.job();
      expect(summary).toMatchObject({
        credentials: { revoked: 0, granted: 0, shadowSkipped: 1 },
      });
      expect(await s.members()).toEqual(['stray.member@example.com']);
      expect(await s.audit('credentials.revoke')).toEqual([
        {
          target: 'credentials groups',
          dry_run: true,
          details_json: {
            users: ['stray.member@example.com'],
            outcome: 'shadow_skip',
          },
        },
      ]);
    });

    it('leaves the credentials unmanaged with the `none` provider', async () => {
      const s = await setup({ credentials: 'none' });
      expect(await s.job()).toMatchObject({
        credentials: { unmanaged: true },
      });
    });
  },
);
