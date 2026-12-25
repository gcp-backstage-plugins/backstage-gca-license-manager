// A license found at Google for a person the directory does not confirm: it is recorded, and their group access is
// not given, whoever closed the request. Through the started plugin, live (review of #142). ME administers, OTHER asks.
import {
  answered,
  GROUP,
  ME,
  OTHER,
  StartOptions,
} from './__testUtils__/startedPlugin';
import { ADMINS } from './__testUtils__/escalations';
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

    async function start(options: Partial<StartOptions> = {}) {
      const plugin = await startWithWaiting(db.knex, options);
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
          // Nor later, by the reconciliation that gives holders their access. A directory that did not answer is
          // asked again (below): here it still does not.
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
      ['still knows', false, () => {}],
      ['does not know', true, (p: Plugin) => p.directory.gone.add(OTHER)],
      ['names inactive', true, (p: Plugin) => p.directory.inactive.add(OTHER)],
    ])(
      'after an approved escalation, of a person the directory %s: withheld %s',
      async (_, withheld, answer) => {
        const plugin = await start();
        const { entryId } = await licensedUnknown(plugin, 'queue');
        await db
          .knex('license_requests')
          .update({ decision: 'APPROVED', decision_by: ME });
        plugin.directory.noCode.add(OTHER);
        answer(plugin);
        await close(plugin, 'Remove', entryId);
        expect(await license()).toMatchObject({ access_withheld: withheld });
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

    describe.each(['Remove', 'Abandon', 'leaving'] as const)(
      '%s, of a person who already holds the access',
      how => {
        it('says that they hold it and keep it', async () => {
          const plugin = await start();
          const at = await plugin[how === 'Abandon' ? 'buffer' : 'queue']();
          await plugin.groups.addMember(GROUP, OTHER);
          plugin.google.licensed.add(OTHER);
          plugin.directory.noCode.add(OTHER);
          const res = await close(plugin, how, at.entryId);
          expect(res.body.message).toMatch(/already (hold|have)/);
          expect(res.body.message).not.toMatch(/was not given/);
          expect(await members(plugin)).toContain(OTHER);
        });
      },
    );

    // A member of some of the groups holds part of the access: neither "yes" nor "no".
    it.each(['Remove', 'leaving'] as const)(
      '%s, of a person in some of the groups only, says so',
      async how => {
        const plugin = await start({
          config: {
            roles: { adminGroups: [ADMINS] },
            credentials: {
              mode: 'cloud-identity-groups',
              groups: [GROUP, 'gca-more@example.com'],
            },
          },
        });
        const at = await plugin.queue();
        await plugin.groups.removeMember('gca-more@example.com', OTHER);
        await plugin.groups.addMember(GROUP, OTHER);
        plugin.google.licensed.add(OTHER);
        plugin.directory.noCode.add(OTHER);
        const res = await close(plugin, how, at.entryId);
        expect(res.body.message).toMatch(/part of the (group|project) access/);
        const [audit] = await db
          .knex('gca_audit_log')
          .whereRaw("details_json->>'accessWithheld' = 'true'");
        expect(audit.details_json.accessAlreadyHeld).toBe('partial');
      },
    );

    it('says so when the groups cannot be read', async () => {
      const plugin = await start();
      const { entryId } = await licensedUnknown(plugin, 'queue');
      plugin.directory.noCode.add(OTHER);
      jest
        .spyOn(plugin.groups, 'listMembers')
        .mockRejectedValue(new Error('groups HTTP 503'));
      const res = await close(plugin, 'Remove', entryId);
      expect(res.body.outcome).toBe('LICENSED');
      expect(res.body.message).toMatch(/could not be read/);
    });

    describe('when the directory did not answer', () => {
      async function closedWhileDown() {
        const plugin = await start();
        const { entryId } = await licensedUnknown(plugin, 'queue');
        plugin.directory.down = true;
        const res = await close(plugin, 'Remove', entryId);
        expect(res.body.message).toMatch(/subscription refresh asks again/);
        return plugin;
      }

      it('asks again at the refresh and gives the access once confirmed', async () => {
        const plugin = await closedWhileDown();
        await refresh(plugin);
        expect(await license()).toMatchObject({ access_withheld: true });
        plugin.directory.down = false;
        await refresh(plugin);
        expect(await license()).toMatchObject({ access_withheld: false });
        expect(await members(plugin)).toContain(OTHER);
        expect(await plugin.audits('license.access.confirmed')).toHaveLength(1);
      });

      it.each([
        ['refuses', (p: Plugin) => p.directory.noCode.add(OTHER)],
        ['does not know', (p: Plugin) => p.directory.gone.add(OTHER)],
        ['names inactive', (p: Plugin) => p.directory.inactive.add(OTHER)],
      ])(
        'asks no more once the directory answers and %s the person',
        async (_, answer) => {
          const plugin = await closedWhileDown();
          plugin.directory.down = false;
          answer(plugin);
          await refresh(plugin);
          expect(await license()).toMatchObject({ access_withheld: true });
          plugin.directory.noCode.clear();
          plugin.directory.gone.clear();
          plugin.directory.inactive.clear();
          plugin.directory.lookups.length = 0;
          await refresh(plugin);
          expect(plugin.directory.lookups).not.toContain(OTHER);
          expect(await members(plugin)).not.toContain(OTHER);
        },
      );
    });

    it.each([
      ['does not know', (p: Plugin) => p.directory.gone.add(OTHER)],
      ['gives no status for', (p: Plugin) => p.directory.noStatus.add(OTHER)],
    ])(
      'does not ask again about a person the directory %s at the closing',
      async (_, answer) => {
        const plugin = await start();
        const { entryId } = await licensedUnknown(plugin, 'queue');
        answer(plugin);
        await close(plugin, 'Remove', entryId);
        plugin.directory.gone.clear();
        plugin.directory.noStatus.clear();
        await refresh(plugin);
        expect(await license()).toMatchObject({ access_withheld: true });
        expect(await members(plugin)).not.toContain(OTHER);
      },
    );

    it('asks about 20 people per run at most, and stops after 5 with no answer', async () => {
      const plugin = await start();
      await plugin.run('subscription-refresh');
      const order = plugin.order();
      const emails = Array.from({ length: 25 }, (_, i) => `p${i}@example.com`);
      for (const email of emails) {
        const [{ id }] = await db
          .knex('license_requests')
          .insert({
            user_email: email,
            status: 'ASSIGNED',
            duration_code: '1M',
            dir_outcome: 'OK',
          })
          .returning('id');
        await db.knex('license_assignments').insert({
          user_email: email,
          subscription_id: order,
          request_id: id,
          source: 'AUTO',
          duration_code: '1M',
          assigned_at: new Date(),
          expires_at: new Date(Date.now() + 30 * DAY),
          access_withheld: true,
          access_unanswered: true,
        });
        plugin.google.licensed.add(email);
      }
      plugin.google.seats = 30;
      const asked = () =>
        plugin.directory.lookups.filter(e => emails.includes(e));
      plugin.directory.down = true;
      await plugin.run('subscription-refresh');
      expect(asked()).toHaveLength(5);
      // The others at the next run, not the same ones.
      await plugin.run('subscription-refresh');
      expect(new Set(asked()).size).toBe(10);
      plugin.directory.down = false;
      plugin.directory.lookups.length = 0;
      await plugin.run('subscription-refresh');
      expect(asked()).toHaveLength(20);
    });

    /** OTHER's license is recorded without its access, the directory not answering. */
    async function unanswered() {
      const plugin = await start();
      const { entryId } = await licensedUnknown(plugin, 'queue');
      plugin.directory.down = true;
      await close(plugin, 'Remove', entryId);
      plugin.directory.down = false;
      return plugin;
    }
    /** Runs `during` once, while the refresh waits for the directory about OTHER. */
    function duringLookup(plugin: Plugin, during: () => Promise<void>) {
      plugin.directory.onLookup = async email => {
        if (email !== OTHER) return;
        plugin.directory.onLookup = undefined;
        await during();
      };
    }

    it('keeps a renewal accepted while the directory was asked', async () => {
      const plugin = await unanswered();
      await db
        .knex('license_assignments')
        .update({ expires_at: new Date(Date.now() + DAY) });
      duringLookup(plugin, async () => {
        answered(await plugin.post('/me/renew', OTHER).send({}));
        // The answer the refresh then gets.
        plugin.directory.noCode.add(OTHER);
      });
      await refresh(plugin);
      expect(await license()).toMatchObject({ access_withheld: false });
    });

    it('writes nothing on a license that ended while the directory was asked', async () => {
      const plugin = await unanswered();
      duringLookup(plugin, async () => {
        await db
          .knex('license_assignments')
          .update({ ended_at: new Date(), end_reason: 'EXPIRED' });
      });
      await refresh(plugin);
      expect(await db.knex('license_assignments').first()).toMatchObject({
        access_withheld: true,
        access_asked_at: null,
      });
      expect(await plugin.audits('license.access.confirmed')).toEqual([]);
    });

    it('opens no deviation for a license given while the directory is asked', async () => {
      const plugin = await unanswered();
      const order = plugin.order();
      duringLookup(plugin, async () => {
        plugin.google.licensed.add('new.person@example.com');
        await db.knex('license_assignments').insert({
          user_email: 'new.person@example.com',
          subscription_id: order,
          source: 'AUTO',
          duration_code: '1M',
          assigned_at: new Date(),
          expires_at: new Date(Date.now() + 30 * DAY),
        });
      });
      await refresh(plugin);
      expect(await db.knex('deviations').whereNull('resolved_at')).toEqual([]);
    });

    it('asks again when no eligibility code is allowed at the closing', async () => {
      const plugin = await start();
      const { entryId } = await licensedUnknown(plugin, 'queue');
      await db.knex('allowed_eligibility_codes').del();
      await close(plugin, 'Remove', entryId);
      expect(await license()).toMatchObject({
        access_withheld: true,
        access_unanswered: true,
      });
      await db
        .knex('allowed_eligibility_codes')
        .insert({ code: 'eng1', added_by: ME });
      await refresh(plugin);
      expect(await members(plugin)).toContain(OTHER);
    });

    it('does not ask again about an absent person while no code is allowed', async () => {
      const plugin = await start();
      const { entryId } = await licensedUnknown(plugin, 'queue');
      await db.knex('allowed_eligibility_codes').del();
      plugin.directory.gone.add(OTHER);
      await close(plugin, 'Remove', entryId);
      expect(await license()).toMatchObject({ access_unanswered: false });
    });

    it('keeps no answer of the directory when Google cannot be read after it', async () => {
      const plugin = await unanswered();
      plugin.google.enumerateDown = true;
      await refresh(plugin);
      expect(await license()).toMatchObject({
        access_withheld: true,
        access_unanswered: true,
        access_asked_at: null,
      });
      expect(await plugin.audits('license.access.confirmed')).toEqual([]);
      // By the run that reads Google, the directory answers otherwise.
      plugin.google.enumerateDown = false;
      plugin.directory.inactive.add(OTHER);
      await refresh(plugin);
      expect(await license()).toMatchObject({ access_withheld: true });
      expect(await members(plugin)).not.toContain(OTHER);
    });

    it('does not ask again about a person named inactive while no code is allowed', async () => {
      const plugin = await start();
      const { entryId } = await licensedUnknown(plugin, 'queue');
      await db.knex('allowed_eligibility_codes').del();
      plugin.directory.inactive.add(OTHER);
      await close(plugin, 'Remove', entryId);
      expect(await license()).toMatchObject({
        access_withheld: true,
        access_unanswered: false,
      });
    });

    it('asks again when an eligibility rule throws at the closing', async () => {
      let broken = false;
      const plugin = await startWithWaiting(db.knex, {
        rules: [
          {
            id: 'sometimes',
            order: 100,
            evaluate: async () => {
              if (broken) throw new Error('rule backend down');
              return { eligible: true };
            },
          },
        ],
      });
      started.push(plugin);
      const { entryId } = await licensedUnknown(plugin, 'queue');
      broken = true;
      await close(plugin, 'Remove', entryId);
      expect(await license()).toMatchObject({
        access_withheld: true,
        access_unanswered: true,
      });
      broken = false;
      await refresh(plugin);
      expect(await members(plugin)).toContain(OTHER);
    });

    it.each([
      ['refused', (p: Plugin) => p.directory.noCode.add(OTHER)],
      ['not answered', (p: Plugin) => (p.directory.down = true)],
    ])(
      'promises no access the plugin does not manage (%s)',
      async (_, answer) => {
        const plugin = await startWithWaiting(db.knex, { credentials: 'none' });
        started.push(plugin);
        plugin.google.seats = 0;
        const { entryId } = await plugin.queue();
        plugin.google.licensed.add(OTHER);
        answer(plugin);
        const res = await close(plugin, 'Remove', entryId);
        expect(res.body.outcome).toBe('LICENSED');
        expect(res.body.message).not.toMatch(
          /group access was|access .*not given|gives it/,
        );
        expect(res.body.message).toMatch(/check this account/i);
      },
    );

    it.each([
      ['refused', 'no', (p: Plugin) => p.directory.noCode.add(OTHER)],
      ['unanswered', 'no', (p: Plugin) => (p.directory.down = true)],
    ])(
      'writes in the audit entry why the access was withheld (%s)',
      async (directory, accessAlreadyHeld, answer) => {
        const plugin = await start();
        const { entryId } = await licensedUnknown(plugin, 'queue');
        answer(plugin);
        await close(plugin, 'Remove', entryId);
        const [audit] = await plugin.audits('queue.remove');
        expect(audit.details_json).toMatchObject({
          directory,
          accessAlreadyHeld,
        });
      },
    );

    it.each([
      [
        'whose eligibility could not be checked',
        /checked again automatically/,
        (p: Plugin) => (p.directory.down = true),
      ],
      [
        'whose groups cannot be read',
        /this did not give you access/,
        (p: Plugin) => {
          p.directory.noCode.add(OTHER);
          jest
            .spyOn(p.groups, 'listMembers')
            .mockRejectedValue(new Error('groups HTTP 503'));
        },
      ],
    ])('tells a person who leaves %s', async (_, told, answer) => {
      const plugin = await start();
      await licensedUnknown(plugin, 'queue');
      answer(plugin);
      const res = await plugin.del('/me/queue', OTHER);
      expect(res.body.message).toMatch(told);
    });

    it('promises nothing to a person who leaves where no access is managed', async () => {
      const plugin = await startWithWaiting(db.knex, { credentials: 'none' });
      started.push(plugin);
      plugin.google.seats = 0;
      await plugin.queue();
      plugin.google.licensed.add(OTHER);
      plugin.directory.down = true;
      const res = await plugin.del('/me/queue', OTHER);
      expect(res.body.outcome).toBe('ASSIGNED');
      expect(res.body.message).not.toMatch(/access/i);
      expect(res.body.message).toMatch(/Contact an administrator/);
    });

    /** Licenses recorded as not answered about, the first of `emails` asked first. */
    async function withheldFor(plugin: Plugin, emails: string[]) {
      for (const email of emails) {
        const [{ id }] = await db
          .knex('license_requests')
          .insert({
            user_email: email,
            status: 'ASSIGNED',
            duration_code: '1M',
            dir_outcome: 'OK',
          })
          .returning('id');
        await db.knex('license_assignments').insert({
          user_email: email,
          subscription_id: plugin.order(),
          request_id: id,
          source: 'AUTO',
          duration_code: '1M',
          assigned_at: new Date(),
          expires_at: new Date(Date.now() + 30 * DAY),
          access_withheld: true,
          access_unanswered: true,
        });
        plugin.google.licensed.add(email);
      }
    }
    const emails = Array.from({ length: 12 }, (_, i) => `q${i}@example.com`);

    it('counts only the lookups without an answer that follow each other', async () => {
      const plugin = await start();
      await withheldFor(plugin, emails);
      plugin.google.seats = 20;
      for (let i = 0; i < 10; i += 2) plugin.directory.broken.add(emails[i]);
      plugin.directory.lookups.length = 0;
      await plugin.run('subscription-refresh');
      expect(
        plugin.directory.lookups.filter(e => emails.includes(e)),
      ).toHaveLength(12);
    });

    it('asks nothing in shadow mode', async () => {
      const plugin = await startWithWaiting(db.knex, { shadow: true });
      started.push(plugin);
      await plugin.run('subscription-refresh');
      await withheldFor(plugin, emails.slice(0, 1));
      await plugin.run('subscription-refresh');
      expect(plugin.directory.lookups).not.toContain(emails[0]);
      expect(await db.knex('license_assignments').first()).toMatchObject({
        access_asked_at: null,
      });
    });
  },
);
