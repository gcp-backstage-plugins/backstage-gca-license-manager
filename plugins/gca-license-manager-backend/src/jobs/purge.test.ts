import { mockServices } from '@backstage/backend-test-utils';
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
import { createGroupsCredentials } from '../service/credentials';
import { LicenseRemoval } from '../service/removal';
import { failAuditOf } from '../__testUtils__/auditFailure';
import {
  GCA_EVENTS,
  GcaEvent,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { Notifier } from '../service/notifier';
import { createPurgeJob } from './purge';

const now = new Date('2030-03-10T09:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const GROUP = 'gca-users@example.com';
const ago = (days: number) => new Date(now.getTime() - days * DAY);
const ctx = {
  trigger: 'SCHEDULER' as const,
  logger: mockServices.logger.mock(),
};

// Behavioural oracle: internal/service/purge.go:22-98, internal/service/admin.go:346-418,
// internal/service/service_test.go:282-325 (TestPurge) and admin_reservation_test.go:50-80 at 1cb8855.
describeWithDatabase('purge job (PostgreSQL 16 + simulator)', () => {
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
      shadowMode?: boolean;
      current?: boolean;
      notices?: boolean;
      clock?: () => Date;
    } = {},
  ) {
    const clock = opts.clock ?? (() => now);
    const procurement = new SimulatedProcurement({
      billingAccountId: 'AAAAAA-BBBBBB-CCCCCC',
      seats: 5,
      now: clock,
    });
    const [order] = await procurement.listOrders('JOB');
    if (opts.current !== false) {
      await db.knex('subscriptions').insert({
        id: order.name,
        state: 'ACTIVE',
        is_current: true,
        seats_total: 5,
      });
    }
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const credentials = createGroupsCredentials(groups, [GROUP]);
    const removal = new LicenseRemoval({
      knex: db.knex,
      procurement,
      credentials,
      audit: createDatabaseAuditLog({ knex: db.knex, table: 'gca_audit_log' }),
      logger: mockServices.logger.mock(),
      shadowMode: opts.shadowMode ?? false,
      now: () => now,
    });
    const freed = jest.fn();
    const send = jest.fn(async () => undefined);
    const notifier = new Notifier({
      knex: db.knex,
      send,
      logger: mockServices.logger.mock(),
      shadowMode: opts.shadowMode ?? false,
      events: Object.fromEntries(GCA_EVENTS.map(e => [e, true])) as Record<
        GcaEvent,
        boolean
      >,
      links: { userGuide: '' },
      now: clock,
    });
    const job = createPurgeJob({
      knex: db.knex,
      procurement,
      removal,
      unusedDays: 7,
      now: clock,
      onSeatsFreed: freed,
      ...(opts.notices
        ? {
            notices: {
              notifier,
              idleWarningDays: 5,
              expiryReminderDays: [30, 7],
            },
          }
        : {}),
    });
    const journal = async () =>
      db
        .knex('notifications')
        .orderBy('id')
        .select('event_type', 'recipient', 'status', 'body_text');
    /** A license granted `days` ago for `durationDays`, in Google and in the database. */
    const grant = async (
      email: string,
      days: number,
      durationDays: number,
      extra: Record<string, unknown> = {},
    ) => {
      await procurement.assign(order.name, [email], 'JOB');
      await groups.addMember(GROUP, email);
      const [{ id }] = await db
        .knex('license_assignments')
        .insert({
          user_email: email,
          subscription_id: order.name,
          source: 'AUTO',
          duration_code: '1M',
          assigned_at: ago(days),
          expires_at: new Date(ago(days).getTime() + durationDays * DAY),
          ...extra,
        })
        .returning('id');
      return Number(id);
    };
    const active = async (email: string) =>
      db.knex('license_assignments').where({ user_email: email }).first();
    const licensed = async () =>
      (await procurement.enumerateLicensedUsers(order.name, 'JOB')).map(
        u => u.email,
      );
    return {
      job,
      grant,
      active,
      licensed,
      freed,
      groups,
      procurement,
      journal,
      send,
    };
  }

  it('removes the expired and the unused licenses, keeps the used one (TestPurge)', async () => {
    const s = await setup();
    await s.grant('active.user@example.com', 8, 30);
    await s.grant('lazy.idle@example.com', 8, 30);
    await s.grant('short.user@example.com', 8, 7);
    const summary = await s.job(ctx);
    expect(summary).toEqual({ expired: 1, unused: 1, failed: 0 });
    expect(await s.active('active.user@example.com')).toMatchObject({
      ended_at: null,
    });
    expect(await s.active('lazy.idle@example.com')).toMatchObject({
      end_reason: 'UNUSED',
      ended_by: 'system:purge',
    });
    expect(await s.active('short.user@example.com')).toMatchObject({
      end_reason: 'EXPIRED',
    });
    expect(await s.licensed()).toEqual(['active.user@example.com']);
    expect(await s.groups.isMember(GROUP, 'lazy.idle@example.com')).toBe(false);
    expect(s.freed).toHaveBeenCalledTimes(1);
    const audit = await db
      .knex('gca_audit_log')
      .where({ action: 'license.remove' })
      .orderBy('target');
    expect(audit.map(a => [a.target, a.reason])).toEqual([
      ['lazy.idle@example.com', 'UNUSED'],
      ['short.user@example.com', 'EXPIRED'],
    ]);
  });

  it('keeps an idle admin reservation but still removes it at expiry', async () => {
    const s = await setup();
    await s.grant('kept.idle@example.com', 8, 30, { admin_reserved: true });
    await s.grant('ended.idle@example.com', 31, 30, { admin_reserved: true });
    expect(await s.job(ctx)).toEqual({ expired: 1, unused: 0, failed: 0 });
    expect(await s.active('kept.idle@example.com')).toMatchObject({
      ended_at: null,
    });
  });

  it.each([
    ['reserved by an administrator', { admin_reserved: true }],
    ['moved to another order', { migrated_at: now }],
  ])(
    'keeps an idle license %s while Google was read',
    async (_what, change) => {
      const s = await setup();
      const id = await s.grant('lazy.idle@example.com', 8, 30);
      const read = s.procurement.enumerateLicensedUsers.bind(s.procurement);
      jest
        .spyOn(s.procurement, 'enumerateLicensedUsers')
        .mockImplementation(async (order, origin) => {
          await db.knex('license_assignments').where({ id }).update(change);
          return read(order, origin);
        });
      expect(await s.job(ctx)).toEqual({ expired: 0, unused: 0, failed: 0 });
      expect(await s.licensed()).toEqual(['lazy.idle@example.com']);
    },
  );

  it('counts the idle days from the order switch, not the first assignment', async () => {
    const s = await setup();
    await s.grant('moved.idle@example.com', 20, 90, { migrated_at: ago(2) });
    expect(await s.job(ctx)).toEqual({ expired: 0, unused: 0, failed: 0 });
  });

  it('leaves the license active when Google refuses the removal, retried next run', async () => {
    const s = await setup();
    await s.grant('lazy.idle@example.com', 8, 30);
    jest
      .spyOn(s.procurement, 'unassign')
      .mockRejectedValueOnce(
        new ProcurementError('licensePool.unassign', 'HTTP_5XX', 503),
      );
    expect(await s.job(ctx)).toEqual({ expired: 0, unused: 0, failed: 1 });
    expect(await s.active('lazy.idle@example.com')).toMatchObject({
      ended_at: null,
    });
    expect(s.freed).not.toHaveBeenCalled();
    expect(await s.job(ctx)).toEqual({ expired: 0, unused: 1, failed: 0 });
  });

  // Coordinator defect class 1: above the ceiling the run reclaims nothing for inactivity and says so.
  it('reclaims no idle license when more than the ceiling would go, still removes the expired', async () => {
    const s = await setup();
    await s.grant('active.user@example.com', 8, 30);
    await s.grant('lazy.idle@example.com', 8, 30);
    await s.grant('lazy2.idle@example.com', 8, 30);
    await s.grant('short.user@example.com', 8, 7);
    const summary = await s.job(ctx);
    expect(summary).toEqual({
      expired: 1,
      unused: 0,
      failed: 0,
      reclaimAborted: { due: 2, ceiling: 1 },
    });
    expect(await s.active('lazy.idle@example.com')).toMatchObject({
      ended_at: null,
    });
  });

  // Coordinator defect class 2: the end of an assignment commits with its audit row, or not at all.
  it('does not end the assignment when its audit row cannot be written', async () => {
    const s = await setup();
    await s.grant('lazy.idle@example.com', 8, 30);
    await failAuditOf(db.knex, 'license.remove');
    await expect(s.job(ctx)).rejects.toThrow(/audit unavailable/);
    expect(await s.active('lazy.idle@example.com')).toMatchObject({
      ended_at: null,
    });
  });

  it('removes nothing in shadow mode and reports what it skipped', async () => {
    const s = await setup({ shadowMode: true });
    await s.grant('lazy.idle@example.com', 8, 30);
    await s.grant('short.user@example.com', 8, 7);
    expect(await s.job(ctx)).toEqual({
      expired: 0,
      unused: 0,
      failed: 0,
      shadowSkipped: 2,
    });
    expect(await s.licensed()).toHaveLength(2);
    expect(await s.active('lazy.idle@example.com')).toMatchObject({
      ended_at: null,
    });
    expect(s.freed).not.toHaveBeenCalled();
    const skipped = await db
      .knex('gca_audit_log')
      .where({ action: 'license.unassign', dry_run: true });
    expect(skipped.length).toBeGreaterThan(0);
  });

  it('does nothing before the first subscription refresh', async () => {
    const s = await setup({ current: false });
    expect(await s.job(ctx)).toEqual({ skipped: 'no current subscription' });
  });

  // Issue #25, spec §7.4 (the oracle sends no reminder nor idle warning: internal/service/purge.go:22-97).
  describe('notices', () => {
    it('tells the removed users why, with the unused days', async () => {
      const s = await setup({ notices: true });
      await s.grant('lazy.idle@example.com', 8, 30);
      await s.grant('short.user@example.com', 8, 7);
      expect(await s.job(ctx)).toMatchObject({ expired: 1, unused: 1 });
      const j = await s.journal();
      expect(
        j
          .filter(n => n.event_type.startsWith('removed'))
          .map(n => [n.event_type, n.recipient, n.status]),
      ).toEqual([
        ['removedExpired', 'short.user@example.com', 'SENT'],
        ['removedUnused', 'lazy.idle@example.com', 'SENT'],
      ]);
      expect(
        j.find(n => n.event_type === 'removedUnused')?.body_text,
      ).toContain('not used for the last 7 days');
    });

    it('sends each expiry reminder once, then the next one inside its own window', async () => {
      let clock = now;
      const s = await setup({ notices: true, clock: () => clock });
      // Used today, ends in 59 days: no reminder yet; 30 days later it enters the 30-day window.
      await s.grant('busy.user@example.com', 1, 60);
      expect(await s.job(ctx)).not.toHaveProperty('reminders');
      clock = new Date(now.getTime() + 30 * DAY);
      expect(await s.job(ctx)).toMatchObject({ reminders: 1 });
      expect(await s.job(ctx)).not.toHaveProperty('reminders');
      clock = new Date(now.getTime() + 53 * DAY);
      expect(await s.job(ctx)).toMatchObject({ reminders: 1 });
      const reminders = (await s.journal()).filter(
        n => n.event_type === 'expiryReminder',
      );
      expect(reminders).toHaveLength(2);
      expect(reminders[1].body_text).toContain(
        'Your license ends on 2030-05-08.',
      );
    });

    // Issue #49 (review LOT-002 round 2): probe of the review. A 3-month license gets its 30-day reminder, is renewed
    // with 7d at 20 days left (27 days left): the 30-day reminder is not sent again, the 7-day one comes in its window.
    it('does not repeat a reminder after a renewal that keeps the license inside its window', async () => {
      let clock = now;
      const s = await setup({ notices: true, clock: () => clock });
      const id = await s.grant('busy.user@example.com', 60, 90);
      expect(await s.job(ctx)).toMatchObject({ reminders: 1 });
      clock = new Date(now.getTime() + 10 * DAY);
      const from = new Date(now.getTime() + 30 * DAY);
      const to = new Date(now.getTime() + 37 * DAY);
      await db
        .knex('license_assignments')
        .where({ id })
        .update({ expires_at: to });
      // The row `RequestService.renew` appends (requests.ts), at the time of the renewal.
      await db.knex('gca_audit_log').insert({
        occurred_at: clock,
        actor: 'busy.user@example.com',
        action: 'license.renew',
        target: 'busy.user@example.com',
        dry_run: false,
        details_json: {
          assignmentId: id,
          from: from.toISOString(),
          to: to.toISOString(),
          duration: '7d',
        },
      });
      expect(await s.job(ctx)).not.toHaveProperty('reminders');
      clock = new Date(now.getTime() + 15 * DAY);
      expect(await s.job(ctx)).not.toHaveProperty('reminders');
      clock = new Date(now.getTime() + 30 * DAY);
      expect(await s.job(ctx)).toMatchObject({ reminders: 1 });
      const reminders = (await s.journal()).filter(
        n => n.event_type === 'expiryReminder',
      );
      expect(reminders).toHaveLength(2);
      expect(reminders[1].body_text).toContain(
        'Your license ends on 2030-04-16.',
      );
    });

    // Review of #137: an approved renewal moves the end too; its audit row is the one of the approval.
    it('does not repeat a reminder after an approved renewal that keeps the license inside its window', async () => {
      let clock = now;
      const s = await setup({ notices: true, clock: () => clock });
      const id = await s.grant('busy.user@example.com', 60, 90);
      expect(await s.job(ctx)).toMatchObject({ reminders: 1 });
      clock = new Date(now.getTime() + 10 * DAY);
      const from = new Date(now.getTime() + 30 * DAY);
      const to = new Date(now.getTime() + 37 * DAY);
      await db
        .knex('license_assignments')
        .where({ id })
        .update({ expires_at: to });
      // The row `ApprovalsService.extend` appends (approvals.ts).
      await db.knex('gca_audit_log').insert({
        occurred_at: clock,
        actor: 'admin@example.com',
        action: 'request.approve',
        target: 'busy.user@example.com',
        dry_run: false,
        details_json: {
          requestId: 1,
          renewal: {
            assignmentId: id,
            from: from.toISOString(),
            to: to.toISOString(),
          },
        },
      });
      expect(await s.job(ctx)).not.toHaveProperty('reminders');
    });

    // Issue #51, decision notifications.unreachable-recipient: a live notice nobody could receive is not counted as
    // told (tried again at the next run), and the removal keeps its schedule.
    it('tries an unreachable reminder again at the next run, and still removes on schedule', async () => {
      let clock = new Date(now.getTime() + 30 * DAY);
      const s = await setup({ notices: true, clock: () => clock });
      const nobody = { skipped: 'no reachable recipient', unreachable: true };
      (s.send as jest.Mock).mockResolvedValue(nobody);
      // Used today, ends in 59 days: 30 days later it enters the 30-day window; nobody can be reached.
      await s.grant('busy.user@example.com', 1, 60);
      expect(await s.job(ctx)).toMatchObject({ reminders: 1, unreachable: 1 });
      expect(await s.job(ctx)).toMatchObject({ reminders: 1, unreachable: 1 });
      (s.send as jest.Mock).mockResolvedValue(undefined);
      expect(await s.job(ctx)).toMatchObject({ reminders: 1 });
      expect(await s.job(ctx)).not.toHaveProperty('reminders');
      expect(
        (await s.journal())
          .filter(n => n.event_type === 'expiryReminder')
          .map(n => n.status),
      ).toEqual(['UNREACHABLE', 'UNREACHABLE', 'SENT']);
      // At expiry the license goes, reachable or not.
      (s.send as jest.Mock).mockResolvedValue(nobody);
      clock = new Date(now.getTime() + 60 * DAY);
      expect(await s.job(ctx)).toMatchObject({ expired: 1, unreachable: 1 });
      expect(await s.licensed()).toEqual([]);
      expect(
        (await s.journal())
          .filter(n => n.event_type === 'removedExpired')
          .map(n => n.status),
      ).toEqual(['UNREACHABLE']);
    });

    it('counts an unreachable idle warning, and tries it again at the next run', async () => {
      const s = await setup({ notices: true });
      (s.send as jest.Mock).mockResolvedValue({
        skipped: 'no reachable recipient',
        unreachable: true,
      });
      // Assigned 6 days ago, for 90 days, never used (`.idle`): warned, nobody reached.
      await s.grant('quiet.idle@example.com', 6, 90);
      expect(await s.job(ctx)).toMatchObject({
        idleWarnings: 1,
        unreachable: 1,
      });
      expect(await s.job(ctx)).toMatchObject({
        idleWarnings: 1,
        unreachable: 1,
      });
    });

    // Review LOT-002 finding 3: probe of the review, a new 1M license and one purge run.
    it('sends no reminder to a license whose window was already open at assignment', async () => {
      let clock = now;
      const s = await setup({ notices: true, clock: () => clock });
      // Used licenses granted an hour ago for 30 days (1M) and for 7 days.
      await s.grant('busy.user@example.com', 1 / 24, 30);
      await s.grant('busy.week@example.com', 1 / 24, 7);
      expect(await s.job(ctx)).not.toHaveProperty('reminders');
      // 24 days later the 1M license enters the 7-day window, opened after its assignment.
      clock = new Date(now.getTime() + 24 * DAY);
      expect(await s.job(ctx)).toMatchObject({ reminders: 1 });
      expect(
        (await s.journal())
          .filter(n => n.event_type === 'expiryReminder')
          .map(n => n.recipient),
      ).toEqual(['busy.user@example.com']);
    });

    it('warns an idle holder once per idle period with the removal date, never an admin reservation', async () => {
      const s = await setup({ notices: true });
      // Assigned 6 days ago, for 90 days, never used (`.idle`).
      await s.grant('quiet.idle@example.com', 6, 90);
      await s.grant('kept.idle@example.com', 6, 90, { admin_reserved: true });
      expect(await s.job(ctx)).toMatchObject({ idleWarnings: 1 });
      expect(await s.job(ctx)).not.toHaveProperty('idleWarnings');
      const warnings = (await s.journal()).filter(
        n => n.event_type === 'idleWarning',
      );
      expect(warnings.map(w => w.recipient)).toEqual([
        'quiet.idle@example.com',
      ]);
      expect(warnings[0].body_text).toContain('removed on 2030-03-11');
    });

    it('journals the notices as skipped in shadow mode, still once', async () => {
      const s = await setup({ notices: true, shadowMode: true });
      await s.grant('quiet.idle@example.com', 6, 90);
      await s.job(ctx);
      await s.job(ctx);
      expect(s.send).not.toHaveBeenCalled();
      expect((await s.journal()).map(n => [n.event_type, n.status])).toEqual([
        ['idleWarning', 'SHADOW_SKIPPED'],
      ]);
    });

    // Review LOT-002 finding 5: in shadow mode an expired license was journalled removedExpired, and audited, at every
    // hourly run. It is reported once per license and reason; the summary still counts it.
    it('reports a removal skipped by shadow mode once per license, and still counts it', async () => {
      let clock = now;
      const s = await setup({
        notices: true,
        shadowMode: true,
        clock: () => clock,
      });
      await s.grant('short.user@example.com', 8, 7);
      for (let i = 0; i < 3; i++) {
        clock = new Date(now.getTime() + i * 60 * 60 * 1000);
        expect(await s.job(ctx)).toMatchObject({
          expired: 0,
          shadowSkipped: 1,
        });
      }
      expect(
        (await s.journal()).map(n => [n.event_type, n.recipient, n.status]),
      ).toEqual([
        ['removedExpired', 'short.user@example.com', 'SHADOW_SKIPPED'],
      ]);
      expect(
        await db
          .knex('gca_audit_log')
          .where({ action: 'license.unassign', dry_run: true })
          .count({ n: '*' }),
      ).toEqual([{ n: '1' }]);
      // Two days later the user holds a new license, already past its end: a new removal to report.
      clock = new Date(now.getTime() + 2 * DAY);
      await db
        .knex('license_assignments')
        .where({ user_email: 'short.user@example.com' })
        .update({
          assigned_at: new Date(clock.getTime() - DAY),
          expires_at: new Date(clock.getTime() - 1000),
        });
      await s.job(ctx);
      expect(
        (await s.journal()).filter(n => n.event_type === 'removedExpired'),
      ).toHaveLength(2);
    });

    it('sends no notice for a license due for removal that was not removed', async () => {
      const s = await setup({ notices: true });
      await s.grant('lazy.idle@example.com', 8, 30);
      jest
        .spyOn(s.procurement, 'unassign')
        .mockRejectedValueOnce(
          new ProcurementError('licensePool.unassign', 'HTTP_5XX', 503),
        );
      expect(await s.job(ctx)).toMatchObject({ failed: 1 });
      expect(await s.journal()).toEqual([]);
    });
  });
});
