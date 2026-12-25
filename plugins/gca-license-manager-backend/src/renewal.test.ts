// A renewal applies the checks of a request, through the started plugin, live (issue #95). ME administers, OTHER holds.
import knexFactory from 'knex';
import { ADMIN, startWithEscalations } from './__testUtils__/escalations';
import { holdPoolLock, waitForLockWaiters } from './__testUtils__/poolBarrier';
import {
  CHECK,
  GROUP,
  ME,
  OTHER,
  StartOptions,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const DAY = 24 * 60 * 60 * 1000;
const REQUEST = 'gca.license.self.request';
const MANAGE = 'gca.admin.approvals.manage';
const WHY = {
  orgUnit: 'Unit A',
  project: 'Project B',
  reason: 'I still need it for the migration',
};
const QUESTIONS = [{ id: 'team', label: 'Team', type: 'text', required: true }];

describeWithDatabase('renewal checks (PostgreSQL 16)', () => {
  let db: TestDatabase;
  const started: { stop(): Promise<void> }[] = [];
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    for (const plugin of started.splice(0)) await plugin.stop();
    jest.restoreAllMocks();
    await db.drop();
  });

  async function start(
    options: Partial<StartOptions> & { directoryId?: string } = {},
  ) {
    const plugin = await startWithEscalations(db.knex, options);
    started.push(plugin);
    // What an administrator authorised: the code of the fake directory.
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'admin@example.com' })
      .onConflict('code')
      .ignore();
    return plugin;
  }
  type Plugin = Awaited<ReturnType<typeof start>>;

  const license = () =>
    db
      .knex('license_assignments')
      .where({ user_email: OTHER })
      .whereNull('ended_at')
      .first();
  const licenses = () => db.knex('license_assignments').select('*');
  const requests = () =>
    db.knex('license_requests').where({ user_email: OTHER }).orderBy('id');
  const row = (id: number) => db.knex('license_requests').where({ id }).first();
  const audits = (action: string) => db.knex('gca_audit_log').where({ action });
  const ends = async () => new Date((await license()).expires_at).getTime();
  const end = () =>
    db
      .knex('license_assignments')
      .where({ user_email: OTHER })
      .whereNull('ended_at')
      .update({ ended_at: new Date(), end_reason: 'UNUSED' });
  const mails = async (plugin: Plugin, to = OTHER) => {
    await plugin.settled();
    return plugin.state.sent.filter(m => m.to === to);
  };
  const assignCalls = (plugin: Plugin) => plugin.google.assignCalls.length;

  /** OTHER with a license given by a request, ending in ten days. */
  async function holder(plugin: Plugin) {
    const check = await plugin
      .post('/me/requests', OTHER)
      .send({ ...CHECK, answers: { team: 'Blue' } });
    const res = await plugin.post(
      `/me/requests/${check.body.requestId}/submit`,
      OTHER,
    );
    expect(res.body.outcome).toBe('ASSIGNED');
    await db
      .knex('license_assignments')
      .where({ user_email: OTHER })
      .update({ expires_at: new Date(Date.now() + 10 * DAY) });
    await plugin.settled();
    plugin.state.sent.length = 0;
    return ends();
  }
  const renew = (plugin: Plugin, body: object = {}) =>
    plugin.post('/me/renew', OTHER).send(body);
  const mine = async (plugin: Plugin) =>
    (await plugin.get('/me/status', OTHER)).body;
  const escalateIt = (plugin: Plugin, id: number) =>
    plugin.post(`/me/requests/${id}/escalate`, OTHER).send(WHY);
  /** A renewal refused for a code that is not allowed, then escalated. */
  async function waiting(plugin: Plugin, body: object = {}) {
    plugin.directory.code = 'XXX999';
    const refused = await renew(plugin, body);
    expect(refused.body.outcome).toBe('DIRECTORY_KO');
    const res = await escalateIt(plugin, refused.body.requestId);
    expect(res.body.outcome).toBe('PENDING_ADMIN');
    await plugin.settled();
    return refused.body.requestId as number;
  }
  const withAnswers = { policy: { questions: QUESTIONS } };
  const holding = async (
    options: Partial<StartOptions> & { directoryId?: string } = {},
  ) => {
    const plugin = await start({ ...withAnswers, ...options });
    const before = await holder(plugin);
    return { plugin, before };
  };

  describe('the checks', () => {
    it('extends at once an eligible holder, with the answers of the license', async () => {
      const seen: unknown[] = [];
      const { plugin, before } = await holding({
        training: true,
        rules: [
          {
            id: 'spy',
            order: 1,
            async evaluate(input) {
              seen.push([input.formAnswers, input.trainingCompleted]);
              return { eligible: true };
            },
          },
        ],
      });
      seen.length = 0;
      const lookups = plugin.directory.lookups.length;
      const res = await renew(plugin, { duration: '3M' });
      expect(res.body.outcome).toBe('RENEWED');
      expect(plugin.directory.lookups.length).toBe(lookups + 1);
      expect(seen).toEqual([[{ team: 'Blue' }, true]]);
      expect(await ends()).toBe(before + 90 * DAY);
      expect(await requests()).toHaveLength(1);
      expect(await audits('license.renew')).toMatchObject([
        { actor: OTHER, target: OTHER },
      ]);
    });

    it('refuses a code that is not allowed, and leaves the license as it was', async () => {
      const { plugin, before } = await holding();
      plugin.directory.code = 'XXX999';
      const res = await renew(plugin, { duration: '3M' });
      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe('DIRECTORY_KO');
      expect(res.body.message).toContain('unchanged');
      expect(await ends()).toBe(before);
      expect(await audits('license.renew')).toHaveLength(0);
      const status = await mine(plugin);
      expect(status.state).toBe('ACTIVE');
      expect(status.activeLicense.renewalRequest).toMatchObject({
        id: res.body.requestId,
        outcome: 'REFUSED',
        durationCode: '3M',
        dirReasonCode: 'CODE_NOT_ALLOWED',
        canEscalate: true,
        answers: { team: 'Blue' },
      });
      // A second attempt says the same about the same request.
      expect((await renew(plugin)).body.requestId).toBe(res.body.requestId);
      expect(await requests()).toHaveLength(2);
    });

    it('asks the rules of the adopter', async () => {
      const state = { refuse: false };
      const { plugin, before } = await holding({
        rules: [
          {
            id: 'own',
            order: 1,
            async evaluate() {
              return state.refuse
                ? { eligible: false, reasonCode: 'OWN', message: 'Not now.' }
                : { eligible: true };
            },
          },
        ],
      });
      state.refuse = true;
      const res = await renew(plugin);
      expect(res.body).toMatchObject({ outcome: 'DIRECTORY_KO' });
      expect(res.body.message).toContain('Not now.');
      expect(await ends()).toBe(before);
    });

    it.each(['down', 'noStatus'] as const)(
      'answers try again and changes nothing (%s)',
      async failure => {
        const { plugin, before } = await holding();
        if (failure === 'down') plugin.directory.down = true;
        else plugin.directory.noStatus.add(OTHER);
        const res = await renew(plugin);
        expect(res.body.outcome).toBe('DIRECTORY_UNAVAILABLE');
        expect(res.body.message).toContain('try again');
        expect(res.body.message).toContain('unchanged');
        expect(await ends()).toBe(before);
        expect(await requests()).toHaveLength(1);
        expect(
          (await mine(plugin)).activeLicense.renewalRequest,
        ).toBeUndefined();
      },
    );

    it.each(['gone', 'inactive'] as const)(
      'gives a person who left no way to renew (%s)',
      async how => {
        const { plugin, before } = await holding();
        plugin.directory[how].add(OTHER);
        const res = await renew(plugin);
        expect(res.body.outcome).toBe('DIRECTORY_KO');
        expect(res.body.message).toContain('directory record');
        expect((await mine(plugin)).activeLicense.renewalRequest).toMatchObject(
          { canEscalate: false, escalationBlocked: 'record' },
        );
        expect((await escalateIt(plugin, res.body.requestId)).status).toBe(409);
        expect(await ends()).toBe(before);
      },
    );

    it('sends an external account to an administrator every time', async () => {
      const { plugin } = await holding();
      await plugin.stop();
      started.length = 0;
      const external = await start({
        policy: {
          questions: QUESTIONS,
          accounts: { externalEmailPatterns: ['john.*'] },
        },
      });
      for (let turn = 0; turn < 2; turn++) {
        await db
          .knex('license_assignments')
          .update({ expires_at: new Date(Date.now() + 10 * DAY) });
        const before = await ends();
        // Present, active, with an allowed code: still not at once.
        const res = await renew(external);
        expect(res.body.outcome).toBe('DIRECTORY_KO');
        expect((await row(res.body.requestId)).dir_reason_code).toBe(
          'EXTERNAL_ACCOUNT',
        );
        expect(await ends()).toBe(before);
        await escalateIt(external, res.body.requestId);
        expect((await external.approve(res.body.requestId)).status).toBe(200);
        expect(await ends()).toBe(before + 30 * DAY);
      }
    });

    it('closes the refused attempt once the holder is eligible again', async () => {
      const { plugin, before } = await holding();
      plugin.directory.code = 'XXX999';
      const refused = await renew(plugin);
      plugin.directory.code = 'ENG1';
      expect((await renew(plugin)).body.outcome).toBe('RENEWED');
      expect(await ends()).toBe(before + 30 * DAY);
      expect((await row(refused.body.requestId)).status).toBe('ABANDONED');
      expect((await mine(plugin)).activeLicense.renewalRequest).toBeUndefined();
    });

    // What happens during the lookup and the rules is seen again under lock.
    const during = async () => {
      const state = {
        run: async (): Promise<unknown> => undefined,
        refuse: false,
      };
      const held = await holding({
        rules: [
          {
            id: 'meanwhile',
            order: 1,
            async evaluate() {
              await state.run();
              return state.refuse
                ? { eligible: false, reasonCode: 'OWN', message: 'No.' }
                : { eligible: true };
            },
          },
        ],
      });
      return { ...held, state };
    };

    it('does not extend what was escalated while it was checked', async () => {
      const { plugin, before, state } = await during();
      state.refuse = true;
      const refused = await renew(plugin);
      state.refuse = false;
      state.run = () =>
        db
          .knex('license_requests')
          .where({ id: refused.body.requestId })
          .update({ status: 'PENDING_ADMIN', escalated_at: new Date() });
      const res = await renew(plugin);
      expect(res.status).toBe(409);
      expect(res.body.error.details.reason).toBe('renewal-waiting');
      expect(await ends()).toBe(before);
    });

    it('records no refusal of a license extended while it was checked', async () => {
      const { plugin, before, state } = await during();
      state.refuse = true;
      state.run = () =>
        db
          .knex('license_assignments')
          .update({ expires_at: new Date(before + DAY) });
      expect((await renew(plugin)).status).toBe(409);
      expect(await requests()).toHaveLength(1);
    });

    it('lets the holder withdraw a refused renewal', async () => {
      const { plugin } = await holding();
      plugin.directory.code = 'XXX999';
      const refused = await renew(plugin);
      const res = await plugin.post(
        `/me/requests/${refused.body.requestId}/withdraw`,
        OTHER,
      );
      expect(res.body.outcome).toBe('ABANDONED');
      expect((await mine(plugin)).activeLicense.renewalRequest).toBeUndefined();
    });

    it('needs gca.license.self.request', async () => {
      const { plugin, before } = await holding();
      plugin.directory.code = 'XXX999';
      const refused = await renew(plugin);
      await plugin.stop();
      started.length = 0;
      const denied = await start({ ...withAnswers, denied: [REQUEST] });
      expect((await renew(denied)).status).toBe(403);
      expect((await escalateIt(denied, refused.body.requestId)).status).toBe(
        403,
      );
      expect(
        (
          await denied.post(
            `/me/requests/${refused.body.requestId}/withdraw`,
            OTHER,
          )
        ).status,
      ).toBe(403);
      expect(await ends()).toBe(before);
    });
  });

  describe('the escalation', () => {
    it('is shown within the active license and to the administrators as a renewal', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin);
      const until = new Date(before).toISOString();

      const status = await mine(plugin);
      expect(status.state).toBe('ACTIVE');
      expect(status.activeLicense.expiresAt).toBe(until);
      expect(status.activeLicense.renewalRequest).toMatchObject({
        id,
        outcome: 'PENDING_ADMIN',
        escalation: { reason: WHY.reason },
      });
      const [told] = await mails(plugin);
      expect(told.event).toBe('requestEscalated');
      expect(told.text).toContain('renewal');
      expect(told.text).toContain(until.slice(0, 10));
      const [alert] = await mails(plugin, ADMIN);
      expect(alert.text).toContain('renewal');
      expect(alert.text).toContain(until.slice(0, 10));

      const list = await plugin.get('/admin/approvals', ME);
      expect(list.body.items).toMatchObject([
        { id, renewal: { licenseEndsAt: until } },
      ]);
      const detail = await plugin.get(`/admin/approvals/${id}`, ME);
      expect(detail.body.renewal).toEqual({ licenseEndsAt: until });

      // Asking again changes nothing while an administrator has it, eligible or not.
      plugin.directory.code = 'ENG1';
      const again = await renew(plugin);
      expect(again.status).toBe(409);
      expect(again.body.error.message).toContain('administrator');
      expect(await ends()).toBe(before);
    });

    it('approved, extends the current license: no seat, one audit row, one e-mail', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin, { duration: '3M' });
      const [held] = await licenses();
      const calls = assignCalls(plugin);
      // A full pool and someone waiting: a renewal takes no place.
      plugin.google.seats = 1;
      plugin.state.sent.length = 0;

      const res = await plugin.approve(id);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        outcome: 'ASSIGNED',
        status: 'ASSIGNED',
        decision: { decision: 'APPROVED', by: ME },
      });
      const after = await licenses();
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        id: held.id,
        request_id: held.request_id,
        source: held.source,
        duration_code: '3M',
      });
      expect(await ends()).toBe(before + 90 * DAY);
      expect(res.body.message).toContain(
        new Date(before + 90 * DAY).toISOString().slice(0, 10),
      );
      expect(assignCalls(plugin)).toBe(calls);
      expect(await db.knex('queue_entries')).toHaveLength(0);
      expect(
        (await plugin.groups.listMembers(GROUP)).map(m => m.email),
      ).toEqual([OTHER]);
      expect(await audits('request.approve')).toMatchObject([
        {
          actor: ME,
          target: OTHER,
          details_json: {
            requestId: id,
            renewal: {
              assignmentId: Number(held.id),
              from: new Date(before).toISOString(),
              to: new Date(before + 90 * DAY).toISOString(),
            },
          },
        },
      ]);
      expect((await mine(plugin)).activeLicense.renewalRequest).toMatchObject({
        outcome: 'APPROVED',
        decidedBy: ME,
      });

      expect((await plugin.approve(id)).status).toBe(409);
      await plugin.run('buffer-retry');
      const sent = await mails(plugin);
      expect(sent.map(m => m.event)).toEqual(['requestApproved']);
      expect(sent[0].text).toContain('renewal');
      expect(sent[0].text).toContain(
        new Date(before + 90 * DAY).toISOString().slice(0, 10),
      );
      expect(await ends()).toBe(before + 90 * DAY);
    });

    it('tries the approval e-mail again after a mail outage', async () => {
      const { plugin } = await holding();
      const id = await waiting(plugin);
      plugin.state.sent.length = 0;
      plugin.state.mailDown = true;
      await plugin.approve(id);
      await plugin.settled();
      plugin.state.mailDown = false;
      await db
        .knex('notification_outbox')
        .update({ next_attempt_at: new Date(0) });
      await plugin.run('buffer-retry');
      await new Promise(resolve => setTimeout(resolve, 100));
      expect((await mails(plugin)).map(m => m.event)).toEqual([
        'requestApproved',
      ]);
    });

    it('is extended once by two administrators at once', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin);
      const results = await Promise.all([
        plugin.approve(id),
        plugin.approve(id),
      ]);
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      expect(await ends()).toBe(before + 30 * DAY);
      expect(await audits('request.approve')).toHaveLength(1);
    });

    it('is extended once by a renewal and a decision at once', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin);
      plugin.directory.code = 'ENG1';
      const [approval, again] = await Promise.all([
        plugin.approve(id),
        renew(plugin),
      ]);
      expect(approval.status).toBe(200);
      expect(again.status).toBe(409);
      expect(await ends()).toBe(before + 30 * DAY);
    });

    it('is extended once by two renewals at once', async () => {
      const { plugin, before } = await holding();
      const results = await Promise.all([renew(plugin), renew(plugin)]);
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      expect(await ends()).toBe(before + 30 * DAY);
    });

    it('rejected, leaves the license as it was', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin);
      plugin.state.sent.length = 0;
      expect((await plugin.reject(id)).status).toBe(200);
      expect(await ends()).toBe(before);
      expect((await mine(plugin)).activeLicense.renewalRequest).toMatchObject({
        outcome: 'REJECTED',
        decidedBy: ME,
        decisionReason: 'not this year',
      });
      const [sent] = await mails(plugin);
      expect(sent.text).toContain('renewal');
      expect(sent.text).toContain('unchanged');
      expect(sent.text).not.toContain('submit a new request');
    });

    it('expired, leaves the license as it was', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin);
      plugin.state.sent.length = 0;
      await plugin.run('buffer-retry');
      await db
        .knex('escalation_expiry')
        .update({ active_since: new Date(Date.now() - 400 * DAY) });
      await db
        .knex('license_requests')
        .where({ id })
        .update({ escalated_at: new Date(Date.now() - 400 * DAY) });
      await plugin.run('buffer-retry');
      expect((await row(id)).status).toBe('EXPIRED');
      expect(await ends()).toBe(before);
      expect((await mine(plugin)).activeLicense.renewalRequest).toMatchObject({
        outcome: 'EXPIRED',
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      const [sent] = await mails(plugin);
      expect(sent.event).toBe('requestExpired');
      expect(sent.text).toContain('unchanged');
      expect(sent.text).not.toContain('submit a new request');
    });

    it('cannot be approved during an outage or for a person who left', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin);
      plugin.directory.down = true;
      expect((await plugin.approve(id)).status).toBe(503);
      plugin.directory.down = false;
      plugin.directory.gone.add(OTHER);
      expect((await plugin.approve(id)).status).toBe(409);
      expect((await row(id)).status).toBe('PENDING_ADMIN');
      expect(await ends()).toBe(before);
    });

    it('needs gca.admin.approvals.manage to be decided', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin);
      await plugin.stop();
      started.length = 0;
      const denied = await start({ ...withAnswers, denied: [MANAGE] });
      expect((await denied.approve(id)).status).toBe(403);
      expect((await denied.reject(id)).status).toBe(403);
      expect(await ends()).toBe(before);
    });

    it('decides nothing when the license ends during the approval', async () => {
      const { plugin } = await holding();
      const id = await waiting(plugin);
      await db.knex.raw(`
        CREATE FUNCTION end_it() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          UPDATE license_assignments SET ended_at = now(), end_reason = 'UNUSED';
          RETURN NEW;
        END $$;
        CREATE TRIGGER end_it BEFORE UPDATE OF decision ON license_requests
          FOR EACH ROW EXECUTE FUNCTION end_it();`);
      const res = await plugin.approve(id);
      expect(res.status).toBe(409);
      expect(res.body.error.details.reason).toBe('license-ended');
      expect(await row(id)).toMatchObject({
        status: 'PENDING_ADMIN',
        decision: null,
      });
      expect(await audits('request.approve')).toHaveLength(0);
    });

    it('follows the license to another order', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin);
      await db
        .knex('license_assignments')
        .update({ subscription_id: 'billingAccounts/BA/orders/order-2' });
      expect((await plugin.approve(id)).status).toBe(200);
      expect(await licenses()).toHaveLength(1);
      expect(await ends()).toBe(before + 30 * DAY);
    });

    it('rejected after the license ended, reads as any rejection', async () => {
      const { plugin } = await holding();
      const id = await waiting(plugin);
      await end();
      plugin.state.sent.length = 0;
      await plugin.reject(id);
      expect((await mails(plugin))[0].text).toContain('submit a new request');
    });

    it('a new request after the license ended is not a renewal', async () => {
      const { plugin } = await holding();
      plugin.directory.code = 'XXX999';
      const refused = await renew(plugin);
      await end();
      plugin.google.licensed.clear();
      const check = await plugin
        .post('/me/requests', OTHER)
        .send({ ...CHECK, answers: { team: 'Blue' } });
      expect(check.body.requestId).toBe(refused.body.requestId);
      expect(await row(refused.body.requestId)).toMatchObject({
        renewal_of: null,
        renewal_expires_at: null,
      });
    });

    it('can be made and rejected in shadow mode, not approved', async () => {
      const { plugin, before } = await holding();
      await plugin.stop();
      started.length = 0;
      const shadow = await start({ ...withAnswers, shadow: true });
      const id = await waiting(shadow);
      const res = await shadow.approve(id);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toContain('shadow');
      expect(await ends()).toBe(before);
      expect((await shadow.reject(id)).status).toBe(200);
      expect(await ends()).toBe(before);
    });
  });

  // Review of #137: an approval or a renewal extends only the license it was asked for, while it still runs.
  describe('the license ends before the answer', () => {
    const expire = () =>
      db
        .knex('license_assignments')
        .where({ user_email: OTHER })
        .whereNull('ended_at')
        .update({ expires_at: new Date(Date.now() - DAY) });
    /** The record of the license ended, as a removal leaves it, and Google without it. */
    const ended = async (plugin: Plugin) => {
      await end();
      plugin.google.licensed.delete(OTHER);
    };
    const endedAt = async (): Promise<Date> =>
      (
        await db
          .knex('license_assignments')
          .where({ user_email: OTHER })
          .orderBy('id')
          .first()
      ).ended_at;
    const entries = () =>
      db.knex('queue_entries').where({ status: 'WAITING' }).orderBy('id');
    const job = async (plugin: Plugin, name: string) => {
      await plugin.run(name);
      await plugin.settled();
    };
    /** A waiting renewal whose license the purge removes: the request that takes its place. */
    async function lapsed() {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      await expire();
      plugin.state.sent.length = 0;
      await job(plugin, 'purge');
      const [, , next] = await requests();
      return { plugin, old, id: Number(next?.id) };
    }
    /** ME asks for a license, after whoever waits already. */
    const meAsks = async (plugin: Plugin) => {
      plugin.directory.code = 'ENG1';
      const check = await plugin
        .post('/me/requests', ME)
        .send({ ...CHECK, answers: { team: 'Red' } });
      const res = await plugin.post(
        `/me/requests/${check.body.requestId}/submit`,
        ME,
      );
      return res.body.outcome as string;
    };

    it('closes the renewal and puts one request in its place, told in one e-mail', async () => {
      const { plugin, old, id } = await lapsed();
      const at = await endedAt();
      expect(await row(old)).toMatchObject({
        status: 'EXPIRED',
        decision: null,
        failure_reason: expect.stringContaining('license ended'),
      });
      expect(await row(id)).toMatchObject({
        status: 'PENDING_ADMIN',
        decision: null,
        renewal_of: null,
        license_ended_at: at,
        escalation_reason: WHY.reason,
        escalated_at: (await row(id)).created_at,
        form_answers_json: { team: 'Blue' },
      });
      expect(await entries()).toEqual([]);
      const told = await mails(plugin);
      expect(told.map(m => m.event)).toEqual(['removedExpired']);
      expect(told[0].text).toContain('waiting list');
      expect(told[0].text).toContain('administrator');
      expect(told[0].text).not.toContain('submit a new request');
      expect(await mails(plugin, ADMIN)).toEqual(
        expect.not.arrayContaining([
          expect.objectContaining({ event: 'adminNewEscalation' }),
        ]),
      );

      const list = await plugin.get('/admin/approvals', ME);
      expect(list.body.items).toMatchObject([
        { id, renewal: null, licenseEndedAt: at.toISOString() },
      ]);
      expect(list.body.total).toBe(1);
      expect(await mine(plugin)).toMatchObject({
        state: 'PENDING_ADMIN',
        licenseEndedAt: at.toISOString(),
      });
      expect(await audits('request.expire')).toMatchObject([{ target: OTHER }]);

      // Nothing more at the next runs.
      await job(plugin, 'buffer-retry');
      await job(plugin, 'purge');
      expect(await requests()).toHaveLength(3);
      expect(await mails(plugin)).toHaveLength(1);
    });

    it('never serves it without an administrator, and holds nobody back', async () => {
      const { plugin, id } = await lapsed();
      plugin.google.seats = 1;
      await job(plugin, 'queue');
      await job(plugin, 'buffer-retry');
      const res = await plugin.post(`/me/requests/${id}/submit`, OTHER);
      expect(res.body.outcome).not.toBe('ASSIGNED');
      expect(await license()).toBeUndefined();
      expect(await meAsks(plugin)).toBe('ASSIGNED');
    });

    it('gives no second place to who asks again', async () => {
      const { plugin, id } = await lapsed();
      await plugin
        .post('/me/requests', OTHER)
        .send({ ...CHECK, answers: { team: 'Blue' } });
      expect(await requests()).toHaveLength(3);
      expect(await row(id)).toMatchObject({ status: 'PENDING_ADMIN' });
    });

    it.each([
      ['before the end', 'ME'],
      ['after the end', 'OTHER'],
    ])(
      'approved, is served at the place of the end: behind who asked %s first',
      async (when, first) => {
        const { plugin } = await holding();
        await waiting(plugin);
        plugin.google.seats = 0;
        const asked: string[] = [];
        const askAt = async (moment: string) => {
          if (when === moment) asked.push(await meAsks(plugin));
        };
        await askAt('before the end');
        await ended(plugin);
        await job(plugin, 'buffer-retry');
        const [, , next] = await requests();
        await askAt('after the end');
        expect(asked).toEqual(['QUEUED']);

        const res = await plugin.approve(Number(next.id));
        expect(res.body.outcome).toBe('QUEUED');
        expect(await entries()).toHaveLength(2);
        const mineNow = (await entries()).find(e => e.user_email === OTHER);
        expect(mineNow.enqueued_at).toEqual(await endedAt());

        plugin.google.seats = 1;
        await job(plugin, 'queue');
        const served = await db
          .knex('license_assignments')
          .whereNull('ended_at')
          .pluck('user_email');
        expect(served).toEqual([first === 'ME' ? ME : OTHER]);
      },
    );

    it('approved with a free seat, gives one license', async () => {
      const { plugin, id } = await lapsed();
      const res = await plugin.approve(id);
      expect(res.body.outcome).toBe('ASSIGNED');
      expect(await licenses()).toHaveLength(2);
      expect((await license()).request_id).toBe(String(id));
    });

    it('refused, holds no place', async () => {
      const { plugin, id } = await lapsed();
      expect((await plugin.reject(id)).status).toBe(200);
      await job(plugin, 'buffer-retry');
      expect(await requests()).toHaveLength(3);
      expect(await entries()).toEqual([]);
      expect(await license()).toBeUndefined();
    });

    it('approved at the moment of the end, decides nothing and says where to decide', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      await ended(plugin);
      plugin.state.sent.length = 0;
      const calls = assignCalls(plugin);

      const res = await plugin.approve(old);
      expect(res.status).toBe(409);
      expect(res.body.error.details.reason).toBe('license-ended');
      expect(assignCalls(plugin)).toBe(calls);
      expect(await requests()).toHaveLength(3);
      const again = await plugin.approve(old);
      expect(again.status).toBe(409);
      expect(again.body.error.message).toContain('replaced');
      expect((await mails(plugin)).map(m => m.event)).toEqual([
        'removedUnused',
      ]);
    });

    it('is moved once by a job and an approval on two replicas at once', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      const other = await start(withAnswers);
      await ended(plugin);
      plugin.state.sent.length = 0;
      // Its own connections: the test pool is too small for the barrier and both replicas.
      const barrier = knexFactory({
        client: 'pg',
        connection: db.knex.client.config.connection,
        pool: { min: 0, max: 2 },
      });
      const lock = await holdPoolLock(barrier);
      const both = Promise.all([
        other.approve(old),
        plugin.run('buffer-retry'),
      ]);
      await waitForLockWaiters(barrier, 2);
      await lock.release();
      const [approval] = await both;
      await barrier.destroy();
      await plugin.settled();
      await other.settled();
      expect(approval.status).toBe(409);
      expect(await requests()).toHaveLength(3);
      expect(await license()).toBeUndefined();
      expect(
        [...plugin.state.sent, ...other.state.sent].filter(m => m.to === OTHER),
      ).toHaveLength(1);
    });

    it('moves what was already waiting for an ended license, once', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      // As a version before this one left it: ended weeks ago.
      await db
        .knex('license_assignments')
        .where({ user_email: OTHER })
        .update({
          ended_at: new Date(Date.now() - 20 * DAY),
          end_reason: 'EXPIRED',
        });
      plugin.state.sent.length = 0;
      await job(plugin, 'buffer-retry');
      await job(plugin, 'buffer-retry');
      const [, , next] = await requests();
      expect(next.license_ended_at).toEqual(await endedAt());
      expect((await row(old)).status).toBe('EXPIRED');
      expect((await mails(plugin)).map(m => m.event)).toEqual([
        'removedExpired',
      ]);
    });

    const failReplacing = () =>
      db.knex.raw(`
        CREATE FUNCTION no_replace() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.license_ended_at IS NOT NULL THEN RAISE 'not now'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER no_replace BEFORE INSERT ON license_requests
          FOR EACH ROW EXECUTE FUNCTION no_replace();`);
    const events = async (plugin: Plugin, to = OTHER) =>
      (await mails(plugin, to)).map(m => m.event);

    it.each([
      ['just ended', 0],
      ['ended long before the upgrade', 400],
    ])(
      'gives the new request the full delay and names the day (%s)',
      async (_, daysAgo) => {
        const { plugin } = await holding();
        const old = await waiting(plugin);
        await job(plugin, 'buffer-retry');
        await db
          .knex('escalation_expiry')
          .update({ active_since: new Date(Date.now() - 500 * DAY) });
        await db
          .knex('license_requests')
          .where({ id: old })
          .update({ escalated_at: new Date(Date.now() - 450 * DAY) });
        await ended(plugin);
        await db
          .knex('license_assignments')
          .where({ user_email: OTHER })
          .update({ ended_at: new Date(Date.now() - daysAgo * DAY) });
        plugin.state.sent.length = 0;
        const from = Date.now();
        await job(plugin, 'buffer-retry');
        await job(plugin, 'buffer-retry');

        const [, , next] = await requests();
        expect(next.status).toBe('PENDING_ADMIN');
        expect(next.escalated_at.getTime()).toBeGreaterThanOrEqual(from);
        const list = await plugin.get('/admin/approvals', ME);
        const until: string = list.body.items[0].expiresAt;
        expect(Date.parse(until)).toBeGreaterThan(from);
        const [told, ...others] = await mails(plugin);
        expect(others).toEqual([]);
        expect(told.text).toContain(
          `agree before ${until.slice(0, 10)}, or the request expires`,
        );
        expect(told.text).not.toContain('nothing to submit');
      },
    );

    it('names no day when requests never expire', async () => {
      const { plugin } = await holding({
        policy: { questions: QUESTIONS, escalationTimeoutDays: 0 },
      });
      await waiting(plugin);
      await ended(plugin);
      plugin.state.sent.length = 0;
      await job(plugin, 'buffer-retry');
      const [told] = await mails(plugin);
      expect(told.text).toContain('has to agree before a license');
      expect(told.text).not.toContain('expires');
    });

    it('removed by an administrator, closes the renewal and replaces nothing', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      await db.knex('license_assignments').where({ user_email: OTHER }).update({
        ended_at: new Date(),
        end_reason: 'ADMIN_REMOVAL',
        ended_by: ADMIN,
      });
      plugin.google.licensed.delete(OTHER);
      plugin.state.sent.length = 0;
      await job(plugin, 'buffer-retry');
      await job(plugin, 'buffer-retry');

      expect(await requests()).toHaveLength(2);
      expect(await row(old)).toMatchObject({
        status: 'ABANDONED',
        closed_by: ADMIN,
      });
      expect(await events(plugin)).toEqual(['removedAdmin']);
      expect((await mails(plugin))[0].text).toContain(
        'renewal request is closed',
      );
      expect((await mine(plugin)).lastFailure).toContain('removed');
      expect((await plugin.get('/admin/approvals', ME)).body.total).toBe(0);
      const res = await plugin.approve(old);
      expect(res.status).toBe(409);
      expect(await license()).toBeUndefined();
    });

    it('removed by an administrator, an approval at that moment closes it too', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      await ended(plugin);
      await db
        .knex('license_assignments')
        .where({ user_email: OTHER })
        .update({ end_reason: 'ADMIN_REMOVAL', ended_by: ADMIN });
      const res = await plugin.approve(old);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toContain('the request is closed');
      expect(await requests()).toHaveLength(2);
    });

    it('rejected at the moment of the end, is replaced by nothing', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      await ended(plugin);
      plugin.state.sent.length = 0;
      expect((await plugin.reject(old)).status).toBe(200);
      await job(plugin, 'buffer-retry');
      expect(await requests()).toHaveLength(2);
      expect(await events(plugin)).toEqual(['requestRejected']);
    });

    it('approved, then held, keeps the place of the end', async () => {
      const { plugin, id } = await lapsed();
      // Approved, and not processed yet: the approval resumes, and the directory holds it then.
      await db
        .knex('license_requests')
        .where({ id })
        .update({
          decision: 'APPROVED',
          decided_at: new Date(Date.now() + DAY),
          decision_by: ADMIN,
        });
      plugin.directory.gone.add(OTHER);
      await job(plugin, 'buffer-retry');
      expect(await row(id)).toMatchObject({ status: 'QUEUED' });
      expect((await row(id)).held_at).not.toBeNull();
      plugin.directory.gone.clear();
      plugin.google.seats = 0;
      await job(plugin, 'queue');
      expect((await row(id)).held_at).toBeNull();
      expect((await entries())[0].enqueued_at).toEqual(await endedAt());
    });

    it('replaces the alert the administrators have not received yet', async () => {
      const { plugin } = await holding();
      plugin.state.mailDown = true;
      const old = await waiting(plugin);
      await ended(plugin);
      await job(plugin, 'buffer-retry');
      plugin.state.mailDown = false;
      const [, , next] = await requests();
      const unsent = await db
        .knex('notification_outbox')
        .where({ event_type: 'adminNewEscalation' })
        .whereNull('done_at')
        .pluck('request_id');
      expect(unsent.map(Number)).not.toContain(old);
      expect(unsent.map(Number)).toContain(Number(next.id));
    });

    it('announces nothing again when the alert had gone out', async () => {
      const { plugin } = await holding();
      await waiting(plugin);
      expect(await events(plugin, ADMIN)).toHaveLength(1);
      await ended(plugin);
      await job(plugin, 'buffer-retry');
      expect(await events(plugin, ADMIN)).toHaveLength(1);
    });

    it('tells the person once when the replacement fails, then goes through', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      await failReplacing();
      await expire();
      plugin.state.sent.length = 0;
      await job(plugin, 'purge');
      expect(await license()).toBeUndefined();
      expect((await row(old)).status).toBe('PENDING_ADMIN');
      expect(await mails(plugin)).toEqual([]);
      // Logged, and the job goes on.
      await job(plugin, 'buffer-retry');
      expect(plugin.state.logged.join(' ')).toContain('not replaced');
      expect(
        await db.knex('job_runs').where({ job_name: 'buffer-retry' }),
      ).toEqual([expect.objectContaining({ status: 'OK' })]);

      await db.knex.raw('DROP TRIGGER no_replace ON license_requests');
      await job(plugin, 'buffer-retry');
      expect(await events(plugin)).toEqual(['removedExpired']);
      expect(await requests()).toHaveLength(3);
    });

    it('leaves the renewal of who is licensed again', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      const [first] = await licenses();
      await ended(plugin);
      const { id: _, ...again } = first;
      await db.knex('license_assignments').insert(again);
      await job(plugin, 'buffer-retry');
      expect(await requests()).toHaveLength(2);
      expect((await row(old)).status).toBe('PENDING_ADMIN');
    });

    it('leaves a renewal already decided', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      await ended(plugin);
      await db
        .knex('license_requests')
        .where({ id: old })
        .update({ decision: 'APPROVED', processing_until: new Date(2e12) });
      await job(plugin, 'buffer-retry');
      expect(await requests()).toHaveLength(2);
    });

    it('leaves a renewal decided while it was about to be replaced', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      await ended(plugin);
      const barrier = knexFactory({
        client: 'pg',
        connection: db.knex.client.config.connection,
        pool: { min: 0, max: 2 },
      });
      const lock = await holdPoolLock(barrier);
      const run = plugin.run('buffer-retry');
      await waitForLockWaiters(barrier, 1);
      await barrier('license_requests')
        .where({ id: old })
        .update({ decision: 'APPROVED', processing_until: new Date(2e12) });
      await lock.release();
      await run;
      await barrier.destroy();
      expect(await requests()).toHaveLength(2);
      expect((await row(old)).status).toBe('PENDING_ADMIN');
    });

    it('answers LOCKED to an approval while the pool stays busy', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      await ended(plugin);
      const lock = await holdPoolLock(db.knex);
      const res = await plugin.approve(old);
      await lock.release();
      expect(res.status).toBe(423);
      expect(res.body.error).toMatchObject({ code: 'LOCKED' });
      expect((await row(old)).status).toBe('PENDING_ADMIN');
    }, 30_000);

    it('waits while the license is still recorded, whatever Google says', async () => {
      const { plugin } = await holding();
      const old = await waiting(plugin);
      plugin.google.licensed.delete(OTHER);
      await job(plugin, 'buffer-retry');
      expect(await requests()).toHaveLength(2);
      expect(await row(old)).toMatchObject({ status: 'PENDING_ADMIN' });
    });
  });

  describe('what can still be extended', () => {
    const expire = () =>
      db
        .knex('license_assignments')
        .where({ user_email: OTHER })
        .update({ expires_at: new Date(Date.now() - 1000) });

    it('refuses to approve once the license has expired, and after its removal as well', async () => {
      const { plugin } = await holding();
      const id = await waiting(plugin);
      await expire();
      const until = await ends();
      plugin.state.sent.length = 0;

      const res = await plugin.approve(id);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toContain('expired');
      expect(await ends()).toBe(until);
      expect(await row(id)).toMatchObject({
        status: 'PENDING_ADMIN',
        decision: null,
      });
      expect(await audits('request.approve')).toHaveLength(0);
      expect(await mails(plugin)).toEqual([]);

      await end();
      plugin.google.licensed.clear();
      expect((await plugin.approve(id)).status).toBe(409);
      expect(await licenses()).toHaveLength(1);
    });

    it('refuses to renew a license that has expired', async () => {
      const { plugin } = await holding();
      await expire();
      const until = await ends();
      const res = await renew(plugin);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toContain('expired');
      expect(await ends()).toBe(until);
      expect(await audits('license.renew')).toHaveLength(0);
    });

    it('refuses to renew a license that expires while it is checked', async () => {
      const state = { expiring: false };
      const { plugin } = await holding({
        rules: [
          {
            id: 'slow',
            order: 1,
            async evaluate() {
              if (state.expiring)
                await new Promise(resolve => setTimeout(resolve, 2500));
              return { eligible: true };
            },
          },
        ],
      });
      await db
        .knex('license_assignments')
        .where({ user_email: OTHER })
        .update({ expires_at: new Date(Date.now() + 2000) });
      const until = await ends();
      state.expiring = true;
      const res = await renew(plugin);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toContain('expired');
      expect(await ends()).toBe(until);
    });

    it('refuses to approve when the license was renewed since the renewal was asked for', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin);
      // What a replica of the previous version does: the extension alone.
      const renewed = before + 30 * DAY;
      await db
        .knex('license_assignments')
        .where({ user_email: OTHER })
        .update({ expires_at: new Date(renewed) });

      const res = await plugin.approve(id);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toContain('renewed');
      expect(await ends()).toBe(renewed);
      expect(await row(id)).toMatchObject({
        status: 'PENDING_ADMIN',
        decision: null,
      });
      expect(await audits('request.approve')).toHaveLength(0);
      expect((await plugin.reject(id)).status).toBe(200);
    });

    // Issue #138: the dialog must not promise an extension that the server will refuse.
    it('says on the request that the license was renewed since', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin);
      const detail = async () =>
        (await plugin.get(`/admin/approvals/${id}`, ME)).body.renewal;
      expect(await detail()).toEqual({
        licenseEndsAt: new Date(before).toISOString(),
      });
      await db
        .knex('license_assignments')
        .where({ user_email: OTHER })
        .update({ expires_at: new Date(before + 30 * DAY) });
      expect(await detail()).toEqual({
        licenseEndsAt: new Date(before + 30 * DAY).toISOString(),
        renewedSince: true,
      });
    });

    it('gives the rules the last answers of a holder whose license has no request', async () => {
      const seen: unknown[] = [];
      const { plugin, before } = await holding({
        rules: [
          {
            id: 'spy',
            order: 1,
            async evaluate(input) {
              seen.push(input.formAnswers);
              return { eligible: true };
            },
          },
        ],
      });
      // As a license moved by an order switch or brought by an import.
      await db
        .knex('license_assignments')
        .where({ user_email: OTHER })
        .update({ request_id: null });
      seen.length = 0;
      expect((await renew(plugin)).body.outcome).toBe('RENEWED');
      expect(seen).toEqual([{ team: 'Blue' }]);
      expect(await ends()).toBe(before + 30 * DAY);
    });

    // The purge reads Google after it read the licenses: what is extended meanwhile is not removed.
    it.each(['renewal', 'approval'] as const)(
      'is not removed by the purge that read it before its %s',
      async way => {
        const { plugin } = await holding();
        const id = way === 'approval' ? await waiting(plugin) : 0;
        const soon = new Date(Date.now() + 3000);
        await db
          .knex('license_assignments')
          .where({ user_email: OTHER })
          .update({ expires_at: soon });
        if (id)
          await db
            .knex('license_requests')
            .where({ id })
            .update({ renewal_expires_at: soon });
        const google = jest.mocked(global.fetch);
        const answer = google.getMockImplementation()!;
        let extended: number | undefined;
        google.mockImplementation(async (input, init) => {
          if (
            extended === undefined &&
            String(input).includes('enumerateLicensedUsers')
          ) {
            extended = 0;
            const res = await (id ? plugin.approve(id) : renew(plugin));
            extended = res.status;
            // The old end passes before Google answers.
            await new Promise(resolve =>
              setTimeout(resolve, soon.getTime() - Date.now() + 100),
            );
          }
          return answer(input, init);
        });

        expect(await plugin.run('purge')).toMatchObject({
          status: 'OK',
          summary: { expired: 0, failed: 0 },
        });
        expect(extended).toBe(200);
        expect(await ends()).toBe(soon.getTime() + 30 * DAY);
        expect(plugin.google.licensed).toContain(OTHER);
      },
      30_000,
    );
  });

  // Issue #140: a busy pool is said as such, and every refusal names its reason.
  describe('the answer of a refusal', () => {
    const idle = async (): Promise<unknown> => undefined;
    const reason = async (res: Promise<{ status: number; body: any }>) => {
      const { status, body } = await res;
      return [status, body.error?.details?.reason];
    };

    it.each(['extension', 'refusal'] as const)(
      'answers LOCKED while the pool stays busy (%s)',
      async path => {
        const { plugin, before } = await holding();
        if (path === 'refusal') plugin.directory.code = 'XXX999';
        const lock = await holdPoolLock(db.knex);
        const res = await renew(plugin);
        await lock.release();
        expect(res.status).toBe(423);
        expect(res.body.error).toMatchObject({ code: 'LOCKED' });
        expect(res.body.error.message).toMatch(/try again/);
        expect(await ends()).toBe(before);
        expect(await requests()).toHaveLength(1);
      },
      30_000,
    );

    it.each(['escalate', 'withdraw'] as const)(
      'answers LOCKED to %s a refused renewal while the pool stays busy',
      async act => {
        const { plugin } = await holding();
        plugin.directory.code = 'XXX999';
        const id = (await renew(plugin)).body.requestId;
        const lock = await holdPoolLock(db.knex);
        const res =
          act === 'escalate'
            ? await escalateIt(plugin, id)
            : await plugin.post(`/me/requests/${id}/withdraw`, OTHER);
        await lock.release();
        expect(res.status).toBe(423);
        expect((await row(id)).status).toBe('DIRECTORY_KO');
      },
      30_000,
    );

    it.each([
      ['license-changed', false],
      ['license-changed', true],
      ['other-request-open', true],
    ] as const)(
      'names what happened while it was checked: %s (refused: %s)',
      async (name, refuse) => {
        const state = { run: idle };
        const { plugin, before } = await holding({
          rules: [
            {
              id: 'meanwhile',
              order: 1,
              async evaluate() {
                await state.run();
                return refuse && state.run !== idle
                  ? { eligible: false, reasonCode: 'OWN', message: 'No.' }
                  : { eligible: true };
              },
            },
          ],
        });
        state.run =
          name === 'license-changed'
            ? () =>
                db
                  .knex('license_assignments')
                  .update({ expires_at: new Date(before + DAY) })
            : () =>
                db.knex('license_requests').insert({
                  user_email: OTHER,
                  status: 'QUEUED',
                  duration_code: '1M',
                });
        expect(await reason(renew(plugin))).toEqual([409, name]);
      },
    );

    it('names why a renewal cannot be made', async () => {
      const { plugin, before } = await holding();
      const set = (expiresAt: number) =>
        db
          .knex('license_assignments')
          .where({ user_email: OTHER })
          .update({ expires_at: new Date(expiresAt) });
      await set(Date.now() + 300 * DAY);
      expect(await reason(renew(plugin))).toEqual([409, 'renewal-not-open']);
      await set(Date.now() - 1000);
      expect(await reason(renew(plugin))).toEqual([409, 'license-expired']);
      await set(before);
      await waiting(plugin);
      expect(await reason(renew(plugin))).toEqual([409, 'renewal-waiting']);
      await end();
      expect(await reason(renew(plugin))).toEqual([409, 'no-license']);
    });

    it('names why an approved renewal cannot extend the license', async () => {
      const { plugin, before } = await holding();
      const id = await waiting(plugin);
      const set = (expiresAt: number) =>
        db
          .knex('license_assignments')
          .where({ user_email: OTHER })
          .update({ expires_at: new Date(expiresAt) });
      await set(before + DAY);
      expect(await reason(plugin.approve(id))).toEqual([
        409,
        'license-renewed',
      ]);
      await set(Date.now() - 1000);
      expect(await reason(plugin.approve(id))).toEqual([
        409,
        'license-expired',
      ]);
    });
  });

  // Issue #140: the purge reads Google after the licenses, then reminds.
  describe('the expiry reminder', () => {
    const due = async (plugin: Plugin) => {
      await db
        .knex('license_assignments')
        .where({ user_email: OTHER })
        .update({
          assigned_at: new Date(Date.now() - 100 * DAY),
          expires_at: new Date(Date.now() + 5 * DAY),
          last_usage_at: new Date(),
        });
      plugin.state.sent.length = 0;
    };
    const reminders = async (plugin: Plugin) =>
      (await mails(plugin)).filter(m => m.event === 'expiryReminder');

    it('is sent for a license about to end', async () => {
      const { plugin } = await holding();
      await due(plugin);
      expect(await plugin.run('purge')).toMatchObject({ status: 'OK' });
      expect(await reminders(plugin)).toHaveLength(1);
    });

    it.each(['still held', 'ended during the run'])(
      'warns of inactivity only a license %s',
      async how => {
        const { plugin } = await holding();
        await db
          .knex('license_assignments')
          .where({ user_email: OTHER })
          .update({
            assigned_at: new Date(Date.now() - 100 * DAY),
            expires_at: new Date(Date.now() + 100 * DAY),
            last_usage_at: new Date(Date.now() - 6 * DAY),
          });
        plugin.state.sent.length = 0;
        const google = jest.mocked(global.fetch);
        const answer = google.getMockImplementation()!;
        let done = false;
        google.mockImplementation(async (input, init) => {
          if (!done && String(input).includes('enumerateLicensedUsers')) {
            done = true;
            if (how !== 'still held') await end();
          }
          return answer(input, init);
        });
        expect(await plugin.run('purge')).toMatchObject({ status: 'OK' });
        expect(
          (await mails(plugin)).filter(m => m.event === 'idleWarning'),
        ).toHaveLength(how === 'still held' ? 1 : 0);
      },
    );

    it.each(['renewal', 'removal'] as const)(
      'is not sent when a %s overtook the run',
      async way => {
        const { plugin } = await holding();
        await due(plugin);
        const google = jest.mocked(global.fetch);
        const answer = google.getMockImplementation()!;
        let done: string | undefined;
        google.mockImplementation(async (input, init) => {
          if (!done && String(input).includes('enumerateLicensedUsers')) {
            done = 'overtaking';
            done =
              way === 'renewal'
                ? (await renew(plugin)).body.outcome
                : String(await end());
          }
          return answer(input, init);
        });
        expect(await plugin.run('purge')).toMatchObject({ status: 'OK' });
        expect(done).toBe(way === 'renewal' ? 'RENEWED' : '1');
        expect(await reminders(plugin)).toEqual([]);
      },
    );
  });
});
