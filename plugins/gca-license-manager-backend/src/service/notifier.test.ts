import { mockServices } from '@backstage/backend-test-utils';
import { GCA_EVENTS } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { NotificationResult } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  createDatabaseAuditLog,
  createSimulatedNotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from '../__testUtils__/testDatabase';
import { applyMigrations } from '../database/migrations';
import { Notifier, sendThroughExtension, sendThroughGcpCore } from './notifier';

const at = new Date('2030-03-10T09:00:00Z');
const allOn = Object.fromEntries(GCA_EVENTS.map(e => [e, true])) as Record<
  (typeof GCA_EVENTS)[number],
  boolean
>;

// Issue #25; oracle: internal/service/notify.go:132-167
describeWithDatabase('Notifier (PostgreSQL 16)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
    await applyMigrations(db.knex);
  });
  afterEach(async () => {
    await db.drop();
  });
  const journal = () =>
    db
      .knex('notifications')
      .orderBy('id')
      .select('event_type', 'recipient', 'status', 'error', 'request_id');

  it('sends through gcp-core, journals SENT with the user guide footer', async () => {
    const outbox = createSimulatedNotificationProvider();
    const n = new Notifier({
      knex: db.knex,
      send: sendThroughGcpCore(outbox),
      logger: mockServices.logger.mock(),
      shadowMode: false,
      events: allOn,
      links: { userGuide: 'https://docs.portal.test/g' },
    });
    expect(
      await n.notify(
        'queued',
        { email: 'a@example.com', at, queuePosition: 2 },
        7,
      ),
    ).toBe('SENT');
    expect(outbox.outbox[0]).toMatchObject({
      to: ['a@example.com'],
      topic: 'gca.queued',
    });
    expect(outbox.outbox[0].text).toContain(
      'User guide: https://docs.portal.test/g',
    );
    expect(await journal()).toEqual([
      {
        event_type: 'queued',
        recipient: 'a@example.com',
        status: 'SENT',
        error: null,
        request_id: '7',
      },
    ]);
  });

  // gcp-core pin 11f268d: a provider that sends nothing (gcp-core shadow mode, log mode) answers `skipped`. It is not a
  // delivery: journalled SHADOW_SKIPPED with the reason, never SENT, never retried. Without a reason (a gcp-core
  // before #44) a "no reachable recipient" skip reads the same; with it, it is UNREACHABLE (below).
  it('journals a gcp-core `skipped` answer SHADOW_SKIPPED, not SENT', async () => {
    const logger = mockServices.logger.mock();
    const n = new Notifier({
      knex: db.knex,
      send: sendThroughGcpCore({
        id: 'log',
        send: async () => ({ status: 'skipped', provider: 'log' }),
      }),
      logger,
      shadowMode: false,
      events: allOn,
      links: { userGuide: '' },
    });
    expect(await n.notify('queued', { email: 'a@example.com', at })).toBe(
      'SHADOW_SKIPPED',
    );
    expect((await journal())[0]).toMatchObject({
      status: 'SHADOW_SKIPPED',
      error: 'not sent: skipped by the notification provider log',
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  // Issue #51, decision notifications.unreachable-recipient; gcp-core#44 gives the reason of a `skipped` answer.
  describe('the reason of a gcp-core skip', () => {
    const skippedBy = (reason?: NotificationResult['reason']) =>
      sendThroughGcpCore({
        id: 'smtp',
        send: async () => ({
          status: 'skipped',
          provider: 'smtp',
          ...(reason ? { reason } : {}),
        }),
      });
    const build = (
      send: ReturnType<typeof sendThroughGcpCore>,
      logger = mockServices.logger.mock(),
    ) =>
      new Notifier({
        knex: db.knex,
        send,
        logger,
        shadowMode: false,
        events: allOn,
        links: { userGuide: '' },
        audit: createDatabaseAuditLog({
          knex: db.knex,
          table: 'gca_audit_log',
        }),
      });
    const alerts = () =>
      db
        .knex('gca_audit_log')
        .where({ action: 'notification.unreachable' })
        .select('actor', 'target', 'dry_run', 'details_json');

    it('journals "no reachable recipient" UNREACHABLE, not SHADOW_SKIPPED, and alerts the administrators', async () => {
      const logger = mockServices.logger.mock();
      const n = build(skippedBy('no-recipient'), logger);
      expect(
        await n.notify('expiryReminder', { email: 'a@example.com', at }),
      ).toBe('UNREACHABLE');
      expect((await journal())[0]).toMatchObject({
        status: 'UNREACHABLE',
        error:
          'not delivered: no reachable recipient (notification provider smtp); administrators alerted',
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/expiryReminder.*no reachable recipient/),
      );
      expect(await alerts()).toEqual([
        {
          actor: 'system:notifier',
          target: 'a@example.com',
          dry_run: false,
          details_json: expect.objectContaining({ event: 'expiryReminder' }),
        },
      ]);
    });

    it('alerts once per unreachable streak of a recipient and event, again after a notice got through', async () => {
      let reason: NotificationResult['reason'] = 'no-recipient';
      const n = build(
        sendThroughGcpCore({
          id: 'smtp',
          send: async () =>
            reason
              ? { status: 'skipped', provider: 'smtp', reason }
              : { status: 'sent', provider: 'smtp' },
        }),
      );
      const v = { email: 'a@example.com', at };
      await n.notify('idleWarning', v);
      await n.notify('idleWarning', v);
      await n.notify('expiryReminder', v);
      expect(await alerts()).toHaveLength(2);
      reason = undefined;
      await n.notify('idleWarning', v);
      reason = 'no-recipient';
      await n.notify('idleWarning', v);
      expect(await alerts()).toHaveLength(3);
      expect((await journal()).map(j => j.status)).toEqual([
        'UNREACHABLE',
        'UNREACHABLE',
        'UNREACHABLE',
        'SENT',
        'UNREACHABLE',
      ]);
    });

    it.each([['shadow' as const], ['log-only' as const], [undefined]])(
      'keeps SHADOW_SKIPPED for reason %s (an older gcp-core gives none), without an alert',
      async reason => {
        const logger = mockServices.logger.mock();
        const n = build(skippedBy(reason), logger);
        expect(await n.notify('queued', { email: 'a@example.com', at })).toBe(
          'SHADOW_SKIPPED',
        );
        expect(await alerts()).toEqual([]);
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it('alerts at the next attempt when the first alert could not be audited', async () => {
      const real = createDatabaseAuditLog({
        knex: db.knex,
        table: 'gca_audit_log',
      });
      let down = true;
      const n = new Notifier({
        knex: db.knex,
        send: skippedBy('no-recipient'),
        logger: mockServices.logger.mock(),
        shadowMode: false,
        events: allOn,
        links: { userGuide: '' },
        audit: {
          append: async e =>
            down ? Promise.reject(new Error('db down')) : real.append(e),
        },
      });
      const v = { email: 'a@example.com', at };
      await n.notify('expiryReminder', v);
      expect(await alerts()).toHaveLength(0);
      down = false;
      await n.notify('expiryReminder', v);
      await n.notify('expiryReminder', v);
      expect(await alerts()).toHaveLength(1);
    });

    it('still journals UNREACHABLE when the alert cannot be audited, and does not throw', async () => {
      const logger = mockServices.logger.mock();
      const n = new Notifier({
        knex: db.knex,
        send: skippedBy('no-recipient'),
        logger,
        shadowMode: false,
        events: allOn,
        links: { userGuide: '' },
        audit: { append: async () => Promise.reject(new Error('db down')) },
      });
      expect(
        await n.notify('expiryReminder', { email: 'a@example.com', at }),
      ).toBe('UNREACHABLE');
      expect((await journal())[0].status).toBe('UNREACHABLE');
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringMatching(/alert not audited/),
      );
    });
  });

  it('journals a provider error FAILED and does not throw', async () => {
    const n = new Notifier({
      knex: db.knex,
      send: sendThroughExtension({
        id: 'x',
        send: async () => {
          throw new Error('smtp down');
        },
      }),
      logger: mockServices.logger.mock(),
      shadowMode: false,
      events: allOn,
      links: { userGuide: '' },
    });
    expect(
      await n.notify('licenseAssigned', { email: 'a@example.com', at }),
    ).toBe('FAILED');
    expect((await journal())[0]).toMatchObject({
      status: 'FAILED',
      error: 'smtp down',
    });
  });

  it('logs the class of a delivery failure and the request, never the text of the provider', async () => {
    const logger = mockServices.logger.mock();
    const n = new Notifier({
      knex: db.knex,
      send: sendThroughExtension({
        id: 'x',
        send: async () => {
          throw new TypeError('550 rejected <a@example.com>');
        },
      }),
      logger,
      shadowMode: false,
      events: allOn,
      links: { userGuide: '' },
    });
    await n.notify('licenseAssigned', { email: 'a@example.com', at }, 42);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('@');
    expect(logger.warn).toHaveBeenCalledWith(
      'notification licenseAssigned not delivered (request 42): TypeError',
    );
  });

  it('sends nothing for a disabled event or in shadow mode, and says so', async () => {
    const send = jest.fn(async () => undefined);
    const off = new Notifier({
      knex: db.knex,
      send,
      logger: mockServices.logger.mock(),
      shadowMode: false,
      events: { ...allOn, queued: false },
      links: { userGuide: '' },
    });
    expect(await off.notify('queued', { email: 'a@example.com', at })).toBe(
      'DISABLED',
    );
    const shadow = new Notifier({
      knex: db.knex,
      send,
      logger: mockServices.logger.mock(),
      shadowMode: true,
      events: allOn,
      links: { userGuide: '' },
    });
    expect(await shadow.notify('queued', { email: 'a@example.com', at })).toBe(
      'SHADOW_SKIPPED',
    );
    expect(send).not.toHaveBeenCalled();
    expect((await journal()).map(j => j.status)).toEqual([
      'DISABLED',
      'SHADOW_SKIPPED',
    ]);
  });
});
