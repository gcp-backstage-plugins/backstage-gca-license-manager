// Closing a waiting or delayed request while things happen meanwhile, and leaving the waiting list, through the
// started plugin, live (issues #98, #99, #143). ME administers, OTHER asks.
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { failAuditOf } from './__testUtils__/auditFailure';
import {
  holdAnswer,
  NEW_ORDER,
  newOrderUsers,
  switchOrder,
} from './__testUtils__/googleRaces';
import { holdPoolLock, waitForLockWaiters } from './__testUtils__/poolBarrier';
import {
  answered,
  GROUP,
  ME,
  ORDER,
  OTHER,
  StartOptions,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';
import { startWithWaiting } from './__testUtils__/waiting';

const ENUMERATE = 'enumerateLicensedUsers';
const REASON = 'Not needed anymore';

describeWithDatabase('closing a request that waits (PostgreSQL 16)', () => {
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
    const plugin = await startWithWaiting(db.knex, options);
    started.push(plugin);
    return plugin;
  }
  type Plugin = Awaited<ReturnType<typeof start>>;

  const remove = (plugin: Plugin, id: number) =>
    plugin.post(`/admin/queue/${id}/remove`).send({ reason: REASON });
  const abandon = (plugin: Plugin, id: number) =>
    plugin.post(`/admin/buffer/${id}/abandon`).send({ reason: REASON });
  const retry = (plugin: Plugin, id: number) =>
    plugin.post(`/admin/buffer/${id}/retry`);
  const leave = (plugin: Plugin) => plugin.del('/me/queue', OTHER);
  /** Sends the request now: supertest waits for `then`. */
  const sent = <T>(test: PromiseLike<T>) => Promise.resolve(test.then(r => r));
  const members = async (plugin: Plugin) =>
    (await plugin.groups.listMembers(GROUP)).map(m => m.email);
  const licenses = () => db.knex('license_assignments').whereNull('ended_at');
  const queueEntry = (id: number) =>
    db.knex('queue_entries').where({ id }).first();
  /** The members of the access group, as the simulated client holds them. */
  const groupSet = (plugin: Plugin): Set<string> =>
    (plugin.groups as any).state.get(GROUP);
  /** Every later addition to the group is refused, until the returned function is called. */
  const failGroupWrites = (
    plugin: Plugin,
    error: Error = new Error('the group write is refused'),
  ) => {
    // gcp-core keeps the client's own write methods: the group itself refuses.
    const spy = jest.spyOn(groupSet(plugin), 'add').mockImplementation(() => {
      throw error;
    });
    return { spy, repair: () => spy.mockRestore() };
  };

  describe('the order switched while Google was asked', () => {
    it.each([
      ['removal', 'queue'],
      ['abandon', 'buffer'],
    ] as const)(
      'a %s asks the new order, and records nothing the old one said',
      async (_, kind) => {
        const plugin = await start();
        const { entryId, requestId } = await plugin[kind]();
        plugin.google.licensed.add(OTHER);
        const google = holdAnswer(ENUMERATE);
        newOrderUsers([]);
        const answer = sent(
          (kind === 'queue' ? remove : abandon)(plugin, entryId),
        );
        await google.arrived;
        await switchOrder(db.knex);
        google.release();
        const res = await answer;
        expect(res.body.outcome).toBe('CLOSED');
        expect((await plugin.request(requestId)).status).toBe('ABANDONED');
        expect(await licenses()).toEqual([]);
      },
    );

    it('records on the new order what only the new one gave', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.queue();
      const google = holdAnswer(ENUMERATE);
      newOrderUsers([OTHER]);
      const answer = sent(remove(plugin, entryId));
      await google.arrived;
      await switchOrder(db.knex);
      google.release();
      expect((await answer).body.outcome).toBe('LICENSED');
      expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
      expect(await licenses()).toMatchObject([
        { user_email: OTHER, subscription_id: NEW_ORDER },
      ]);
    });

    it('records nothing on an order switched to just before the record', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.queue();
      plugin.google.licensed.add(OTHER);
      newOrderUsers([]);
      const google = holdAnswer(ENUMERATE);
      const answer = sent(remove(plugin, entryId));
      await google.arrived;
      const lock = await holdPoolLock(db.knex);
      google.release();
      await waitForLockWaiters(db.knex, 1);
      await switchOrder(db.knex);
      await lock.release();
      expect((await answer).body.outcome).toBe('CLOSED');
      expect((await plugin.request(requestId)).status).toBe('ABANDONED');
      expect(await licenses()).toEqual([]);
      const [audit] = await plugin.audits('queue.remove');
      expect(audit.details_json).not.toHaveProperty('licensedAtGoogle');
    });
  });

  describe('a license found at Google whose access cannot be given', () => {
    it.each([
      ['removal', 'queue'],
      ['abandon', 'buffer'],
    ] as const)(
      'is recorded by a %s all the same, and said; the access follows',
      async (_, kind) => {
        const plugin = await start();
        const { entryId, requestId } = await plugin[kind]();
        await plugin.groups.removeMember(GROUP, OTHER);
        plugin.google.licensed.add(OTHER);
        const { repair } = failGroupWrites(plugin);
        const res = await (kind === 'queue' ? remove : abandon)(
          plugin,
          entryId,
        );
        expect(res.status).toBe(200);
        expect(res.body.outcome).toBe('LICENSED');
        expect(res.body.message).toMatch(/access could not be given/);
        expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
        expect(await licenses()).toMatchObject([{ user_email: OTHER }]);
        repair();
        plugin.google.seats = 5;
        await plugin.run('subscription-refresh');
        expect(await members(plugin)).toContain(OTHER);
      },
    );

    it.each(['the retry job', 'Retry now'])(
      'is recorded by %s at the last attempt instead of ending the request',
      async who => {
        const plugin = await start();
        const { entryId, requestId } = await plugin.buffer();
        await db
          .knex('buffer_entries')
          .where({ id: entryId })
          .update({ attempts: 29 });
        plugin.google.licensed.add(OTHER);
        await plugin.groups.removeMember(GROUP, OTHER);
        const { spy } = failGroupWrites(plugin);
        if (who === 'Retry now') await retry(plugin, entryId);
        else await plugin.run('buffer-retry');
        expect(spy).toHaveBeenCalled();
        expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
        expect(await licenses()).toMatchObject([{ user_email: OTHER }]);
      },
    );

    const timeout = () =>
      Object.assign(new Error('the group write timed out'), {
        name: 'TimeoutError',
      });

    it('is recorded by a removal also when the access write only timed out', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.queue();
      plugin.google.licensed.add(OTHER);
      failGroupWrites(plugin, timeout());
      expect((await remove(plugin, entryId)).body.outcome).toBe('LICENSED');
      expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
    });

    it.each([
      [0, 'BUFFERED'],
      [29, 'ASSIGNED'],
    ])(
      'after %d attempts, a retry whose access write times out leaves it %s',
      async (attempts, status) => {
        const plugin = await start();
        const { entryId, requestId } = await plugin.buffer();
        await db
          .knex('buffer_entries')
          .where({ id: entryId })
          .update({ attempts });
        await plugin.groups.removeMember(GROUP, OTHER);
        plugin.google.licensed.add(OTHER);
        failGroupWrites(plugin, timeout());
        await retry(plugin, entryId);
        expect((await plugin.request(requestId)).status).toBe(status);
      },
    );

    it('alerts the administrators when the access is refused', async () => {
      const plugin = await start();
      const { entryId } = await plugin.queue();
      plugin.google.licensed.add(OTHER);
      failGroupWrites(
        plugin,
        new GcpCoreError('FORBIDDEN', 'not allowed on the group'),
      );
      expect((await remove(plugin, entryId)).body.outcome).toBe('LICENSED');
      expect(await plugin.audits('google.access.refused')).toHaveLength(1);
    });

    it('keeps the request, and says why, when the record itself cannot be written', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.queue();
      plugin.google.licensed.add(OTHER);
      await failAuditOf(db.knex, 'queue.remove');
      const res = await remove(plugin, entryId);
      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe('UNRECORDED');
      expect(await plugin.request(requestId)).toMatchObject({
        status: 'QUEUED',
        processing_until: null,
      });
      expect((await queueEntry(entryId)).status).toBe('WAITING');
      expect(await licenses()).toEqual([]);
    });

    it('keeps the request, and says why, when its duration is not offered anymore', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.queue();
      plugin.google.licensed.add(OTHER);
      await db
        .knex('license_requests')
        .where({ id: requestId })
        .update({ duration_code: '9Y' });
      const res = await remove(plugin, entryId);
      expect(res.body.outcome).toBe('UNRECORDED');
      expect(res.body.message).toContain('9Y');
      expect((await plugin.request(requestId)).status).toBe('QUEUED');
      expect((await queueEntry(entryId)).status).toBe('WAITING');
    });
  });

  // #145: what the answer said stays true at the next runs.
  describe('a license at Google whose duration is not offered anymore', () => {
    const keptFor = async (kind: 'queue' | 'buffer') => {
      const plugin = await start();
      const at = await plugin[kind]();
      plugin.google.licensed.add(OTHER);
      await db
        .knex('license_requests')
        .where({ id: at.requestId })
        .update({ duration_code: '9Y' });
      const res = answered(
        await (kind === 'queue' ? remove : abandon)(plugin, at.entryId),
      );
      expect(res.outcome).toBe('UNRECORDED');
      plugin.google.seats = 5;
      return { plugin, ...at };
    };
    const attempts = async () =>
      (await db.knex('buffer_entries').first('attempts')).attempts;

    it('is still kept after a queue run, which serves the next person', async () => {
      const { plugin, requestId, entryId } = await keptFor('queue');
      const next = await plugin.stored('next@example.com', 'QUEUED');
      const run = await plugin.run('queue');
      expect(run.status).toBe('OK');
      expect((await plugin.request(requestId)).status).toBe('QUEUED');
      expect((await queueEntry(entryId)).status).toBe('WAITING');
      expect((await plugin.request(next.requestId)).status).toBe('ASSIGNED');
    });

    it.each(['the retry job', 'Retry now'])(
      'is still kept after %s, with no attempt counted',
      async who => {
        const { plugin, requestId, entryId } = await keptFor('buffer');
        const before = await attempts();
        const gave =
          who === 'Retry now'
            ? answered(await retry(plugin, entryId)).outcome
            : (await plugin.run('buffer-retry')).status;
        expect(gave).toBe(who === 'Retry now' ? 'KEPT' : 'OK');
        expect((await plugin.request(requestId)).status).toBe('BUFFERED');
        expect(await attempts()).toBe(before);
      },
    );

    it('is kept by the retry job while Google cannot say', async () => {
      const { plugin, requestId } = await keptFor('buffer');
      plugin.google.down = true;
      await plugin.run('buffer-retry');
      expect((await plugin.request(requestId)).status).toBe('BUFFERED');
    });

    it('ends as before when Google does not license the person', async () => {
      const { plugin, requestId } = await keptFor('buffer');
      plugin.google.licensed.delete(OTHER);
      await plugin.run('buffer-retry');
      expect((await plugin.request(requestId)).status).toBe('FAILED');
    });
  });

  describe('the request was lost while Google was asked', () => {
    const expire = (id: number) =>
      db
        .knex('license_requests')
        .where({ id })
        .update({ processing_until: new Date(Date.now() - 1000) });

    it.each([
      ['removal', 'queue', 'queue'],
      ['abandon', 'buffer', 'buffer-retry'],
    ] as const)(
      'a %s closes nothing that a job has assigned meanwhile',
      async (_, kind, job) => {
        const plugin = await start();
        const { entryId, requestId } = await plugin[kind]();
        plugin.google.seats = 5;
        const google = holdAnswer(ENUMERATE);
        const answer = sent(
          (kind === 'queue' ? remove : abandon)(plugin, entryId),
        );
        await google.arrived;
        await expire(requestId);
        await plugin.run(job);
        google.release();
        const res = await answer;
        expect(res.status).toBe(409);
        expect(res.body.error.message).toMatch(/nothing was changed/);
        expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
        expect(await plugin.audits('queue.remove')).toEqual([]);
        expect(await plugin.audits('buffer.abandon')).toEqual([]);
      },
    );

    it.each([false, true])(
      'closes nothing that another run took and let go (licensed: %s)',
      async licensed => {
        const plugin = await start();
        const { entryId, requestId } = await plugin.queue();
        if (licensed) plugin.google.licensed.add(OTHER);
        const google = holdAnswer(ENUMERATE);
        const answer = sent(remove(plugin, entryId));
        await google.arrived;
        await db
          .knex('license_requests')
          .where({ id: requestId })
          .update({ processing_until: null });
        google.release();
        const res = await answer;
        expect(res.status).toBe(409);
        expect(res.body.error.message).toMatch(/nothing was changed/);
        expect((await plugin.request(requestId)).status).toBe('QUEUED');
        expect((await queueEntry(entryId)).status).toBe('WAITING');
      },
    );
  });

  describe('leaving the waiting list (#143)', () => {
    it('records a license Google already gave, and says so', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.queue();
      plugin.google.licensed.add(OTHER);
      const res = await leave(plugin);
      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe('ASSIGNED');
      expect(res.body.message).toMatch(/already/);
      expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
      expect((await queueEntry(entryId)).status).toBe('SERVED');
      expect(await licenses()).toMatchObject([{ user_email: OTHER }]);
      expect(await plugin.audits('queue.leave')).toMatchObject([
        { actor: OTHER, target: OTHER },
      ]);
    });

    it('changes nothing while Google cannot say, and says to try again', async () => {
      const plugin = await start();
      const { requestId } = await plugin.queue();
      plugin.google.down = true;
      const res = await leave(plugin);
      expect(res.status).toBe(503);
      expect(res.body.error.message).toMatch(/try again/);
      expect(await plugin.request(requestId)).toMatchObject({
        status: 'QUEUED',
        processing_until: null,
      });
    });

    it('leaves when Google gave nothing', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.queue();
      const res = await leave(plugin);
      expect(res.body.outcome).toBe('LEFT_QUEUE');
      expect(await plugin.request(requestId)).toMatchObject({
        status: 'ABANDONED',
        closed_by: null,
        processing_until: null,
      });
      expect((await queueEntry(entryId)).status).toBe('LEFT');
    });

    it('asks again after an order switch', async () => {
      const plugin = await start();
      await plugin.queue();
      plugin.google.licensed.add(OTHER);
      const google = holdAnswer(ENUMERATE);
      newOrderUsers([]);
      const answer = sent(leave(plugin));
      await google.arrived;
      await switchOrder(db.knex);
      google.release();
      expect((await answer).body.outcome).toBe('LEFT_QUEUE');
      expect(await licenses()).toEqual([]);
    });

    it('waits for no job or administrator that holds the request', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.queue();
      const google = holdAnswer(ENUMERATE);
      const answer = sent(remove(plugin, entryId));
      await google.arrived;
      const res = await leave(plugin);
      google.release();
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/being processed/);
      expect((await answer).body.outcome).toBe('CLOSED');
      expect((await plugin.request(requestId)).closed_by).toBe(ME);
    });

    it('rolls a removal back when the person left meanwhile', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.queue();
      const google = holdAnswer(ENUMERATE);
      const answer = sent(remove(plugin, entryId));
      await google.arrived;
      // The claim ran out: the person can leave.
      await db
        .knex('license_requests')
        .where({ id: requestId })
        .update({ processing_until: new Date(Date.now() - 1000) });
      expect((await leave(plugin)).body.outcome).toBe('LEFT_QUEUE');
      google.release();
      expect((await answer).status).toBe(409);
      expect((await plugin.request(requestId)).closed_by).toBeNull();
      expect((await queueEntry(entryId)).status).toBe('LEFT');
      expect(await plugin.audits('queue.remove')).toEqual([]);
      expect(await plugin.mails('requestCancelled')).toEqual([]);
    });
  });

  describe('what a closing keeps', () => {
    it("leaves a manager's group access", async () => {
      const plugin = await start();
      const { entryId } = await plugin.queue();
      await plugin.groups.addMember(GROUP, OTHER);
      jest
        .spyOn(plugin.groups, 'listMembers')
        .mockResolvedValue([
          { email: OTHER, roles: ['MEMBER', 'MANAGER'] } as any,
        ]);
      expect((await remove(plugin, entryId)).status).toBe(200);
      expect(groupSet(plugin).has(OTHER)).toBe(true);
    });

    it.each(['a license', 'a reserved seat'])(
      'leaves the group access of somebody who has %s',
      async what => {
        const plugin = await start();
        const { entryId } = await plugin.queue();
        await plugin.groups.addMember(GROUP, OTHER);
        if (what === 'a license')
          await db.knex('license_assignments').insert({
            user_email: OTHER,
            subscription_id: ORDER,
            source: 'ADMIN',
            duration_code: '1M',
            assigned_at: new Date(),
            expires_at: new Date(Date.now() + 86_400_000),
          });
        else
          await db.knex('license_requests').insert({
            user_email: OTHER,
            status: 'ASSIGNED',
            duration_code: '1M',
            reserved_at: new Date(),
          });
        expect((await remove(plugin, entryId)).status).toBe(200);
        expect(await members(plugin)).toContain(OTHER);
      },
    );

    it("marks the administrator's own request in the audit", async () => {
      const plugin = await start();
      const mine = await plugin.stored(ME, 'QUEUED');
      const theirs = await plugin.stored('a@example.com', 'QUEUED');
      // No seat, so that the list is not served between the two removals.
      plugin.google.seats = 0;
      answered(await remove(plugin, mine.entryId));
      answered(await remove(plugin, theirs.entryId));
      expect(
        (await plugin.audits('queue.remove')).map(
          a => a.details_json.ownRequest,
        ),
      ).toEqual([true, false]);
    });

    it('says that a delayed request, not a waiting one, was closed', async () => {
      const plugin = await start();
      const { entryId } = await plugin.queue();
      await remove(plugin, entryId);
      const [mail] = await plugin.mails('requestCancelled');
      expect(mail.text).toContain('waiting list');
      expect(mail.text).not.toContain('delayed request');
    });

    it('keeps in shadow mode a request whose license Google already gave', async () => {
      const plugin = await start({ shadow: true });
      const { entryId, requestId } = await plugin.stored(OTHER, 'QUEUED');
      plugin.google.licensed.add(OTHER);
      const res = await remove(plugin, entryId);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/shadow mode/);
      expect(await plugin.request(requestId)).toMatchObject({
        status: 'QUEUED',
        processing_until: null,
      });
    });

    it('closes while no order is current', async () => {
      const plugin = await start();
      const { entryId } = await plugin.stored('a@example.com', 'QUEUED');
      await db.knex('subscriptions').update({ is_current: false });
      expect(answered(await remove(plugin, entryId)).outcome).toBe('CLOSED');
    });

    it('changes nothing while the license pool stays locked', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.queue();
      const lock = await holdPoolLock(db.knex);
      const res = await remove(plugin, entryId);
      await lock.release();
      expect(res.status).toBe(423);
      expect(await plugin.request(requestId)).toMatchObject({
        status: 'QUEUED',
        processing_until: null,
      });
    }, 40_000);

    it.each([
      ['removal', 'queue'],
      ['abandon', 'buffer'],
    ] as const)(
      'serves the waiting list after a %s gave a seat back',
      async (_, kind) => {
        const plugin = await start();
        const closed = await plugin[kind]();
        const next = await plugin.stored('next@example.com', 'QUEUED');
        plugin.google.seats = 5;
        await (kind === 'queue' ? remove : abandon)(plugin, closed.entryId);
        for (let i = 0; i < 100; i++) {
          if ((await plugin.request(next.requestId)).status === 'ASSIGNED')
            break;
          await new Promise(r => setTimeout(r, 30));
        }
        expect((await plugin.request(next.requestId)).status).toBe('ASSIGNED');
      },
    );
  });
});
