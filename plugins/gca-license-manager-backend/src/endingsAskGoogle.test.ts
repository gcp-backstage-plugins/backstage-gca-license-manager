// A directory refusal asks Google before it closes a waiting or delayed request, and a `queue` run passes over a
// request held by an administrator's action (issue #145). Through the started plugin, live.
import { answered, OTHER } from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';
import { startWithWaiting } from './__testUtils__/waiting';

const NEXT = 'next.person@example.com';

describeWithDatabase(
  'other endings of a waiting request (PostgreSQL 16)',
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
    type How = 'the queue job' | 'the buffer-retry job' | 'Retry now';
    const HOWS: How[] = ['the queue job', 'the buffer-retry job', 'Retry now'];

    /** OTHER waits, their check must be done again and the directory now refuses them. */
    async function refusedWhileWaiting(plugin: Plugin, how: How) {
      const at = await plugin[how === 'the queue job' ? 'queue' : 'buffer']();
      await db.knex('license_requests').update({ dir_provider: 'simulated' });
      plugin.directory.noCode.add(OTHER);
      plugin.google.seats = 5;
      return at;
    }

    async function act(plugin: Plugin, how: How, entryId: number) {
      if (how === 'Retry now')
        return answered(
          await plugin.post(`/admin/buffer/${entryId}/retry`).send({}),
        );
      const res = await plugin.run(
        how === 'the queue job' ? 'queue' : 'buffer-retry',
      );
      await plugin.settled();
      return res;
    }

    const licenses = () => db.knex('license_assignments').whereNull('ended_at');

    describe.each(HOWS)('a directory refusal by %s', how => {
      it('records the license Google already gave, without the access', async () => {
        const plugin = await start();
        const { entryId, requestId } = await refusedWhileWaiting(plugin, how);
        plugin.google.licensed.add(OTHER);
        await act(plugin, how, entryId);
        expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
        expect(await licenses()).toEqual([
          expect.objectContaining({
            user_email: OTHER,
            access_withheld: true,
          }),
        ]);
        expect(await plugin.mails('requestRejected')).toEqual([]);
      });

      it('keeps the request while Google cannot say', async () => {
        const plugin = await start();
        const { entryId, requestId } = await refusedWhileWaiting(plugin, how);
        plugin.google.enumerateDown = true;
        const res = await act(plugin, how, entryId);
        expect((await plugin.request(requestId)).status).toBe(
          how === 'the queue job' ? 'QUEUED' : 'BUFFERED',
        );
        expect(await licenses()).toEqual([]);
        expect(plugin.google.assignCalls.length).toBeLessThan(2);
        expect(res.outcome).toBe(how === 'Retry now' ? 'KEPT' : undefined);
      });

      it('closes the request of a person Google does not license', async () => {
        const plugin = await start();
        const { entryId, requestId } = await refusedWhileWaiting(plugin, how);
        await act(plugin, how, entryId);
        expect((await plugin.request(requestId)).status).toBe('DIRECTORY_KO');
        expect(await plugin.mails('requestRejected')).toHaveLength(1);
      });
    });

    it('Retry now says what Google had already given', async () => {
      const plugin = await start();
      const { entryId } = await refusedWhileWaiting(plugin, 'Retry now');
      plugin.google.licensed.add(OTHER);
      const res = await act(plugin, 'Retry now', entryId);
      expect(res.outcome).toBe('ASSIGNED');
      expect(res.message).toMatch(
        /Google had already given.*(access .*not given|already hold)/,
      );
    });

    it('a queue run passes over a request an administrator is removing', async () => {
      const plugin = await start();
      const { entryId, requestId } = await plugin.queue();
      const next = await plugin.stored(
        NEXT,
        'QUEUED',
        {},
        { at: new Date(Date.now() + 1000) },
      );
      let release = () => {};
      const blocked = new Promise<void>(resolve => {
        release = resolve;
      });
      let asked = () => {};
      const asking = new Promise<void>(resolve => {
        asked = resolve;
      });
      plugin.google.onEnumerate = async () => {
        plugin.google.onEnumerate = undefined;
        asked();
        await blocked;
      };
      const removal = plugin
        .post(`/admin/queue/${entryId}/remove`)
        .send({ reason: 'Not needed' })
        .then(r => r);
      await asking;
      plugin.google.seats = 5;
      await plugin.run('queue');
      expect((await plugin.request(next.requestId)).status).toBe('ASSIGNED');
      expect((await plugin.request(requestId)).status).toBe('QUEUED');
      release();
      expect((await removal).body.outcome).toBe('CLOSED');
    });
  },
);
