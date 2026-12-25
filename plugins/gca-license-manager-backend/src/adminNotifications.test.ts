// What the administrators are told (issue #94) and what a request a job ends as FAILED says (issue #43), through the started plugin, live, with fakes at the Google,
// directory, groups and mail boundaries only.
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { GcaNotification } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import {
  CHECK,
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ME,
  ORDER,
  OTHER,
  StartOptions,
  startPlugin,
  CHECKED,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const ADMINS = 'gca-admins@example.com';
const SUPERS = 'gca-supers@example.com';
const NESTED = 'gca-admins-nested@example.com';
const ALICE = 'alice.admin@example.com';
const BOB = 'bob.admin@example.com';
const CAROL = 'carol.admin@example.com';
const ROOT = 'root.super@example.com';
const ROLES = { roles: { adminGroups: [ADMINS], superAdminGroups: [SUPERS] } };
const ESCALATION = {
  orgUnit: 'Unit A',
  project: 'Project B',
  reason: 'I need it\nfor a <b>migration</b> project',
  comment: 'Before March',
};

function fakeMail() {
  const state = {
    sent: [] as GcaNotification[],
    down: false,
    /** Deliveries wait until `release()`. */
    hung: undefined as undefined | Promise<void>,
    /** Deliveries of one event wait; `waiting` counts those in hand. */
    held: undefined as undefined | { event: string; until: Promise<void> },
    waiting: 0,
    /** Addresses whose delivery always fails. */
    refused: new Set<string>(),
  };
  return {
    state,
    provider: {
      id: 'test-mail',
      async send(m: GcaNotification) {
        await state.hung;
        if (state.held?.event === m.event) {
          state.waiting++;
          await state.held.until;
        }
        if (state.down || m.to.some(a => state.refused.has(a)))
          throw new Error('mail server down');
        state.sent.push(m);
      },
    },
  };
}

const MINUTE = 60 * 1000;
const realNow = Date.now.bind(Date);

/** A promise the test ends itself, for a mail server or a group read that does not answer. */
function hang() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => {
    release = resolve;
  });
  return { promise, release };
}

describeWithDatabase('administrator notifications (PostgreSQL 16)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  const stops: Array<() => Promise<void>> = [];
  let elapsed = 0;
  /** Moves the clock the retries and the group cache read. */
  const later = (ms: number) => {
    elapsed += ms;
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + elapsed);
  };
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
    elapsed = 0;
    jest.restoreAllMocks();
    await db.drop();
  });

  async function start(opts: Partial<StartOptions> = {}) {
    const google = fakeGoogle();
    const groups = createSimulatedCloudIdentityGroupsClient({
      [GROUP]: [],
      [ADMINS]: [ALICE, NESTED, ROOT],
      [NESTED]: [BOB],
      [SUPERS]: [ROOT],
    });
    const mail = fakeMail();
    const directory = fakeDirectory();
    const plugin = await startPlugin(
      {
        knex: db.knex,
        notifications: mail.provider,
        config: ROLES,
        ...opts,
      },
      { directory, groups },
    );
    const to = (event: string) =>
      mail.state.sent
        .filter(m => m.event === event)
        .map(m => m.to[0])
        .sort();
    const text = (event: string, email: string) =>
      mail.state.sent.find(m => m.event === event && m.to[0] === email)?.text;
    stops.push(plugin.stop);
    // E-mails leave after the answer: each call here waits for them.
    const post = (path: string, email?: string) => ({
      send: async (body?: object) => {
        const res = await plugin.post(path, email).send(body);
        await plugin.settled();
        return res;
      },
    });
    const run = async (job: string) => {
      const res = await plugin.run(job);
      await plugin.settled();
      return res;
    };
    return {
      ...plugin,
      post,
      run,
      raw: plugin,
      google,
      groups,
      mail,
      directory,
      to,
      text,
    };
  }

  /** The simulated groups, `down` ones refusing their read. */
  const refusing = (
    groups: ReturnType<typeof createSimulatedCloudIdentityGroupsClient>,
    ...down: string[]
  ) => {
    const real = createSimulatedCloudIdentityGroupsClient({
      [GROUP]: [],
      [ADMINS]: [ALICE, NESTED, ROOT],
      [NESTED]: [BOB],
      [SUPERS]: [ROOT],
    });
    return jest.spyOn(groups, 'listMembers').mockImplementation(async g => {
      if (down.includes(g)) throw new Error(`cannot read ${g}`);
      return real.listMembers(g);
    });
  };

  const insert = async (table: string, row: Record<string, unknown>) =>
    Number((await db.knex(table).insert(row).returning('id'))[0].id);

  const escalate = async (
    post: Awaited<ReturnType<typeof start>>['post'],
    email = ME,
  ) => {
    const id = await insert('license_requests', {
      user_email: email,
      status: 'DIRECTORY_KO',
      ...CHECKED,
      duration_code: '1M',
      dir_reason: 'Your code is not allowed',
    });
    return post(`/me/requests/${id}/escalate`, email).send(ESCALATION);
  };

  const journal = (event: string) =>
    db
      .knex('notifications')
      .where({ event_type: event })
      .orderBy(['recipient', 'id']);

  describe('an escalation (#94)', () => {
    it('is e-mailed to each administrator, nested groups included, super admins excluded', async () => {
      const { post, to, text } = await start({
        config: {
          ...ROLES,
          links: { adminGuide: 'https://docs.portal.test/admin' },
        },
      });
      expect((await escalate(post)).body.outcome).toBe('PENDING_ADMIN');
      expect(to('adminNewEscalation')).toEqual([ALICE, BOB]);
      const body = text('adminNewEscalation', ALICE)!;
      expect(body).toContain(ME);
      expect(body).toContain('Your code is not allowed');
      expect(body).toContain('Unit A');
      expect(body).toContain('Project B');
      expect(body).toContain('Before March');
      // Typed text stays indented under its label: it cannot pose as a line of the message.
      expect(body).toContain('\n    I need it\n    for a <b>migration</b>');
      expect(body).toMatch(
        /Administrator guide: https:\/\/docs\.portal\.test\/admin\s*$/,
      );
      expect(to('requestEscalated')).toEqual([ME]);
    });

    it('reads catalog group references too, nested groups included', async () => {
      const entity = (
        kind: string,
        name: string,
        email: string | undefined,
        relations: Array<[string, string]>,
      ) => ({
        apiVersion: 'backstage.io/v1alpha1',
        kind,
        metadata: { name, namespace: 'default' },
        spec: email ? { profile: { email } } : { type: 'team' },
        relations: relations.map(([type, targetRef]) => ({ type, targetRef })),
      });
      const { post, to } = await start({
        config: {
          roles: {
            adminGroups: ['group:default/gca-admins'],
            superAdminGroups: ['group:default/gca-supers'],
          },
        },
        entities: [
          entity('Group', 'gca-admins-nested', undefined, [
            ['childOf', 'group:default/gca-admins'],
          ]),
          entity('User', 'carol', CAROL, [
            ['memberOf', 'group:default/gca-admins'],
          ]),
          entity('User', 'bob', BOB, [
            ['memberOf', 'group:default/gca-admins-nested'],
          ]),
          entity('User', 'root', ROOT, [
            ['memberOf', 'group:default/gca-admins'],
            ['memberOf', 'group:default/gca-supers'],
          ]),
        ],
      });
      await escalate(post);
      expect(to('adminNewEscalation')).toEqual([BOB, CAROL]);
    });

    it('reads the groups once, not at each escalation', async () => {
      const { post, groups, to } = await start();
      const read = jest.spyOn(groups, 'listMembers');
      await escalate(post);
      await escalate(post, OTHER);
      expect(to('adminNewEscalation')).toHaveLength(4);
      expect(read.mock.calls.map(c => c[0]).sort()).toEqual(
        [ADMINS, NESTED, SUPERS].sort(),
      );
    });

    it('still succeeds, and claims nothing sent, when a group read fails', async () => {
      const { post, groups, to } = await start();
      const read = jest
        .spyOn(groups, 'listMembers')
        .mockRejectedValue(new Error('HTTP 403'));
      expect((await escalate(post)).body.outcome).toBe('PENDING_ADMIN');
      expect(read).toHaveBeenCalled();
      expect(to('adminNewEscalation')).toEqual([]);
      expect(await journal('adminNewEscalation')).toEqual([]);
      expect(to('requestEscalated')).toEqual([ME]);
    });

    it('tells the other administrators when one cannot be reached', async () => {
      const { post, mail, to } = await start();
      mail.state.refused.add(ALICE);
      await escalate(post);
      expect(to('adminNewEscalation')).toEqual([BOB]);
      expect(await journal('adminNewEscalation')).toMatchObject([
        { recipient: ALICE, status: 'FAILED' },
        { recipient: BOB, status: 'SENT' },
      ]);
    });

    it('is journalled and not sent in shadow mode', async () => {
      const { post, mail } = await start({ shadow: true });
      await escalate(post);
      expect(mail.state.sent).toEqual([]);
      expect(await journal('adminNewEscalation')).toMatchObject([
        { recipient: ALICE, status: 'SHADOW_SKIPPED' },
        { recipient: BOB, status: 'SHADOW_SKIPPED' },
      ]);
    });

    it('reads no group when the event is switched off', async () => {
      const { post, groups, to } = await start({
        config: {
          ...ROLES,
          notifications: { events: { adminNewEscalation: false } },
        },
      });
      const read = jest.spyOn(groups, 'listMembers');
      await escalate(post);
      expect(to('adminNewEscalation')).toEqual([]);
      expect(read).not.toHaveBeenCalled();
    });

    it('tells those it can read when a nested group cannot be read, the others later, each once', async () => {
      const { post, run, groups, to } = await start();
      const read = refusing(groups, NESTED);
      await escalate(post);
      expect(to('adminNewEscalation')).toEqual([ALICE]);
      read.mockRestore();
      later(6 * MINUTE);
      await run('queue');
      expect(to('adminNewEscalation')).toEqual([ALICE, BOB]);
    });

    it('still tells the administrators when the super admin group was never read', async () => {
      const { post, groups, to } = await start();
      refusing(groups, SUPERS);
      await escalate(post);
      // Nobody's exclusion can be checked: the escalation is not left unseen.
      expect(to('adminNewEscalation')).toEqual([ALICE, BOB, ROOT]);
    });

    it('keeps excluding the super admins it read last when their group cannot be read', async () => {
      const { post, groups, to } = await start();
      await escalate(post);
      await db.knex('license_requests').update({ status: 'ABANDONED' });
      refusing(groups, SUPERS);
      later(20 * MINUTE);
      await escalate(post);
      expect(to('adminNewEscalation')).toEqual([ALICE, ALICE, BOB, BOB]);
    });

    it('answers without waiting for the group read', async () => {
      const { raw, groups, to } = await start();
      const slow = hang();
      jest.spyOn(groups, 'listMembers').mockImplementation(async () => {
        await slow.promise;
        return [];
      });
      const id = await insert('license_requests', {
        user_email: ME,
        status: 'DIRECTORY_KO',
        ...CHECKED,
        duration_code: '1M',
      });
      const res = await raw
        .post(`/me/requests/${id}/escalate`)
        .send(ESCALATION)
        .timeout(3000);
      expect(res.body.outcome).toBe('PENDING_ADMIN');
      expect(to('adminNewEscalation')).toEqual([]);
      slow.release();
    });

    // Issue #140: a pass left running after the stop wrote to a database already closed.
    it('is finished before the plugin stops', async () => {
      const plugin = await start();
      const slow = hang();
      plugin.mail.state.held = {
        event: 'adminNewEscalation',
        until: slow.promise,
      };
      const id = await insert('license_requests', {
        user_email: ME,
        status: 'DIRECTORY_KO',
        ...CHECKED,
        duration_code: '1M',
      });
      await plugin.raw.post(`/me/requests/${id}/escalate`).send(ESCALATION);
      while (plugin.mail.state.waiting < 2)
        await new Promise(resolve => setTimeout(resolve, 10));
      let stopped = false;
      const stopping = plugin.raw.stop().then(() => {
        stopped = true;
      });
      stops.splice(0);
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(stopped).toBe(false);
      slow.release();
      await stopping;
      expect(plugin.to('adminNewEscalation')).toEqual([ALICE, BOB]);
      expect(
        await db.knex('notification_outbox').whereNull('done_at'),
      ).toHaveLength(0);
    });

    it('is not lost when the process stops before it is sent', async () => {
      const first = await start();
      const slow = hang();
      jest.spyOn(first.groups, 'listMembers').mockImplementation(async () => {
        await slow.promise;
        throw new Error('stopped');
      });
      const id = await insert('license_requests', {
        user_email: ME,
        status: 'DIRECTORY_KO',
        ...CHECKED,
        duration_code: '1M',
      });
      await first.raw.post(`/me/requests/${id}/escalate`).send(ESCALATION);
      slow.release();
      await first.raw.stop();
      stops.splice(0);
      const second = await start();
      later(6 * MINUTE);
      await second.run('queue');
      expect(second.to('adminNewEscalation')).toEqual([ALICE, BOB]);
    });

    it('is sent later when the mail server is down', async () => {
      const { post, run, mail, to } = await start();
      mail.state.down = true;
      await escalate(post);
      mail.state.down = false;
      later(6 * MINUTE);
      await run('queue');
      expect(to('adminNewEscalation')).toEqual([ALICE, BOB]);
    });

    it('is not tried again for someone removed from the group since', async () => {
      const { post, run, groups, mail, to } = await start();
      mail.state.refused.add(BOB);
      await escalate(post);
      groups.state.get(NESTED)!.delete(BOB);
      mail.state.refused.clear();
      later(20 * MINUTE);
      await run('queue');
      expect(to('adminNewEscalation')).toEqual([ALICE]);
    });

    it('compares addresses whatever their case', async () => {
      const { post, to } = await start({
        config: {
          roles: {
            adminGroups: ['group:default/gca-admins'],
            superAdminGroups: [SUPERS],
          },
        },
        entities: ['Root.Super@Example.com', 'Carol.Admin@Example.com'].map(
          (email, i) => ({
            apiVersion: 'backstage.io/v1alpha1',
            kind: 'User',
            metadata: { name: `admin-${i}`, namespace: 'default' },
            spec: { profile: { email } },
            relations: [
              { type: 'memberOf', targetRef: 'group:default/gca-admins' },
            ],
          }),
        ),
      });
      await escalate(post);
      expect(to('adminNewEscalation')).toEqual([CAROL]);
    });

    it('sends each administrator at most 10 alerts an hour, the last one saying so', async () => {
      const { post, mail } = await start();
      for (let i = 0; i < 12; i++) {
        expect((await escalate(post)).body.outcome).toBe('PENDING_ADMIN');
        // Decided meanwhile: the same person can ask again.
        await db.knex('license_requests').update({ status: 'ABANDONED' });
      }
      const mine = mail.state.sent.filter(m => m.to[0] === ALICE);
      expect(mine).toHaveLength(10);
      expect(mine[9].text).toContain('further ones are not e-mailed');
      expect(mine[8].text).not.toContain('further ones are not e-mailed');
      expect(
        (await journal('adminNewEscalation')).filter(
          r => r.recipient === ALICE,
        ),
      ).toHaveLength(12);
    });
  });

  describe('Google refuses the plugin (#101)', () => {
    /** A submission kept because a call is refused. */
    async function refused(opts: Partial<StartOptions> = {}, email = ME) {
      const s = await start(opts);
      await db.knex('subscriptions').insert({
        id: ORDER,
        state: 'ACTIVE',
        is_current: true,
        seats_total: 5,
      });
      await db
        .knex('allowed_eligibility_codes')
        .insert({ code: 'eng1', added_by: 'system:test' });
      s.google.refusePool = 403;
      const check = await s.post('/me/requests', email).send(CHECK);
      const id = check.body.requestId as number;
      const submit = await s.post(`/me/requests/${id}/submit`, email).send();
      expect(submit.body).toMatchObject({ outcome: 'QUEUED' });
      return { ...s, id };
    }

    it('the administrators are e-mailed once per refused call', async () => {
      const { run, to, text, id, google } = await refused();
      expect(to('adminAccessRefused')).toEqual([ALICE, BOB]);
      const body = text('adminAccessRefused', ALICE)!;
      expect(body).toContain('orders.getLicensePool: HTTP 403');
      expect(body).toContain(`#${id}`);
      expect(body).not.toContain(ME);
      await run('queue');
      expect(to('adminAccessRefused')).toEqual([ALICE, BOB]);
      // Another call refused at the same request is another alert.
      google.refusePool = undefined;
      google.refuseAssign = 403;
      await run('queue');
      expect(to('adminAccessRefused')).toEqual([ALICE, ALICE, BOB, BOB]);
    });

    it('nobody is e-mailed when the event is switched off', async () => {
      const { to } = await refused({
        config: {
          ...ROLES,
          notifications: { events: { adminAccessRefused: false } },
        },
      });
      expect(to('adminAccessRefused')).toEqual([]);
      expect(
        await db
          .knex('notification_outbox')
          .where({ event_type: 'adminAccessRefused' }),
      ).toEqual([]);
    });
  });

  describe('a request a job ends as FAILED (#43)', () => {
    const queued = async (email = ME) => {
      const id = await insert('license_requests', {
        user_email: email,
        status: 'QUEUED',
        duration_code: '1M',
        dir_outcome: 'OK',
        dir_provider: 'hr-system',
        dir_provider_at: new Date(),
        dir_checked_at: new Date(),
        queued_at: new Date(),
      });
      await insert('queue_entries', {
        request_id: id,
        user_email: email,
        priority: 0,
        enqueued_at: new Date(),
      });
      return id;
    };
    const current = () =>
      db.knex('subscriptions').insert({
        id: ORDER,
        state: 'ACTIVE',
        is_current: true,
        seats_total: 5,
      });
    const row = (id: number) =>
      db.knex('license_requests').where({ id }).first();

    it('by the waiting list: the requester and the administrators are told, once', async () => {
      const { run, google, to, text } = await start();
      await current();
      const id = await queued();
      google.assignStatus = 400;
      await run('queue');
      expect((await row(id)).status).toBe('FAILED');
      await run('buffer-retry');
      await run('queue');
      expect(to('requestFailed')).toEqual([ALICE, BOB, ME].sort());
      expect(text('requestFailed', ME)).toContain('could not be completed');
      expect(text('requestFailed', ALICE)).toContain(ME);
      expect(text('requestFailed', ALICE)).toContain(`#${id}`);
    });

    it('by the retries running out', async () => {
      const { run, google, to } = await start();
      await current();
      const id = await insert('license_requests', {
        user_email: ME,
        status: 'BUFFERED',
        duration_code: '1M',
        dir_outcome: 'OK',
        dir_provider: 'hr-system',
        dir_provider_at: new Date(),
        dir_checked_at: new Date(),
        buffered_at: new Date(),
        credentials_at: new Date(),
      });
      await insert('buffer_entries', {
        request_id: id,
        user_email: ME,
        stage: 'LICENSE',
        attempts: 29,
      });
      google.assignStatus = 503;
      await run('buffer-retry');
      expect((await row(id)).status).toBe('FAILED');
      expect(to('requestFailed')).toEqual([ALICE, BOB, ME].sort());
    });

    it('never makes a job wait for the mail server', async () => {
      const { raw, google, mail } = await start();
      await current();
      const id = await queued();
      google.assignStatus = 400;
      const slow = hang();
      mail.state.hung = slow.promise;
      await raw.run('queue');
      expect((await row(id)).status).toBe('FAILED');
      slow.release();
    }, 20_000);

    it('tries a mail server down again later and later, not at every pass', async () => {
      const { run, google, mail } = await start();
      await current();
      await queued();
      google.assignStatus = 400;
      mail.state.down = true;
      const passes = async () => {
        await run('queue');
        await run('buffer-retry');
        await run('queue');
        return (await journal('requestFailed')).length;
      };
      expect(await passes()).toBe(3);
      later(6 * MINUTE);
      expect(await passes()).toBe(6);
      later(6 * MINUTE);
      expect(await passes()).toBe(6);
    });

    it('tells the administrators missed by a partial read later, each once', async () => {
      const { run, google, groups, to } = await start();
      await current();
      await queued();
      google.assignStatus = 400;
      const read = refusing(groups, NESTED);
      await run('queue');
      expect(to('requestFailed')).toEqual([ALICE, ME]);
      read.mockRestore();
      later(6 * MINUTE);
      await run('buffer-retry');
      expect(to('requestFailed')).toEqual([ALICE, BOB, ME]);
    });

    const failed = (over: Record<string, unknown>) =>
      insert('license_requests', {
        user_email: ME,
        status: 'FAILED',
        duration_code: '1M',
        ...over,
      });
    const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * MINUTE);

    it('covers an approved request that never waited', async () => {
      const { run, to } = await start();
      await failed({
        decision: 'APPROVED',
        escalated_at: daysAgo(1),
        completed_at: new Date(),
      });
      await run('buffer-retry');
      expect(to('requestFailed')).toEqual([ALICE, BOB, ME]);
    });

    it.each([
      [6, [ALICE, BOB, ME]],
      [8, []],
    ])('looks %i days back at most 7', async (days, told) => {
      const { run, to } = await start();
      await failed({ queued_at: daysAgo(days), completed_at: daysAgo(days) });
      await run('buffer-retry');
      expect(to('requestFailed')).toEqual(told);
    });

    it('is sent later, once, when the mail server is down at that moment', async () => {
      const { run, google, mail, to } = await start();
      await current();
      const id = await queued();
      google.assignStatus = 400;
      mail.state.down = true;
      await run('queue');
      expect((await row(id)).status).toBe('FAILED');
      expect(mail.state.sent).toEqual([]);
      mail.state.down = false;
      later(6 * MINUTE);
      await run('buffer-retry');
      await run('buffer-retry');
      expect(to('requestFailed')).toEqual([ALICE, BOB, ME].sort());
    });

    it('tells the requester when no administrator is found, and them once one is', async () => {
      const { run, google, groups, to } = await start();
      await current();
      await queued();
      google.assignStatus = 400;
      const read = jest
        .spyOn(groups, 'listMembers')
        .mockRejectedValue(new Error('HTTP 503'));
      await run('queue');
      expect(to('requestFailed')).toEqual([ME]);
      read.mockRestore();
      later(6 * MINUTE);
      await run('buffer-retry');
      expect(to('requestFailed')).toEqual([ALICE, BOB, ME].sort());
    });

    it('is not sent for the failure the user saw on their own submission', async () => {
      const { run, to } = await start();
      await insert('license_requests', {
        user_email: ME,
        status: 'FAILED',
        duration_code: '1M',
        completed_at: new Date(),
      });
      await run('buffer-retry');
      expect(to('requestFailed')).toEqual([]);
    });

    it('is journalled and not sent in shadow mode', async () => {
      const { run, mail } = await start({ shadow: true });
      const id = await queued();
      await db
        .knex('license_requests')
        .where({ id })
        .update({ status: 'FAILED', completed_at: new Date() });
      await run('buffer-retry');
      await run('buffer-retry');
      expect(mail.state.sent).toEqual([]);
      expect(await journal('requestFailed')).toHaveLength(3);
    });
  });
});
