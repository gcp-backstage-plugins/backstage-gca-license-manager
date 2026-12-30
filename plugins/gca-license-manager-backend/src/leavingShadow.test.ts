// What a shadow period leaves behind, seen at the first live start on the same database: one start in shadow mode,
// then a live one.
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { GcaNotification } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import {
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
const ALICE = 'alice.admin@example.com';
const DAY = 24 * 60 * 60 * 1000;
const ESCALATION = {
  orgUnit: 'Unit A',
  project: 'Project B',
  reason: 'I need it for a migration project',
};
const realNow = Date.now.bind(Date);

describeWithDatabase('leaving shadow mode (PostgreSQL 16)', () => {
  let db: TestDatabase;
  const stops: Array<() => Promise<void>> = [];
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
    jest.restoreAllMocks();
    await db.drop();
  });

  function world() {
    const google = fakeGoogle();
    const groups = createSimulatedCloudIdentityGroupsClient({
      [GROUP]: [],
      [ADMINS]: [ALICE],
    });
    const mail = { sent: [] as GcaNotification[], down: false };
    const start = async (opts: Partial<StartOptions> = {}) => {
      const plugin = await startPlugin(
        {
          knex: db.knex,
          config: { roles: { adminGroups: [ADMINS] } },
          policy: { unusedDays: 10, idleWarningDays: 7 },
          notifications: {
            id: 'test-mail',
            async send(m: GcaNotification) {
              if (mail.down) throw new Error('mail server down');
              mail.sent.push(m);
            },
          },
          ...opts,
        },
        { directory: fakeDirectory(), groups },
      );
      stops.push(plugin.stop);
      const run = async (job: string) => {
        const res = await plugin.run(job);
        await plugin.settled();
        return res;
      };
      const stop = async () => {
        stops.splice(stops.indexOf(plugin.stop), 1);
        await plugin.stop();
      };
      return { ...plugin, run, stop };
    };
    const to = (event: string) => mail.sent.filter(m => m.event === event);
    return { google, groups, mail, start, to };
  }

  const request = (id: number) =>
    db.knex('license_requests').where({ id }).first();
  const ago = (days: number) => new Date(realNow() - days * DAY);

  describe('escalations made in shadow mode', () => {
    async function escalatedInShadow(w: ReturnType<typeof world>) {
      const shadow = await w.start({ shadow: true });
      const ids: number[] = [];
      for (const email of [ME, OTHER]) {
        const [{ id }] = await db
          .knex('license_requests')
          .insert({
            user_email: email,
            status: 'DIRECTORY_KO',
            ...CHECKED,
            duration_code: '1M',
          })
          .returning('id');
        const res = await shadow
          .post(`/me/requests/${id}/escalate`, email)
          .send(ESCALATION);
        expect(res.body).toMatchObject({ outcome: 'PENDING_ADMIN' });
        ids.push(Number(id));
      }
      await shadow.settled();
      await shadow.stop();
      expect(w.mail.sent).toEqual([]);
      return ids;
    }

    /** As if they were escalated, and expiry had been running, 40 days ago. */
    async function fortyDaysAgo() {
      await db.knex('license_requests').update({ escalated_at: ago(40) });
      await db.knex('escalation_expiry').update({ active_since: ago(40) });
    }

    it('are told at the first live run, in one alert, once', async () => {
      const w = world();
      await escalatedInShadow(w);
      const live = await w.start();
      await live.run('buffer-retry');
      const alerts = w.to('adminNewEscalation');
      expect(alerts.map(m => m.to)).toEqual([[ALICE]]);
      expect(alerts[0].subject).toBe(
        'Gemini Code Assist: 2 requests to review',
      );
      expect(alerts[0].text).toContain(ME);
      expect(alerts[0].text).toContain(OTHER);
      await live.run('buffer-retry');
      expect(w.to('adminNewEscalation')).toHaveLength(1);
    });

    it('do not expire while nobody was told, and then have the whole delay', async () => {
      const w = world();
      const [id] = await escalatedInShadow(w);
      w.mail.down = true;
      const live = await w.start();
      await live.run('buffer-retry');
      await fortyDaysAgo();
      await live.run('buffer-retry');
      expect((await request(id)).status).toBe('PENDING_ADMIN');
      // No date is announced meanwhile.
      const list = await live.get('/admin/approvals');
      expect(list.body.items.map((r: any) => r.expiresAt)).toEqual([
        null,
        null,
      ]);

      w.mail.down = false;
      // The alert that failed is due again.
      jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 3 * DAY);
      await live.run('buffer-retry');
      expect(w.to('adminNewEscalation')).toHaveLength(1);
      await live.run('buffer-retry');
      expect((await request(id)).status).toBe('PENDING_ADMIN');

      // Told long ago: the delay has run.
      await db.knex('license_requests').update({ admins_told_at: ago(40) });
      await live.run('buffer-retry');
      expect((await request(id)).status).toBe('EXPIRED');
    });
  });

  describe('an idle warning skipped by shadow mode', () => {
    /** A license given live, idle for eight days and "warned" in shadow mode, twelve days idle today. */
    async function warnedInShadow(w: ReturnType<typeof world>) {
      const first = await w.start();
      await first.run('subscription-refresh');
      await first.stop();
      w.google.licensed.add(ME);
      await db.knex('license_assignments').insert({
        user_email: ME,
        subscription_id: ORDER,
        source: 'AUTO',
        duration_code: '6M',
        assigned_at: ago(30),
        last_usage_at: ago(8),
        expires_at: new Date(realNow() + 150 * DAY),
      });
      const shadow = await w.start({ shadow: true });
      await shadow.run('purge');
      await shadow.stop();
      expect(
        await db.knex('notifications').where({ event_type: 'idleWarning' }),
      ).toMatchObject([{ status: 'SHADOW_SKIPPED' }]);
    }
    const ended = async () =>
      (await db.knex('license_assignments').first()).ended_at;

    it('does not count: the warning is sent, and the removal waits its whole delay', async () => {
      const w = world();
      await warnedInShadow(w);
      // Four days later, past the removal date of the warning nobody received.
      await db.knex('license_assignments').update({ last_usage_at: ago(12) });
      await db.knex('notifications').update({ created_at: ago(4) });
      const live = await w.start();
      await live.run('purge');
      expect(await ended()).toBeNull();
      const [warning] = w.to('idleWarning');
      expect(warning.text).toContain(
        new Date(realNow() + 3 * DAY).toISOString().slice(0, 10),
      );
      await live.run('purge');
      expect(await ended()).toBeNull();
      expect(w.to('idleWarning')).toHaveLength(1);

      // The three days of the warning are over.
      await db
        .knex('notifications')
        .where({ status: 'SENT' })
        .update({ created_at: ago(4) });
      await live.run('purge');
      expect(await ended()).not.toBeNull();
    });
  });
});
