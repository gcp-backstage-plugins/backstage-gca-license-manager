import { mockServices } from '@backstage/backend-test-utils';
import {
  GCA_EVENTS,
  readGcaConfig,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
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
import { failAuditOf } from '../__testUtils__/auditFailure';
import { SimulatedProcurement } from '../procurement/simulator';
import { createSimulatedCredentials } from './credentials';
import { createSimulatedDirectory } from './directory';
import { FulfilmentService } from './fulfilment';
import { Notifier, sendThroughGcpCore } from './notifier';
import {
  DIRECTORY_CHECK_VALIDITY_MS,
  DIRECTORY_UNAVAILABLE_MESSAGE,
  RequestService,
} from './requests';

const DAY = 24 * 60 * 60 * 1000;
const allOn = Object.fromEntries(GCA_EVENTS.map(e => [e, true])) as Record<
  (typeof GCA_EVENTS)[number],
  boolean
>;
const ME = 'jane.doe@example.com';
const body = { trainingAck: true, duration: '1M', answers: {} };
const escalation = {
  orgUnit: 'Unit A',
  project: 'Project B',
  reason: 'I need it for a migration project',
};

// Issue #17; oracle: internal/service/request.go:45-363 and internal/service/home.go:74-211 at 1cb8855
describeWithDatabase('RequestService (PostgreSQL 16 + simulators)', () => {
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
      raw?: Record<string, unknown>;
      at?: Date;
      directorySource?: string;
    } = {},
  ) {
    let clock = opts.at ?? new Date('2030-03-10T09:00:00Z');
    const now = () => clock;
    const { config } = readGcaConfig(
      {
        shadowMode: false,
        ...(opts.raw ?? {}),
        policy: {
          renewalWindowDays: 7,
          ...((opts.raw?.policy as object | undefined) ?? {}),
        },
      },
      { production: false },
    );
    const procurement = new SimulatedProcurement({
      billingAccountId: 'AAAAAA-BBBBBB-CCCCCC',
      seats: opts.seats ?? 2,
      now,
    });
    const [order] = await procurement.listOrders('JOB');
    await db.knex('subscriptions').insert({
      id: order.name,
      state: 'ACTIVE',
      is_current: true,
      seats_total: opts.seats ?? 2,
    });
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'sim0001', added_by: 'system:test' });
    const audit = createDatabaseAuditLog({
      knex: db.knex,
      table: 'gca_audit_log',
    });
    const logger = mockServices.logger.mock();
    const fulfilment = new FulfilmentService({
      knex: db.knex,
      procurement,
      credentials: createSimulatedCredentials(),
      audit,
      logger,
      shadowMode: false,
      durations: config.policy.durations,
      bufferMaxAttempts: 3,
      now,
      lockWaitMs: 200,
    });
    const outbox = createSimulatedNotificationProvider();
    const hooks = { onEscalated: jest.fn(), onAssigned: jest.fn() };
    const service = new RequestService({
      knex: db.knex,
      config,
      fulfilment,
      directory: createSimulatedDirectory({
        eligibilityCode: 'SIM0001',
        status: 'ACTIVE',
      }),
      directorySource: opts.directorySource ?? 'module:simulated',
      rules: [],
      hooks: [{ id: 'test', ...hooks }],
      credentials: createSimulatedCredentials(),
      notifier: new Notifier({
        knex: db.knex,
        send: sendThroughGcpCore(outbox),
        logger,
        shadowMode: false,
        events: allOn,
        links: { userGuide: '' },
      }),
      audit,
      logger,
      now,
    });
    const advance = (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    };
    return { service, outbox, hooks, advance, procurement, order };
  }

  it('NEW_REQUEST with nine pending steps and the pool counters', async () => {
    const { service } = await setup({ seats: 3 });
    const s = await service.status(ME, { isAdmin: false });
    expect(s.state).toBe('NEW_REQUEST');
    expect(s.steps).toHaveLength(9);
    expect(s.pool).toEqual({
      assigned: 0,
      total: 3,
      effectiveAvailable: 3,
      exhausted: false,
      nextPosition: 1,
    });
    expect(s.shadowMode).toBe(false);
  });

  it('re-checks the eligibility of a holder on today’s directory values, training considered attested (#23)', async () => {
    const { service } = await setup({
      raw: { policy: { eligibility: { requireTrainingAttestation: true } } },
    });
    const account = {
      email: ME,
      status: 'ACTIVE',
      isExternal: false,
      eligibilityCode: 'SIM0001',
    };
    expect(await service.recheckEligibility(ME, account)).toEqual({
      eligible: true,
    });
    expect(
      await service.recheckEligibility(ME, {
        ...account,
        eligibilityCode: 'BADCODE9',
      }),
    ).toMatchObject({ eligible: false });
  });

  // Issue #85: the eligibility codes added by the simulator count only while the plugin is not live.
  it.each([
    ['live', 'DIRECTORY_KO', false, 'simulated'],
    ['in shadow mode', 'DRAFT', true, 'simulated'],
    ['in shadow mode on a real directory', 'DIRECTORY_KO', true, 'gcp-core:hr'],
  ])(
    'plugin %s, an eligibility code added by the simulator: %s',
    async (_name, outcome, shadowMode, directorySource) => {
      const { service } = await setup({
        raw: { shadowMode },
        directorySource,
      });
      await db
        .knex('allowed_eligibility_codes')
        .where({ code: 'sim0001' })
        .update({ added_by: 'system:simulator' });
      expect((await service.directoryCheck(ME, body)).outcome).toBe(outcome);
    },
  );

  it('directory OK then submit assigns the license and sends the confirmation', async () => {
    const { service, outbox, hooks } = await setup();
    const check = await service.directoryCheck(ME, body);
    expect(check.outcome).toBe('DRAFT');
    const res = await service.submit(ME, check.requestId);
    expect(res.outcome).toBe('ASSIGNED');
    expect(outbox.outbox.map(m => m.topic)).toEqual(['gca.licenseAssigned']);
    expect(hooks.onAssigned).toHaveBeenCalledTimes(1);
    const r = await db
      .knex('license_requests')
      .where({ id: check.requestId })
      .first();
    expect(r.email_at).not.toBeNull();
    const s = await service.status(ME, { isAdmin: false });
    expect(s.state).toBe('ACTIVE');
    expect(s.activeLicense).toMatchObject({
      durationCode: '1M',
      adminReserved: false,
      renewable: false,
    });
    expect(
      s.steps.every(st => st.state === 'ok' || st.state === 'skipped'),
    ).toBe(true);
  });

  it('refuses a second request while one is in progress or a license is held', async () => {
    const { service } = await setup();
    const check = await service.directoryCheck(ME, body);
    await service.submit(ME, check.requestId);
    await expect(service.directoryCheck(ME, body)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('validates the duration, the training attestation and the answers before any write', async () => {
    const { service } = await setup({
      raw: {
        policy: {
          eligibility: { requireTrainingAttestation: true },
          questions: [
            { id: 'team', label: 'Team', type: 'text', required: true },
          ],
        },
      },
    });
    await expect(
      service.directoryCheck(ME, {
        ...body,
        duration: '9Y',
        answers: { team: 'x' },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      details: { field: 'duration' },
    });
    await expect(
      service.directoryCheck(ME, {
        ...body,
        trainingAck: false,
        answers: { team: 'x' },
      }),
    ).rejects.toMatchObject({ details: { field: 'trainingAck' } });
    await expect(service.directoryCheck(ME, body)).rejects.toMatchObject({
      details: { field: 'answers' },
    });
    expect(await db.knex('license_requests').count({ n: '*' })).toEqual([
      { n: '0' },
    ]);
  });

  it('directory KO, then escalation with its reason, then PENDING_ADMIN', async () => {
    const { service, outbox, hooks } = await setup();
    const ko = await service.directoryCheck('john.nocode@example.com', body);
    expect(ko.outcome).toBe('DIRECTORY_KO');
    let s = await service.status('john.nocode@example.com', { isAdmin: false });
    expect(s.state).toBe('DIRECTORY_KO');
    expect(s.request?.dirReason).toBeTruthy();
    const esc = await service.escalate(
      'john.nocode@example.com',
      ko.requestId,
      escalation,
    );
    expect(esc.outcome).toBe('PENDING_ADMIN');
    s = await service.status('john.nocode@example.com', { isAdmin: false });
    expect(s.state).toBe('PENDING_ADMIN');
    expect(s.request?.escalation).toEqual(escalation);
    expect(outbox.outbox.map(m => m.topic)).toEqual(['gca.requestEscalated']);
    expect(hooks.onEscalated).toHaveBeenCalledTimes(1);
    await expect(
      service.escalate('john.nocode@example.com', ko.requestId, escalation),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('an external account is never auto-approved and never asks the directory', async () => {
    const { service } = await setup({
      raw: {
        policy: { accounts: { externalEmailSuffix: '.ext@example.com' } },
      },
    });
    const r = await service.directoryCheck('sam.ext@example.com', body);
    expect(r.outcome).toBe('DIRECTORY_KO');
  });

  it('directory down: no escalation offered, the request stays a draft', async () => {
    const { service } = await setup({
      raw: { directory: { timeoutMs: 50 } },
    });
    const r = await service.directoryCheck('slow.edslow@example.com', body);
    expect(r).toMatchObject({
      outcome: 'DIRECTORY_UNAVAILABLE',
      message: DIRECTORY_UNAVAILABLE_MESSAGE,
    });
    await expect(
      service.submit('slow.edslow@example.com', r.requestId),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  // Coordinator defect class 1: an account whose activity is unknown is never refused: the directory is unavailable.
  it('an account without a known status is a technical KO, never a refusal', async () => {
    const { service } = await setup();
    const r = await service.directoryCheck('nora.nostatus@example.com', body);
    expect(r).toMatchObject({
      outcome: 'DIRECTORY_UNAVAILABLE',
      message: DIRECTORY_UNAVAILABLE_MESSAGE,
    });
    expect(
      (await service.status('nora.nostatus@example.com', { isAdmin: false }))
        .state,
    ).toBe('NEW_REQUEST');
  });

  // Review LOT-002 finding 2: the page tells a validated draft from one the directory could not check, or whose
  // validation is too old, so it offers the check again instead of a Submit that answers 409.
  it('the status says whether the draft is validated and until when; a new check after a technical KO validates it', async () => {
    const { service, advance } = await setup({
      raw: { directory: { timeoutMs: 50 } },
    });
    const ko = await service.directoryCheck('slow.edslow@example.com', body);
    let s = await service.status('slow.edslow@example.com', { isAdmin: false });
    expect(s.request).toMatchObject({
      id: ko.requestId,
      status: 'DRAFT',
      dirOutcome: 'TECHNICAL_KO',
      dirValidUntil: null,
    });
    const ok = await service.directoryCheck(ME, body);
    s = await service.status(ME, { isAdmin: false });
    const until = new Date(s.request!.dirValidUntil!).getTime();
    expect(s.request).toMatchObject({ id: ok.requestId, dirOutcome: 'OK' });
    advance(DIRECTORY_CHECK_VALIDITY_MS - 1000);
    expect(
      (await service.status(ME, { isAdmin: false })).request?.dirValidUntil,
    ).toBe(new Date(until).toISOString());
    // The same draft is checked again: the validity restarts.
    advance(2000);
    await service.directoryCheck(ME, body);
    s = await service.status(ME, { isAdmin: false });
    expect(new Date(s.request!.dirValidUntil!).getTime()).toBe(
      until + DIRECTORY_CHECK_VALIDITY_MS + 1000,
    );
    expect((await service.submit(ME, ok.requestId)).outcome).toBe('ASSIGNED');
  });

  it("another user's request is forbidden, an unknown one not found", async () => {
    const { service } = await setup();
    const r = await service.directoryCheck(ME, body);
    await expect(
      service.submit('other.user@example.com', r.requestId),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(service.withdraw(ME, 999999)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  // Defect class 8: the ownership guard is what refuses these (the fulfilment target check does not run).
  it("another user cannot withdraw or escalate someone else's request", async () => {
    const { service } = await setup();
    const mine = await service.directoryCheck(ME, body);
    await expect(
      service.withdraw('other.user@example.com', mine.requestId),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const ko = await service.directoryCheck('john.ko@example.com', body);
    await expect(
      service.escalate('other.user@example.com', ko.requestId, escalation),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (await db.knex('license_requests').orderBy('id').select('status')).map(
        r => r.status,
      ),
    ).toEqual(['DRAFT', 'DIRECTORY_KO']);
  });

  it('a directory validation older than one hour must be done again', async () => {
    const { service, advance } = await setup();
    const r = await service.directoryCheck(ME, body);
    advance(DIRECTORY_CHECK_VALIDITY_MS + 1000);
    await expect(service.submit(ME, r.requestId)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('withdraw closes a draft; a closed one cannot be withdrawn twice', async () => {
    const { service } = await setup();
    const r = await service.directoryCheck(ME, body);
    expect((await service.withdraw(ME, r.requestId)).outcome).toBe('ABANDONED');
    await expect(service.withdraw(ME, r.requestId)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect((await service.status(ME, { isAdmin: false })).state).toBe(
      'NEW_REQUEST',
    );
  });

  it('pool exhausted: waiting list with a position, then leave it', async () => {
    const { service, outbox } = await setup({ seats: 1 });
    const a = await service.directoryCheck('first.user@example.com', body);
    await service.submit('first.user@example.com', a.requestId);
    const b = await service.directoryCheck(ME, body);
    const q = await service.submit(ME, b.requestId);
    expect(q).toMatchObject({ outcome: 'QUEUED', queuePosition: 1 });
    const s = await service.status(ME, { isAdmin: false });
    expect(s.state).toBe('WAITING_LIST');
    expect(s.queue).toMatchObject({ position: 1, total: 1 });
    expect(s.pool).toMatchObject({ exhausted: true, nextPosition: 2 });
    expect(outbox.outbox.map(m => m.topic)).toContain('gca.queued');
    expect((await service.leaveQueue(ME)).outcome).toBe('LEFT_QUEUE');
    expect(
      await db.knex('queue_entries').where({ user_email: ME }).first('status'),
    ).toEqual({ status: 'LEFT' });
    await expect(service.leaveQueue(ME)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('renewal opens within the renewal window, extends from the planned end and is audited', async () => {
    const { service, advance } = await setup();
    const r = await service.directoryCheck(ME, body);
    await service.submit(ME, r.requestId);
    await expect(service.renew(ME, {})).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    const before = await db
      .knex('license_assignments')
      .where({ user_email: ME })
      .first();
    advance(24 * DAY);
    expect(
      (await service.status(ME, { isAdmin: false })).activeLicense?.renewable,
    ).toBe(true);
    expect((await service.renew(ME, { duration: '3M' })).outcome).toBe(
      'RENEWED',
    );
    const after = await db
      .knex('license_assignments')
      .where({ user_email: ME })
      .first();
    expect(
      new Date(after.expires_at).getTime() -
        new Date(before.expires_at).getTime(),
    ).toBe(90 * DAY);
    expect(after.duration_code).toBe('3M');
    expect(
      await db
        .knex('gca_audit_log')
        .where({ action: 'license.renew' })
        .count({ n: '*' }),
    ).toEqual([{ n: '1' }]);
    // Contract with the purge job (issue #49, `renewals` in jobs/purge.ts): it reads the renewals from these keys of
    // a non-dry-run row; renaming one would bring back the repeated reminder.
    const row = await db
      .knex('gca_audit_log')
      .where({ action: 'license.renew' })
      .first();
    expect(row.dry_run).toBe(false);
    expect(row.details_json).toEqual({
      assignmentId: Number(before.id),
      from: new Date(before.expires_at).toISOString(),
      to: new Date(after.expires_at).toISOString(),
      duration: '3M',
    });
    await expect(service.renew(ME, { duration: 'nope' })).rejects.toMatchObject(
      {
        code: 'INVALID_REQUEST',
      },
    );
  });

  // Coordinator defect class 2: the extension commits with its audit row, or not at all.
  it('does not extend the license when the renewal audit row cannot be written', async () => {
    const { service, advance } = await setup();
    const r = await service.directoryCheck(ME, body);
    await service.submit(ME, r.requestId);
    advance(24 * DAY);
    const before = await db
      .knex('license_assignments')
      .where({ user_email: ME })
      .first();
    await failAuditOf(db.knex, 'license.renew');
    await expect(service.renew(ME, {})).rejects.toThrow(/audit unavailable/);
    const after = await db
      .knex('license_assignments')
      .where({ user_email: ME })
      .first();
    expect(after.expires_at).toEqual(before.expires_at);
  });

  it('a rejected request shows REJECTED with the history; a new request is possible', async () => {
    const { service } = await setup();
    const ko = await service.directoryCheck('john.nocode@example.com', body);
    await service.escalate('john.nocode@example.com', ko.requestId, escalation);
    await db
      .knex('license_requests')
      .where({ id: ko.requestId })
      .update({
        status: 'REJECTED',
        decision: 'REJECTED',
        decision_by: 'admin@example.com',
        decision_reason: 'not now',
        decided_at: new Date('2030-03-10T10:00:00Z'),
      });
    const s = await service.status('john.nocode@example.com', {
      isAdmin: false,
    });
    expect(s.state).toBe('REJECTED');
    expect(s.counts).toEqual({ requests: 1, rejections: 1 });
    expect(s.rejections[0]).toMatchObject({ reason: 'not now' });
    expect(
      (await service.directoryCheck('john.nocode@example.com', body)).outcome,
    ).toBe('DIRECTORY_KO');
  });

  it('shows the shadow badge to administrators only', async () => {
    const { service } = await setup({ raw: { shadowMode: true } });
    expect((await service.status(ME, { isAdmin: true })).shadowMode).toBe(true);
    expect((await service.status(ME, { isAdmin: false })).shadowMode).toBe(
      false,
    );
  });
});
