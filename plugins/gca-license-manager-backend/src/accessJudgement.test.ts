// Who the reconciliation puts back in the access group once the monthly re-check did not confirm them (issue #124):
// one rule with the closing of a request (`accessAnswer`). Through the started plugin, live.
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { GcaNotification } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import {
  CHECK,
  fakeDirectory,
  fakeGoogle,
  GROUP,
  OTHER,
  startPlugin,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const ADMINS = 'gca-admins@example.com';
const ADMIN = 'alice.admin@example.com';

type Given =
  | 'automatically'
  | 'by an administrator'
  | 'renewed by an administrator';
type Now =
  | 'eligible'
  | 'refused by a rule'
  | 'with no code allowed yet'
  | 'external'
  | 'inactive'
  | 'not found'
  | 'not answering';

/** `back`: put back in the group. Sources: an HTTP, LDAP or Workspace directory (`real`) and gcp-core's catalog. */
const CELLS: Array<[Given, Now, 'real' | 'catalog', boolean]> = [
  ['automatically', 'eligible', 'real', true],
  ['automatically', 'refused by a rule', 'real', false],
  ['automatically', 'with no code allowed yet', 'real', true],
  ['automatically', 'external', 'real', false],
  ['automatically', 'inactive', 'real', false],
  ['automatically', 'not found', 'real', false],
  ['automatically', 'not answering', 'real', false],
  ['automatically', 'eligible', 'catalog', true],
  ['automatically', 'refused by a rule', 'catalog', false],
  ['automatically', 'inactive', 'catalog', false],
  ['automatically', 'not found', 'catalog', true],
  ['by an administrator', 'eligible', 'real', true],
  ['by an administrator', 'refused by a rule', 'real', true],
  ['by an administrator', 'external', 'real', true],
  ['by an administrator', 'inactive', 'real', false],
  ['by an administrator', 'not found', 'real', false],
  ['by an administrator', 'not answering', 'real', false],
  ['by an administrator', 'refused by a rule', 'catalog', true],
  ['by an administrator', 'inactive', 'catalog', true],
  ['by an administrator', 'not found', 'catalog', true],
  ['renewed by an administrator', 'refused by a rule', 'real', true],
  ['renewed by an administrator', 'inactive', 'real', false],
];

describeWithDatabase(
  'access given back after a re-check (PostgreSQL 16)',
  () => {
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

    async function setup(source: 'real' | 'catalog' = 'real') {
      const google = fakeGoogle();
      const groups = createSimulatedCloudIdentityGroupsClient({
        [GROUP]: [],
        [ADMINS]: [ADMIN],
      });
      const directory = fakeDirectory(
        source === 'catalog' ? 'catalog' : 'hr-system',
      );
      const sent: GcaNotification[] = [];
      let refuse = false;
      const plugin = await startPlugin(
        {
          knex: db.knex,
          config: { roles: { adminGroups: [ADMINS] } },
          notifications: {
            id: 'spy',
            async send(m) {
              sent.push(m);
            },
          },
          rules: [
            {
              id: 'own',
              order: 1,
              async evaluate() {
                return refuse
                  ? { eligible: false, reasonCode: 'OWN', message: 'No.' }
                  : { eligible: true };
              },
            },
          ],
        },
        { directory, groups },
      );
      stops.push(plugin.stop);
      await plugin.run('subscription-refresh');
      await db
        .knex('allowed_eligibility_codes')
        .insert({ code: 'eng1', added_by: 'admin@example.com' });
      const check = await plugin.post('/me/requests', OTHER).send(CHECK);
      await plugin.post(`/me/requests/${check.body.requestId}/submit`, OTHER);
      await plugin.settled();
      const license = () => db.knex('license_assignments').first();
      /** As a re-check that did not confirm the holder leaves the license, out of the group. */
      const flagged = async (given: Given = 'automatically') => {
        const a = await license();
        if (given === 'by an administrator')
          await db
            .knex('license_requests')
            .where({ id: a.request_id })
            .update({ decision: 'APPROVED', decision_by: ADMIN });
        if (given === 'renewed by an administrator')
          await db.knex('license_requests').insert({
            user_email: OTHER,
            status: 'ASSIGNED',
            duration_code: '1M',
            decision: 'APPROVED',
            decision_by: ADMIN,
            renewal_of: a.id,
            assignment_id: a.id,
          });
        await db.knex('license_assignments').update({
          dir_check_result: 'INELIGIBLE',
          ineligible_reason: 'Refused.',
        });
        await groups.removeMember(GROUP, OTHER);
      };
      const becomes = async (now: Now) => {
        if (now === 'refused by a rule') refuse = true;
        if (now === 'with no code allowed yet') {
          refuse = true;
          await db.knex('allowed_eligibility_codes').del();
        }
        if (now === 'external')
          directory.state.attributes = { isExternal: 'true' };
        if (now === 'inactive') directory.state.inactive.add(OTHER);
        if (now === 'not found') directory.state.gone.add(OTHER);
        if (now === 'not answering') directory.state.down = true;
      };
      const back = async () =>
        (await groups.listMembers(GROUP)).some(m => m.email === OTHER);
      const refresh = async () => {
        const res = await plugin.run('subscription-refresh');
        await plugin.settled();
        return res.summary.credentials;
      };
      const told = () => sent.filter(m => m.event === 'adminAccessLeftOut');
      return {
        ...plugin,
        google,
        directory: directory.state,
        flagged,
        becomes,
        back,
        refresh,
        told,
      };
    }

    it.each(CELLS)(
      'given %s, now %s (%s): back %s',
      async (given, now, source, back) => {
        const s = await setup(source);
        await s.flagged(given);
        await s.becomes(now);
        expect(await s.refresh()).toMatchObject({ leftOut: back ? 0 : 1 });
        expect(await s.back()).toBe(back);
      },
    );

    it('counts who is left out at each run, and tells the administrators once', async () => {
      const s = await setup();
      await s.flagged();
      await s.becomes('not found');
      expect(await s.refresh()).toMatchObject({ leftOut: 1 });
      expect(await s.refresh()).toMatchObject({ leftOut: 1 });
      expect(s.told().map(m => m.to)).toEqual([[ADMIN]]);
      expect(s.told()[0].text).toContain(OTHER);
      expect(
        await db
          .knex('gca_audit_log')
          .where({ action: 'license.access.left_out' }),
      ).toMatchObject([{ target: OTHER }]);
    });

    it('tells nobody while the directory does not answer', async () => {
      const s = await setup();
      await s.flagged();
      await s.becomes('not answering');
      expect(await s.refresh()).toMatchObject({ leftOut: 1 });
      expect(s.told()).toEqual([]);
    });

    it('asks the directory about a few of them at each run, the least recently asked first', async () => {
      const s = await setup();
      await s.flagged();
      const a = await db.knex('license_assignments').first();
      for (let i = 0; i < 24; i++) {
        const email = `holder${String(i).padStart(2, '0')}@example.com`;
        s.google.licensed.add(email);
        s.directory.gone.add(email);
        await db.knex('license_assignments').insert({
          user_email: email,
          subscription_id: a.subscription_id,
          source: 'AUTO',
          duration_code: '1M',
          assigned_at: a.assigned_at,
          expires_at: a.expires_at,
          dir_check_result: 'INELIGIBLE',
          ineligible_reason: 'Refused.',
        });
      }
      s.directory.gone.add(OTHER);
      s.directory.lookups.length = 0;
      expect(await s.refresh()).toMatchObject({ leftOut: 25 });
      expect(s.directory.lookups).toHaveLength(20);
      s.directory.lookups.length = 0;
      await s.refresh();
      const second = [...s.directory.lookups];
      expect(second).toHaveLength(20);
      const asked = await db
        .knex('license_assignments')
        .whereNull('access_asked_at');
      expect(asked).toEqual([]);
    });
  },
);
