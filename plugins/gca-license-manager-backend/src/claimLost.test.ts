// A worker whose claim ran out, and was taken, assigns nothing and counts nothing: every caller that assigns after a
// wait on Google, through the started plugin, live (review of #142). ME administers, OTHER asks.
import { holdAnswer } from './__testUtils__/googleRaces';
import { CHECK, GROUP, OTHER } from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';
import { startWithWaiting } from './__testUtils__/waiting';

const ENUMERATE = 'enumerateLicensedUsers';
const POOL = /order-1\/licensePool$/;
const ASSIGN = 'licensePool:assign';

describeWithDatabase(
  'a claim lost before the assignment (PostgreSQL 16)',
  () => {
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

    async function start() {
      const plugin = await startWithWaiting(db.knex);
      started.push(plugin);
      return plugin;
    }
    type Plugin = Awaited<ReturnType<typeof start>>;

    /** Another worker's claim: not the one the worker under test took. */
    const THEIRS = new Date('2099-01-01T00:00:00Z');
    const takeOver = (id: number) =>
      db.knex('license_requests').where({ id }).update({
        processing_until: THEIRS,
      });
    /** The claim is taken as the access is recorded, after the grant and before the assignment. */
    const takeOverAfterTheGrant = () =>
      db.knex.raw(`
      CREATE FUNCTION take_over() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.processing_until = timestamptz '2099-01-01T00:00:00Z';
        RETURN NEW;
      END $$;
      CREATE TRIGGER take_over BEFORE UPDATE OF credentials_at ON license_requests
        FOR EACH ROW WHEN (OLD.credentials_at IS NULL AND NEW.credentials_at IS NOT NULL)
        EXECUTE FUNCTION take_over();`);
    const sent = <T>(test: PromiseLike<T>) =>
      Promise.resolve(test.then(r => r));
    const licenses = () => db.knex('license_assignments').whereNull('ended_at');
    const attempts = async () =>
      (await db.knex('buffer_entries').first('attempts'))?.attempts;

    async function expectNothingAssigned(
      plugin: Plugin,
      id: number,
      status: string,
      calls: number,
    ) {
      expect(plugin.google.assignCalls).toHaveLength(calls);
      expect(await licenses()).toEqual([]);
      expect(await plugin.request(id)).toMatchObject({
        status,
        // The other worker's claim is left to it.
        processing_until: THEIRS,
      });
      expect(await plugin.mails('licenseAssigned')).toEqual([]);
      expect(await plugin.mails('requestFailed')).toEqual([]);
    }

    it('the retry job assigns nothing once an abandon closed the request', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.buffer();
      const calls = plugin.google.assignCalls.length;
      const google = holdAnswer(ENUMERATE);
      const job = sent(plugin.run('buffer-retry'));
      await google.arrived;
      // Past its two minutes.
      await db
        .knex('license_requests')
        .where({ id: requestId })
        .update({ processing_until: new Date(Date.now() - 1000) });
      const res = await plugin
        .post(`/admin/buffer/${entryId}/abandon`)
        .send({ reason: 'Not needed' });
      expect(res.body.outcome).toBe('CLOSED');
      google.release();
      const run = await job;
      expect(run.summary).not.toHaveProperty('error');
      expect(plugin.google.assignCalls).toHaveLength(calls);
      expect(await licenses()).toEqual([]);
      expect((await plugin.request(requestId)).status).toBe('ABANDONED');
      expect(await plugin.mails('licenseAssigned')).toEqual([]);
    });

    it.each(['the retry job', 'Retry now'])(
      '%s assigns nothing when its claim was taken',
      async who => {
        const plugin = await start();
        const { entryId, requestId } = await plugin.buffer();
        const calls = plugin.google.assignCalls.length;
        const before = await attempts();
        await plugin.groups.removeMember(GROUP, OTHER);
        const google = holdAnswer(ENUMERATE);
        const work = sent(
          who === 'Retry now'
            ? plugin.post(`/admin/buffer/${entryId}/retry`)
            : plugin.run('buffer-retry'),
        );
        await google.arrived;
        await takeOver(requestId);
        google.release();
        const res: any = await work;
        // Retry now says so, the job counts no error.
        expect([res.status, res.summary?.error]).toEqual(
          who === 'Retry now' ? [409, undefined] : ['OK', undefined],
        );
        await expectNothingAssigned(plugin, requestId, 'BUFFERED', calls);
        expect(await attempts()).toBe(before);
        // Nor is the access given.
        expect(await plugin.groups.listMembers(GROUP)).toEqual([]);
      },
    );

    it('counts no attempt for a failed assignment whose claim was taken', async () => {
      const plugin = await start();
      const { requestId } = await plugin.buffer();
      const before = await attempts();
      plugin.google.assignStatus = 503;
      const google = holdAnswer(ASSIGN);
      const job = sent(plugin.run('buffer-retry'));
      await google.arrived;
      await takeOver(requestId);
      google.release();
      const run = await job;
      expect(run.summary).not.toHaveProperty('BUFFERED');
      expect(await attempts()).toBe(before);
    });

    it('the queue job reserves and assigns nothing when its claim was taken', async () => {
      const plugin = await start();
      const { requestId } = await plugin.queue();
      plugin.google.seats = 5;
      const calls = plugin.google.assignCalls.length;
      const google = holdAnswer(POOL);
      const job = sent(plugin.run('queue'));
      await google.arrived;
      await takeOver(requestId);
      google.release();
      expect((await job).status).toBe('OK');
      await expectNothingAssigned(plugin, requestId, 'QUEUED', calls);
      expect((await plugin.request(requestId)).reserved_at).toBeNull();
    });

    it('the queue job assigns nothing when its claim was taken during the grant', async () => {
      const plugin = await start();
      const { requestId } = await plugin.queue();
      plugin.google.seats = 5;
      const calls = plugin.google.assignCalls.length;
      await takeOverAfterTheGrant();
      await plugin.run('queue');
      await expectNothingAssigned(plugin, requestId, 'QUEUED', calls);
    });

    it('an approval assigns nothing when its claim was taken', async () => {
      const plugin = await start();
      const id = await plugin.escalate();
      await takeOverAfterTheGrant();
      const res = await plugin.post(`/admin/approvals/${id}/approve`).send({});
      expect(res.body.outcome).toBe('PROCESSING');
      await expectNothingAssigned(plugin, id, 'PENDING_ADMIN', 0);
    });

    it("the person's own submission assigns nothing when its claim was taken", async () => {
      const plugin = await start();
      const check = await plugin.post('/me/requests', OTHER).send(CHECK);
      const id = check.body.requestId;
      await takeOverAfterTheGrant();
      const res = await plugin.post(`/me/requests/${id}/submit`, OTHER);
      expect(res.status).toBe(409);
      await expectNothingAssigned(plugin, id, 'DRAFT', 0);
      expect(await plugin.groups.listMembers(GROUP)).toHaveLength(1);
    });
  },
);
