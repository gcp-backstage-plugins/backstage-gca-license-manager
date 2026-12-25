// A license found at Google for a person the directory does not confirm: it is recorded, and their group access is
// not given, whoever closed the request. Through the started plugin, live (review of #142). ME administers, OTHER asks.
import { answered, GROUP, ME, OTHER } from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';
import { startWithWaiting } from './__testUtils__/waiting';

const DAY = 86_400_000;

describeWithDatabase(
  'group access of a license found at Google (PostgreSQL 16)',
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

    const members = async (plugin: Plugin) =>
      (await plugin.groups.listMembers(GROUP)).map(m => m.email);
    const license = () =>
      db.knex('license_assignments').whereNull('ended_at').first();
    const refresh = async (plugin: Plugin) => {
      plugin.google.seats = 5;
      await plugin.run('subscription-refresh');
    };

    /** OTHER waits, Google licenses them without the plugin knowing, and they hold no group access. */
    async function licensedUnknown(plugin: Plugin, kind: 'queue' | 'buffer') {
      const at = await plugin[kind]();
      await plugin.groups.removeMember(GROUP, OTHER);
      plugin.google.licensed.add(OTHER);
      return at;
    }

    type How = 'Remove' | 'Abandon' | 'leaving';
    const close = async (plugin: Plugin, how: How, entryId: number) => {
      if (how === 'leaving') return plugin.del('/me/queue', OTHER);
      const path =
        how === 'Remove'
          ? `/admin/queue/${entryId}/remove`
          : `/admin/buffer/${entryId}/abandon`;
      return plugin.post(path).send({ reason: 'Not needed' });
    };

    const causes: Record<string, (plugin: Plugin) => void> = {
      'does not know': plugin => plugin.directory.gone.add(OTHER),
      refuses: plugin => plugin.directory.noCode.add(OTHER),
      'cannot be asked about': plugin => (plugin.directory.down = true),
    };

    describe.each(['Remove', 'Abandon', 'leaving'] as const)('%s', how => {
      it.each(Object.keys(causes))(
        'records the license of a person the directory %s, without the access',
        async cause => {
          const plugin = await start();
          const { entryId, requestId } = await licensedUnknown(
            plugin,
            how === 'Abandon' ? 'buffer' : 'queue',
          );
          causes[cause](plugin);
          const res = await close(plugin, how, entryId);
          expect(res.status).toBe(200);
          expect(res.body.outcome).toBe(
            how === 'leaving' ? 'ASSIGNED' : 'LICENSED',
          );
          expect(res.body.message).toMatch(/access .*not given/);
          expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
          expect(await license()).toMatchObject({
            user_email: OTHER,
            access_withheld: true,
          });
          expect(await members(plugin)).not.toContain(OTHER);
          // Nor later, by the reconciliation that gives holders their access.
          plugin.directory.down = false;
          await refresh(plugin);
          expect(await members(plugin)).not.toContain(OTHER);
          const [audit] = await plugin.audits(
            {
              Remove: 'queue.remove',
              Abandon: 'buffer.abandon',
              leaving: 'queue.leave',
            }[how],
          );
          expect(audit.details_json).toMatchObject({ accessWithheld: true });
        },
      );
    });

    it('gives the access when the directory confirms, whatever the age of the last check', async () => {
      const plugin = await start();
      const { entryId } = await licensedUnknown(plugin, 'queue');
      await db.knex('license_requests').update({ dir_provider: 'simulated' });
      const res = await close(plugin, 'Remove', entryId);
      expect(res.body.outcome).toBe('LICENSED');
      expect(res.body.message).not.toMatch(/not given/);
      expect(await license()).toMatchObject({ access_withheld: false });
      expect(await members(plugin)).toContain(OTHER);
    });

    it.each([
      ['still knows', false],
      ['does not know', true],
    ])(
      'after an approved escalation, of a person the directory %s: withheld %s',
      async (_, gone) => {
        const plugin = await start();
        const { entryId } = await licensedUnknown(plugin, 'queue');
        await db
          .knex('license_requests')
          .update({ decision: 'APPROVED', decision_by: ME });
        plugin.directory.noCode.add(OTHER);
        if (gone) plugin.directory.gone.add(OTHER);
        await close(plugin, 'Remove', entryId);
        expect(await license()).toMatchObject({ access_withheld: gone });
      },
    );

    it.each(['accepted', 'approved by an administrator'])(
      'gives the access once a renewal is %s',
      async how => {
        const plugin = await start();
        const { entryId } = await licensedUnknown(plugin, 'queue');
        plugin.directory.noCode.add(OTHER);
        await close(plugin, 'Remove', entryId);
        await db
          .knex('license_assignments')
          .update({ expires_at: new Date(Date.now() + DAY) });
        if (how === 'accepted') plugin.directory.noCode.delete(OTHER);
        const res = await plugin.post('/me/renew', OTHER).send({});
        if (how !== 'accepted') {
          const id = res.body.requestId;
          await plugin.post(`/me/requests/${id}/escalate`, OTHER).send({
            orgUnit: 'Unit A',
            project: 'Project B',
            reason: 'I still need it',
          });
          answered(
            await plugin.post(`/admin/approvals/${id}/approve`).send({}),
          );
        }
        expect(res.body.outcome).toBe(
          how === 'accepted' ? 'RENEWED' : 'DIRECTORY_KO',
        );
        expect(await license()).toMatchObject({ access_withheld: false });
        await refresh(plugin);
        expect(await members(plugin)).toContain(OTHER);
      },
    );
  },
);
