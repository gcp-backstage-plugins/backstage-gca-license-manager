import { mockServices } from '@backstage/backend-test-utils';
import { readGcaConfig } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
  allowSimulatedCode,
} from '../__testUtils__/testDatabase';
import { applyMigrations } from '../database/migrations';
import { extensionsWithDirectory } from '../__testUtils__/extensions';
import { ProcurementError } from '../procurement/client';
import { createGcaServices, seedSimulation } from '../wiring';
import { createBufferRetryJob } from './bufferRetry';
import { createQueueJob } from './queue';

const ctx = { trigger: 'SCHEDULER' as const, runId: 1 } as any;
const body = { trainingAck: false, duration: '1M', answers: {} };

// Issue #22; oracle: internal/service/jobs.go:17-147, internal/service/notify.go:298-320 at 1cb8855
describeWithDatabase(
  'queue and buffer-retry jobs (PostgreSQL 16 + simulators)',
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
      opts: { seats?: number; shadowMode?: boolean; maxAttempts?: number } = {},
    ) {
      const { config } = readGcaConfig(
        {
          shadowMode: false,
          gcp: { simulatedSeats: opts.seats ?? 1 },
          policy: { bufferMaxAttempts: opts.maxAttempts ?? 30 },
        },
        { production: false },
      );
      const send = jest.fn(async () => ({ status: 'sent' as const }));
      const s = createGcaServices({
        knex: db.knex,
        config,
        extensions: extensionsWithDirectory(),
        gcpCore: {
          auth: { getAccessToken: async () => 't' } as any,
          clients: {
            cloudIdentityGroups: createSimulatedCloudIdentityGroupsClient({}),
          } as any,
          directory: {} as any,
          notifications: { id: 'test', send } as any,
        },
        logger: mockServices.logger.mock(),
      });
      await seedSimulation(db.knex, config, s.procurement);
      await allowSimulatedCode(db.knex);
      const [order] = await s.procurement.listOrders('JOB');
      const shadow = opts.shadowMode ?? false;
      const queue = createQueueJob({
        knex: db.knex,
        fulfilment: s.fulfilment,
        requests: s.requests,
        shadowMode: shadow,
      });
      const onProgress = jest.fn();
      const buffer = createBufferRetryJob({
        knex: db.knex,
        fulfilment: s.fulfilment,
        requests: s.requests,
        logger: mockServices.logger.mock(),
        shadowMode: shadow,
        onProgress,
      });
      const ask = async (email: string) => {
        const r = await s.requests.directoryCheck(email, body);
        return s.requests.submit(email, r.requestId);
      };
      const status = async (email: string) =>
        (await db.knex('license_requests').where({ user_email: email }).first())
          .status;
      const free = async (email: string) => {
        await s.procurement.unassign(order.name, [email], 'JOB');
        await db
          .knex('license_assignments')
          .where({ user_email: email })
          .update({ ended_at: new Date(), end_reason: 'UNUSED' });
      };
      return { s, queue, buffer, ask, status, free, send, onProgress };
    }

    it('serves the head of the waiting list when a seat is free, and notifies', async () => {
      const t = await setup();
      expect((await t.ask('first.user@example.com')).outcome).toBe('ASSIGNED');
      expect((await t.ask('second.user@example.com')).outcome).toBe('QUEUED');
      expect((await t.ask('third.user@example.com')).outcome).toBe('QUEUED');
      expect(await t.queue(ctx)).toEqual({
        served: 0,
        buffered: 0,
        failed: 0,
        refused: 0,
        cancelled: 0,
        waiting: 2,
      });
      await t.free('first.user@example.com');
      expect(await t.queue(ctx)).toMatchObject({ served: 1, waiting: 1 });
      expect(await t.status('second.user@example.com')).toBe('ASSIGNED');
      expect(await t.status('third.user@example.com')).toBe('QUEUED');
      expect(
        t.send.mock.calls.map((c: any[]) => [c[0].to[0], c[0].topic]),
      ).toContainEqual(['second.user@example.com', 'gca.licenseAssigned']);
    });

    it('drops a waiting entry whose request was closed meanwhile', async () => {
      const t = await setup();
      await t.ask('first.user@example.com');
      await t.ask('second.user@example.com');
      await db
        .knex('license_requests')
        .where({ user_email: 'second.user@example.com' })
        .update({ status: 'ABANDONED' });
      expect(await t.queue(ctx)).toMatchObject({ served: 0, cancelled: 1 });
    });

    it('keeps the waiting list as it is in shadow mode', async () => {
      const t = await setup({ shadowMode: true });
      await t.ask('first.user@example.com');
      await t.ask('second.user@example.com');
      await t.free('first.user@example.com');
      expect(await t.queue(ctx)).toEqual({
        served: 0,
        waiting: 1,
        shadowKept: true,
      });
      expect(await t.status('second.user@example.com')).toBe('QUEUED');
    });

    it('retries a buffered request: its kept seat is assigned on the next run', async () => {
      const t = await setup();
      jest
        .spyOn(t.s.procurement, 'assign')
        .mockRejectedValueOnce(
          new ProcurementError('licensePool.assign', 'TIMEOUT'),
        );
      expect((await t.ask('jane.doe@example.com')).outcome).toBe('BUFFERED');
      expect(await t.buffer(ctx)).toEqual({
        entries: 1,
        ASSIGNED: 1,
        emailsResent: 0,
      });
      expect(await t.status('jane.doe@example.com')).toBe('ASSIGNED');
      expect(t.onProgress).toHaveBeenCalledTimes(1);
    });

    it('ends the request FAILED after the maximum attempts, releasing the seat', async () => {
      const t = await setup({ maxAttempts: 2 });
      jest
        .spyOn(t.s.procurement, 'assign')
        .mockRejectedValue(
          new ProcurementError('licensePool.assign', 'TIMEOUT'),
        );
      expect((await t.ask('jane.doe@example.com')).outcome).toBe('BUFFERED');
      // The first failure is not a retry: two retries reach the maximum of 2.
      expect(await t.buffer(ctx)).toMatchObject({ entries: 1, BUFFERED: 1 });
      expect(await t.buffer(ctx)).toMatchObject({ entries: 1, FAILED: 1 });
      expect(await t.status('jane.doe@example.com')).toBe('FAILED');
      const [current] = await db
        .knex('subscriptions')
        .where({ is_current: true });
      expect(await t.s.fulfilment.effectiveAvailableSeats(current.id)).toBe(1);
    });

    // Review LOT-002 finding 1: the user hears once that the request is buffered, once that it is queued
    // (oracle: internal/service/notify.go:176-191, fulfil.go:233,285 newlyBuffered / newlyQueued at 1cb8855).
    it('sends the buffered e-mail once, however many retries keep the request buffered', async () => {
      const t = await setup();
      jest
        .spyOn(t.s.procurement, 'assign')
        .mockRejectedValue(
          new ProcurementError('licensePool.assign', 'TIMEOUT'),
        );
      expect((await t.ask('jane.doe@example.com')).outcome).toBe('BUFFERED');
      for (let i = 0; i < 3; i++)
        expect(await t.buffer(ctx)).toMatchObject({ BUFFERED: 1 });
      const topics = t.send.mock.calls.map((c: any[]) => c[0].topic);
      expect(topics.filter(x => x === 'gca.buffered')).toHaveLength(1);
    });

    it('sends the queued e-mail once when a buffered request reaches the waiting list, and the buffered one once', async () => {
      const t = await setup();
      expect((await t.ask('first.user@example.com')).outcome).toBe('ASSIGNED');
      expect((await t.ask('second.user@example.com')).outcome).toBe('QUEUED');
      await t.free('first.user@example.com');
      // The queue serves the second user, Google times out: newly buffered after having been queued.
      const assign = jest
        .spyOn(t.s.procurement, 'assign')
        .mockRejectedValue(
          new ProcurementError('licensePool.assign', 'TIMEOUT'),
        );
      expect(await t.queue(ctx)).toMatchObject({ buffered: 1 });
      expect(await t.buffer(ctx)).toMatchObject({ BUFFERED: 1 });
      assign.mockRestore();
      const second = (c: any[]) => c[0].to[0] === 'second.user@example.com';
      const topics = () =>
        t.send.mock.calls.filter(second).map((c: any[]) => c[0].topic);
      expect(topics()).toEqual(['gca.queued', 'gca.buffered']);
    });

    it('keeps every entry in shadow mode', async () => {
      const t = await setup();
      jest
        .spyOn(t.s.procurement, 'assign')
        .mockRejectedValueOnce(
          new ProcurementError('licensePool.assign', 'TIMEOUT'),
        );
      await t.ask('jane.doe@example.com');
      const shadowJob = createBufferRetryJob({
        knex: db.knex,
        fulfilment: t.s.fulfilment,
        requests: t.s.requests,
        logger: mockServices.logger.mock(),
        shadowMode: true,
      });
      expect(await shadowJob(ctx)).toEqual({
        entries: 1,
        shadowKept: 1,
        emailsResent: 0,
      });
      expect(await t.status('jane.doe@example.com')).toBe('BUFFERED');
    });

    it('re-sends a confirmation e-mail that failed', async () => {
      const t = await setup();
      t.send.mockResolvedValueOnce({
        status: 'failed',
        error: 'smtp down',
      } as any);
      expect((await t.ask('jane.doe@example.com')).outcome).toBe('ASSIGNED');
      expect(
        (await db.knex('license_requests').first('email_at')).email_at,
      ).toBeNull();
      expect(await t.buffer(ctx)).toEqual({ entries: 0, emailsResent: 1 });
      expect(
        (await db.knex('license_requests').first('email_at')).email_at,
      ).not.toBeNull();
      expect(await t.buffer(ctx)).toEqual({ entries: 0, emailsResent: 0 });
    });

    // Issue #51, decision notifications.unreachable-confirmation: an UNREACHABLE confirmation is not the e-mail step
    // done; it is tried again at the next pass and the administrators are alerted (through the wired audit log).
    it('re-sends a confirmation nobody could receive, alerting the administrators once', async () => {
      const t = await setup();
      const nobody = {
        status: 'skipped',
        provider: 'test',
        reason: 'no-recipient',
      } as any;
      t.send.mockResolvedValueOnce(nobody).mockResolvedValueOnce(nobody);
      expect((await t.ask('jane.doe@example.com')).outcome).toBe('ASSIGNED');
      const emailAt = async () =>
        (await db.knex('license_requests').first('email_at')).email_at;
      expect(await emailAt()).toBeNull();
      expect(await t.buffer(ctx)).toEqual({ entries: 0, emailsResent: 0 });
      expect(await emailAt()).toBeNull();
      expect(
        await db
          .knex('gca_audit_log')
          .where({ action: 'notification.unreachable' })
          .pluck('target'),
      ).toEqual(['jane.doe@example.com']);
      expect(await t.buffer(ctx)).toEqual({ entries: 0, emailsResent: 1 });
      expect(await emailAt()).not.toBeNull();
    });
  },
);
