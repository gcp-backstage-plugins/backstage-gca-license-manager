import { mockServices } from '@backstage/backend-test-utils';
import {
  AuditLog,
  createDatabaseAuditLog,
  createSimulatedCloudIdentityGroupsClient,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from '../__testUtils__/testDatabase';
import { applyMigrations } from '../database/migrations';
import { PoolLockTimeoutError } from './pool';
import { holdPoolLock, waitForLockWaiters } from '../__testUtils__/poolBarrier';
import { ProcurementError } from '../procurement/client';
import { SimulatedProcurement } from '../procurement/simulator';
import {
  createGroupsCredentials,
  createSimulatedCredentials,
} from './credentials';
import {
  FulfilmentService,
  RequestClaimError,
  SHADOW_FAILURE_MESSAGE,
  UncheckedRequestError,
} from './fulfilment';

const now = new Date('2030-03-10T09:00:00Z');
const GROUP = 'gca-users@example.com';
const DAY = 24 * 60 * 60 * 1000;

// Behavioural oracle: internal/service/fulfil.go:47-362 and internal/service/service_test.go:42-300 at 1cb8855
describeWithDatabase('FulfilmentService (PostgreSQL 16 + simulators)', () => {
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
      current?: boolean;
      credentials?: 'groups' | 'simulated';
      audit?: AuditLog;
      lockWaitMs?: number;
    } = {},
  ) {
    const procurement = new SimulatedProcurement({
      billingAccountId: 'AAAAAA-BBBBBB-CCCCCC',
      seats: opts.seats ?? 2,
      now: () => now,
    });
    const [order] = await procurement.listOrders('JOB');
    if (opts.current !== false) {
      await db.knex('subscriptions').insert({
        id: order.name,
        state: 'ACTIVE',
        is_current: true,
        seats_total: opts.seats ?? 2,
      });
    }
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const service = new FulfilmentService({
      knex: db.knex,
      procurement,
      credentials:
        opts.credentials === 'simulated'
          ? createSimulatedCredentials()
          : createGroupsCredentials(groups, [GROUP]),
      audit:
        opts.audit ??
        createDatabaseAuditLog({ knex: db.knex, table: 'gca_audit_log' }),
      logger: mockServices.logger.mock(),
      shadowMode: opts.shadowMode ?? false,
      durations: [{ code: '1M', days: 30 }],
      bufferMaxAttempts: 3,
      now: () => now,
      lockWaitMs: opts.lockWaitMs ?? 200,
    });
    const draft = async (email: string) => {
      const [{ id }] = await db
        .knex('license_requests')
        .insert({
          user_email: email,
          status: 'DRAFT',
          duration_code: '1M',
          dir_outcome: 'OK',
          dir_provider: 'test',
        })
        .returning('id');
      return Number(id);
    };
    const request = (id: number) =>
      db.knex('license_requests').where({ id }).first();
    return { service, procurement, order, groups, draft, request };
  }

  it('assigns a seat: credentials, Google license, assignment with its expiry, request ASSIGNED', async () => {
    const { service, procurement, order, groups, draft, request } =
      await setup();
    const id = await draft('jane.doe@example.com');
    const res = await service.submit(id, { actor: 'jane.doe@example.com' });
    expect(res.outcome).toBe('ASSIGNED');
    expect(await groups.isMember(GROUP, 'jane.doe@example.com')).toBe(true);
    expect(
      (await procurement.enumerateLicensedUsers(order.name, 'JOB')).map(
        u => u.email,
      ),
    ).toEqual(['jane.doe@example.com']);
    const a = await db
      .knex('license_assignments')
      .where({ user_email: 'jane.doe@example.com' })
      .first();
    expect(a).toMatchObject({
      source: 'AUTO',
      subscription_id: order.name,
      duration_code: '1M',
      ended_at: null,
    });
    expect(
      new Date(a.expires_at).getTime() - new Date(a.assigned_at).getTime(),
    ).toBe(30 * DAY);
    expect(await request(id)).toMatchObject({
      status: 'ASSIGNED',
      assignment_id: a.id,
    });
  });

  // Coordinator defect class 7: an audit failure after Google's write is not a failed write.
  it('keeps the assignment when only the audit of an executed write fails', async () => {
    const audit = {
      append: jest.fn(async () => {
        throw new Error('audit table unavailable');
      }),
      list: jest.fn(),
      iterate: jest.fn(),
    } as unknown as AuditLog;
    const { service, procurement, draft, request } = await setup({ audit });
    const assign = jest.spyOn(procurement, 'assign');
    const id = await draft('jane.doe@example.com');
    expect((await service.submit(id, {})).outcome).toBe('ASSIGNED');
    expect(assign).toHaveBeenCalledTimes(1);
    expect((await request(id)).status).toBe('ASSIGNED');
  });

  // oracle: internal/service/service_test.go:90-107 (TestQueue)
  it('queues when the pool is exhausted, with a position, holding no seat', async () => {
    const { service, draft, request } = await setup({ seats: 1 });
    expect(
      (await service.submit(await draft('first.user@example.com'), {})).outcome,
    ).toBe('ASSIGNED');
    const second = await service.submit(
      await draft('second.user@example.com'),
      {},
    );
    expect(second).toMatchObject({
      outcome: 'QUEUED',
      queuePosition: 1,
      queueTotal: 1,
    });
    const third = await service.submit(
      await draft('third.user@example.com'),
      {},
    );
    expect(third).toMatchObject({
      outcome: 'QUEUED',
      queuePosition: 2,
      queueTotal: 2,
    });
    expect(await request(third.requestId)).toMatchObject({
      status: 'QUEUED',
      reserved_at: null,
    });
  });

  it('queues when there is no current subscription', async () => {
    const { service, draft } = await setup({ current: false });
    expect(
      (await service.submit(await draft('a@example.com'), {})).outcome,
    ).toBe('QUEUED');
  });

  // oracle: internal/service/service_test.go:232-245 (TestGoogleTimeoutBufferAndReservation)
  it('buffers a Google timeout at the LICENSE stage, keeping the seat', async () => {
    const { service, draft, request } = await setup({ seats: 1 });
    const res = await service.submit(await draft('nina.slow@example.com'), {});
    expect(res).toMatchObject({ outcome: 'BUFFERED', bufferStage: 'LICENSE' });
    expect(await request(res.requestId)).toMatchObject({ status: 'BUFFERED' });
    expect((await request(res.requestId)).reserved_at).not.toBeNull();
    expect((await request(res.requestId)).credentials_at).not.toBeNull();
    // The single seat is held: a newcomer is queued.
    expect(
      (await service.submit(await draft('late.user@example.com'), {})).outcome,
    ).toBe('QUEUED');
  });

  it('buffers a credentials timeout (.iamslow) at the CREDENTIALS stage', async () => {
    const { service, draft } = await setup({ credentials: 'simulated' });
    expect(
      await service.submit(await draft('max.iamslow@example.com'), {}),
    ).toMatchObject({
      outcome: 'BUFFERED',
      bufferStage: 'CREDENTIALS',
    });
  });

  it('fails after the maximum number of buffered attempts and releases the seat', async () => {
    const { service, draft, request } = await setup({ seats: 1 });
    const id = await draft('nina.slow@example.com');
    for (let i = 0; i < 3; i++) await service.submit(id, {});
    const last = await service.submit(id, {});
    expect(last.outcome).toBe('FAILED');
    // Review LOT-002 (smaller observation): nobody is notified yet (#43), the message must not say so.
    expect(last.message).not.toMatch(/notified/i);
    expect(last.message).toMatch(/contact an administrator/);
    expect(await request(id)).toMatchObject({ status: 'FAILED' });
    expect(
      (await service.submit(await draft('next.user@example.com'), {})).outcome,
    ).toBe('ASSIGNED');
  });

  // Defect class 5: the target account is checked on every grant.
  it('refuses to grant a self-service request to anyone but its owner without an approval', async () => {
    const { service, procurement, draft, request } = await setup();
    const assign = jest.spyOn(procurement, 'assign');
    const id = await draft('jane.doe@example.com');
    await expect(
      service.submit(id, { actor: 'someone.else@example.com' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(assign).not.toHaveBeenCalled();
    expect(await request(id)).toMatchObject({
      status: 'DRAFT',
      reserved_at: null,
      processing_until: null,
    });
    expect(
      (await service.submit(id, { actor: 'Jane.Doe@example.com' })).outcome,
    ).toBe('ASSIGNED');
  });

  // Defect class 4: a freed seat belongs to the head of the waiting list, not to a newcomer.
  it('queues a new request behind the waiting list even when a seat is free', async () => {
    const { service, procurement, order, draft } = await setup({ seats: 1 });
    expect(
      (await service.submit(await draft('first.user@example.com'), {})).outcome,
    ).toBe('ASSIGNED');
    expect(
      (await service.submit(await draft('waiting.user@example.com'), {}))
        .outcome,
    ).toBe('QUEUED');
    await procurement.unassign(order.name, ['first.user@example.com'], 'JOB');
    await db
      .knex('license_assignments')
      .update({ ended_at: new Date(), end_reason: 'UNUSED' });
    const late = await service.submit(await draft('late.user@example.com'), {});
    expect(late).toMatchObject({ outcome: 'QUEUED', queuePosition: 2 });
  });

  // Defect class 3: recording a buffer needs the lock too, so a busy pool changes nothing and says so.
  it('changes nothing when the pool lock stays busy, with a retryable error', async () => {
    const { service, draft, request } = await setup();
    const holder = await holdPoolLock(db.knex);
    const id = await draft('a@example.com');
    await expect(service.submit(id, {})).rejects.toBeInstanceOf(
      PoolLockTimeoutError,
    );
    await holder.release();
    expect(await request(id)).toMatchObject({
      status: 'DRAFT',
      reserved_at: null,
      processing_until: null,
    });
    expect((await service.submit(id, {})).outcome).toBe('ASSIGNED');
  });

  // Defect class 3: both submits are made to wait on the lock (barrier), then race for the last seat; 10 runs.
  it.each(Array.from({ length: 10 }, (_, i) => i + 1))(
    'gives the last seat to one of two concurrent submits only (run %i)',
    async () => {
      const { service, draft } = await setup({ seats: 1, lockWaitMs: 20_000 });
      const [a, b] = [
        await draft('a@example.com'),
        await draft('b@example.com'),
      ];
      const holder = await holdPoolLock(db.knex);
      const running = Promise.all([
        service.submit(a, {}),
        service.submit(b, {}),
      ]);
      await waitForLockWaiters(db.knex, 2);
      await holder.release();
      const outcomes = (await running).map(r => r.outcome).sort();
      expect(outcomes).toEqual(['ASSIGNED', 'QUEUED']);
      expect(
        await db
          .knex('license_assignments')
          .whereNull('ended_at')
          .count({ n: '*' }),
      ).toEqual([{ n: '1' }]);
    },
  );

  // oracle: internal/service/fulfil.go:208-218, shadow_test.go:89 (TestShadowMode)
  it('in shadow mode ends a new request FAILED, writes nothing to Google, audits the skip, releases the seat', async () => {
    const { service, procurement, order, groups, draft, request } = await setup(
      { shadowMode: true },
    );
    const res = await service.submit(await draft('jane.doe@example.com'), {
      actor: 'jane.doe@example.com',
    });
    expect(res).toMatchObject({
      outcome: 'FAILED',
      message: SHADOW_FAILURE_MESSAGE,
    });
    expect(await groups.isMember(GROUP, 'jane.doe@example.com')).toBe(false);
    expect(await procurement.enumerateLicensedUsers(order.name, 'JOB')).toEqual(
      [],
    );
    expect(await db.knex('license_assignments').count({ n: '*' })).toEqual([
      { n: '0' },
    ]);
    expect((await request(res.requestId)).credentials_at).toBeNull();
    const audit = await db.knex('gca_audit_log').where({ dry_run: true });
    expect(audit).toHaveLength(1);
    expect(audit[0].details_json).toMatchObject({ outcome: 'shadow_skip' });
    expect(await service.effectiveAvailableSeats(order.name)).toBe(2);
  });

  // Review LOT-001 finding 2: one claim per request.
  it('fulfils a request once when it is submitted twice at the same time', async () => {
    const { service, draft, request } = await setup({ seats: 2 });
    const id = await draft('twice@example.com');
    const results = await Promise.allSettled([
      service.submit(id, {}),
      service.submit(id, {}),
    ]);
    const fulfilled = results.filter(r => r.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    expect((fulfilled[0] as PromiseFulfilledResult<any>).value.outcome).toBe(
      'ASSIGNED',
    );
    const rejected = results.find(r => r.status === 'rejected') as
      | PromiseRejectedResult
      | undefined;
    expect(String(rejected?.reason)).toMatch(
      /being processed|cannot be fulfilled/,
    );
    expect(await db.knex('license_assignments').count({ n: '*' })).toEqual([
      { n: '1' },
    ]);
    expect(await request(id)).toMatchObject({
      status: 'ASSIGNED',
      processing_until: null,
    });
  });

  it('refuses a request another worker holds, without any external call, and takes it once the claim expires', async () => {
    const { service, groups, draft, request } = await setup();
    const id = await draft('held@example.com');
    await db
      .knex('license_requests')
      .where({ id })
      .update({ processing_until: new Date(now.getTime() + 60_000) });
    await expect(service.submit(id, {})).rejects.toThrow(/being processed/);
    expect(await groups.isMember(GROUP, 'held@example.com')).toBe(false);
    expect((await request(id)).reserved_at).toBeNull();
    await db
      .knex('license_requests')
      .where({ id })
      .update({ processing_until: new Date(now.getTime() - 1) });
    expect((await service.submit(id, {})).outcome).toBe('ASSIGNED');
  });

  it('never overwrites a status changed while the request was in flight', async () => {
    const { service, groups, draft, request } = await setup();
    const id = await draft('withdrawn@example.com');
    jest.spyOn(groups, 'addMember').mockImplementationOnce(async () => {
      await db
        .knex('license_requests')
        .where({ id })
        .update({ status: 'ABANDONED' });
    });
    await expect(service.submit(id, {})).rejects.toThrow(/cannot be fulfilled/);
    expect(await request(id)).toMatchObject({ status: 'ABANDONED' });
    expect(await db.knex('license_assignments').count({ n: '*' })).toEqual([
      { n: '0' },
    ]);
  });

  it.each([[null], ['simulated'], ['gcp-core:simulated']])(
    'grants nothing to a live request whose check was recorded as %s',
    async source => {
      const { service, procurement, order, groups, request } = await setup();
      const [{ id }] = await db
        .knex('license_requests')
        .insert({
          user_email: 'jane.doe@example.com',
          status: 'QUEUED',
          duration_code: '1M',
          dir_outcome: 'OK',
          dir_provider: source,
        })
        .returning('id');
      await expect(service.submit(Number(id), {})).rejects.toThrow(
        UncheckedRequestError,
      );
      expect(await request(Number(id))).toMatchObject({
        status: 'QUEUED',
        reserved_at: null,
        processing_until: null,
      });
      expect(await groups.isMember(GROUP, 'jane.doe@example.com')).toBe(false);
      expect(
        await procurement.enumerateLicensedUsers(order.name, 'JOB'),
      ).toEqual([]);
    },
  );

  // Review LOT-001 finding 3
  it('fails an unknown duration before any seat, group or Google write', async () => {
    const { service, procurement, order, groups, request } = await setup();
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: 'odd@example.com',
        status: 'DRAFT',
        duration_code: 'XX',
        dir_outcome: 'OK',
        dir_provider: 'test',
      })
      .returning('id');
    const res = await service.submit(Number(id), {});
    expect(res.outcome).toBe('FAILED');
    expect(await request(Number(id))).toMatchObject({
      status: 'FAILED',
      reserved_at: null,
      credentials_at: null,
    });
    expect(await groups.isMember(GROUP, 'odd@example.com')).toBe(false);
    expect(await procurement.enumerateLicensedUsers(order.name, 'JOB')).toEqual(
      [],
    );
  });

  // Review LOT-001 finding 5, spec §4.5 "Idempotent Retry"; oracle: internal/service/fulfil.go:83-88 (the oracle reads its pool snapshot; the enumeration on a retry is this plugin's)
  it('on retry, does not assign again a user Google licensed after a client timeout', async () => {
    const { service, procurement, order, draft } = await setup();
    const real = procurement.assign.bind(procurement);
    const assign = jest.spyOn(procurement, 'assign');
    assign.mockImplementationOnce(async (o, emails, origin) => {
      await real(o, emails, origin);
      throw new ProcurementError('licensePool.assign', 'TIMEOUT');
    });
    const id = await draft('late.answer@example.com');
    expect((await service.submit(id, {})).outcome).toBe('BUFFERED');
    expect((await service.submit(id, {})).outcome).toBe('ASSIGNED');
    expect(assign).toHaveBeenCalledTimes(1);
    expect(
      (await procurement.enumerateLicensedUsers(order.name, 'JOB')).map(
        u => u.email,
      ),
    ).toEqual(['late.answer@example.com']);
  });

  // Review LOT-001 finding 7: the license write goes through the shadow boundary too.
  it('in shadow mode skips the Google assignment of a request whose credentials are done', async () => {
    const { service, procurement, order, draft } = await setup({
      shadowMode: true,
    });
    const id = await draft('creds.done@example.com');
    await db
      .knex('license_requests')
      .where({ id })
      .update({ credentials_at: now });
    const res = await service.submit(id, {});
    expect(res).toMatchObject({
      outcome: 'FAILED',
      message: SHADOW_FAILURE_MESSAGE,
    });
    expect(await procurement.enumerateLicensedUsers(order.name, 'JOB')).toEqual(
      [],
    );
    const audit = await db.knex('gca_audit_log').where({ dry_run: true });
    expect(audit.map(a => a.action)).toEqual(['gca.license.assign']);
  });

  it('queues a buffered retry that finds the pool full with priority 5', async () => {
    const { service, draft, request } = await setup({ seats: 1 });
    const id = await draft('a.user@example.com');
    await db
      .knex('license_requests')
      .where({ id })
      .update({ status: 'BUFFERED', reserved_at: null });
    await service.submit(await draft('b.user@example.com'), {});
    expect((await service.submit(id, {})).outcome).toBe('QUEUED');
    expect(await request(id)).toMatchObject({ status: 'QUEUED' });
    expect(
      await db.knex('queue_entries').where({ request_id: id }).first(),
    ).toMatchObject({ priority: 5, status: 'WAITING' });
  });

  it('records an approved admin reservation: source ADMIN, assigned by the approver, reserved', async () => {
    const { service } = await setup();
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: 'vip@example.com',
        status: 'PENDING_ADMIN',
        duration_code: '1M',
        dir_outcome: 'FUNCTIONAL_KO',
        decision: 'APPROVED',
        decision_by: 'admin@example.com',
        admin_reservation: true,
      })
      .returning('id');
    expect((await service.submit(Number(id), {})).outcome).toBe('ASSIGNED');
    expect(
      await db
        .knex('license_assignments')
        .where({ user_email: 'vip@example.com' })
        .first(),
    ).toMatchObject({
      source: 'ADMIN',
      assigned_by: 'admin@example.com',
      admin_reserved: true,
      admin_reserved_by: 'admin@example.com',
    });
  });

  it('leaves alone a request that is not in the status its caller found it in', async () => {
    const { service, draft } = await setup();
    const id = await draft('moved@example.com');
    await expect(
      service.submit(id, { from: ['PENDING_ADMIN'] }),
    ).rejects.toThrow(RequestClaimError);
  });

  it('records a self-service grant: source AUTO, no assigned-by, not reserved', async () => {
    const { service, draft } = await setup();
    await service.submit(await draft('self@example.com'), {
      actor: 'self@example.com',
    });
    expect(
      await db
        .knex('license_assignments')
        .where({ user_email: 'self@example.com' })
        .first(),
    ).toMatchObject({
      source: 'AUTO',
      assigned_by: null,
      admin_reserved: false,
    });
  });

  it('refuses a request that is not ready to be fulfilled', async () => {
    const { service, request } = await setup();
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: 'a@example.com',
        status: 'DIRECTORY_KO',
        duration_code: '1M',
      })
      .returning('id');
    await expect(service.submit(Number(id), {})).rejects.toThrow(
      /cannot be fulfilled/,
    );
    expect(await request(Number(id))).toMatchObject({ status: 'DIRECTORY_KO' });
  });
});
