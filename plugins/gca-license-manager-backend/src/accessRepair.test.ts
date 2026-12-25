// A holder missing from one of several access groups gets it back (issue #124), through the started plugin, live.
import type { GcaEligibilityRule } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  answered,
  CHECK,
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ME,
  OTHER,
  startPlugin,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const SECOND = 'gca-more@example.com';
const GROUPS = [GROUP, SECOND];
const STRAY = 'stray.member@example.com';

describeWithDatabase('access repair group by group (PostgreSQL 16)', () => {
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

  async function setup(maxChanges = 200, rules?: GcaEligibilityRule[]) {
    const google = fakeGoogle();
    const groups = createSimulatedCloudIdentityGroupsClient({
      [GROUP]: [],
      [SECOND]: [],
    });
    const added: string[] = [];
    const addMember = groups.addMember.bind(groups);
    // Wired before the start: gcp-core keeps the write methods it was given.
    groups.addMember = async (group, member) => {
      added.push(`${group} ${member}`);
      return addMember(group, member);
    };
    const directory = fakeDirectory();
    const plugin = await startPlugin(
      {
        knex: db.knex,
        rules,
        config: {
          credentials: {
            mode: 'cloud-identity-groups',
            groups: GROUPS,
            reconcileMaxChangesPerRun: maxChanges,
          },
        },
      },
      { directory, groups },
    );
    stops.push(plugin.stop);
    await plugin.run('subscription-refresh');
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'admin@example.com' });
    const hold = async (email: string) => {
      const check = await plugin.post('/me/requests', email).send(CHECK);
      const res = await plugin.post(
        `/me/requests/${check.body.requestId}/submit`,
        email,
      );
      expect(res.body.outcome).toBe('ASSIGNED');
    };
    const members = async (group: string) =>
      (await groups.listMembers(group)).map(m => m.email).sort();
    const refresh = async () =>
      (await plugin.run('subscription-refresh')).summary;
    return {
      ...plugin,
      google,
      groups,
      added,
      hold,
      members,
      refresh,
      directory: directory.state,
    };
  }
  const state = async (s: Awaited<ReturnType<typeof setup>>) =>
    (await s.get('/me/status')).body.activeLicense.credentials;

  it('adds the holder to the group they miss, and to that one only', async () => {
    const s = await setup();
    await s.hold(ME);
    await s.groups.removeMember(SECOND, ME);
    // *My License* says the access is missing, and it is: one group of two.
    expect(await state(s)).toBe('MISSING');
    s.added.length = 0;

    expect(await s.refresh()).toMatchObject({
      credentials: { granted: 1, revoked: 0, failed: 0 },
    });
    expect(s.added).toEqual([`${SECOND} ${ME}`]);
    expect(await s.members(SECOND)).toEqual([ME]);
    expect(await s.members(GROUP)).toEqual([ME]);
  });

  it('repairs no more people than a run may change', async () => {
    const s = await setup(1);
    await s.hold(ME);
    await s.hold(OTHER);
    await s.groups.removeMember(SECOND, ME);
    await s.groups.removeMember(GROUP, OTHER);
    expect(await s.refresh()).toMatchObject({ credentials: { granted: 1 } });
    expect(await s.refresh()).toMatchObject({ credentials: { granted: 1 } });
    expect(await s.members(GROUP)).toEqual([ME, OTHER]);
    expect(await s.members(SECOND)).toEqual([ME, OTHER]);
  });

  it('leaves a holder whose access is withheld as they are', async () => {
    const s = await setup();
    await s.hold(ME);
    await s.groups.removeMember(SECOND, ME);
    await db.knex('license_assignments').update({ access_withheld: true });
    await s.refresh();
    expect(await s.members(SECOND)).toEqual([]);
  });

  it('still removes a member without a license from the groups they are in', async () => {
    const s = await setup();
    await s.hold(ME);
    await s.groups.addMember(SECOND, STRAY);
    expect(await s.refresh()).toMatchObject({ credentials: { revoked: 1 } });
    expect(await s.members(SECOND)).toEqual([ME]);
  });

  // The reconciliation follows the last directory check.
  describe('a holder whose last directory check is not positive', () => {
    const DAY = 24 * 60 * 60 * 1000;
    type Setup = Awaited<ReturnType<typeof setup>>;
    /** `directory-recheck`, due for a license assigned long ago and not checked since. */
    const recheck = async (s: Setup) => {
      await db.knex('license_assignments').update({
        assigned_at: new Date(Date.now() - 80 * DAY),
        dir_checked_at: db.knex.raw(
          "case when dir_checked_at is null then null else now() - interval '40 days' end",
        ),
      });
      expect(await s.run('directory-recheck')).toMatchObject({
        summary: { checked: 1 },
      });
    };
    const result = async () =>
      (await db.knex('license_assignments').first()).dir_check_result;
    /** OTHER with a license, then refused by a re-check, then out of the groups given. */
    async function refused(left: string[] = [SECOND]) {
      const s = await setup();
      await s.hold(OTHER);
      s.directory.gone.add(OTHER);
      await recheck(s);
      expect(await result()).toBe('INELIGIBLE');
      for (const g of left) await s.groups.removeMember(g, OTHER);
      s.added.length = 0;
      return s;
    }

    it.each([
      ['one of the groups', [SECOND]],
      ['every group', GROUPS],
    ])('is not put back in %s, and keeps what they hold', async (_, left) => {
      const s = await refused(left);
      expect(await s.refresh()).toMatchObject({
        credentials: { granted: 0, revoked: 0 },
      });
      expect(s.added).toEqual([]);
      for (const g of GROUPS)
        expect(await s.members(g)).toEqual(left.includes(g) ? [] : [OTHER]);
    });

    it('stays left out while the directory does not answer', async () => {
      const s = await refused();
      s.directory.down = true;
      await recheck(s);
      expect(await result()).toBe('ERROR');
      await s.refresh();
      expect(s.added).toEqual([]);
    });

    it('stays left out after an unanswered check also when the rule said nothing', async () => {
      let refuse = false;
      const s = await setup(200, [
        {
          id: 'silent',
          order: 1,
          async evaluate() {
            return refuse
              ? { eligible: false, reasonCode: 'OWN', message: '' }
              : { eligible: true };
          },
        },
      ]);
      await s.hold(OTHER);
      refuse = true;
      await recheck(s);
      s.directory.down = true;
      await recheck(s);
      expect(await result()).toBe('ERROR');
      await s.groups.removeMember(SECOND, OTHER);
      s.added.length = 0;
      await s.refresh();
      expect(s.added).toEqual([]);
    });

    it('is put back once a license withheld is confirmed', async () => {
      const s = await refused();
      s.directory.gone.clear();
      await db.knex('license_assignments').update({
        access_withheld: true,
        access_unanswered: true,
        request_id: db.knex('license_requests').max('id'),
      });
      expect(await s.refresh()).toMatchObject({ accessConfirmed: 1 });
      expect(await s.members(SECOND)).toEqual([OTHER]);
    });

    it('is repaired when a check that did not answer is all there is', async () => {
      const s = await setup();
      await s.hold(OTHER);
      s.directory.down = true;
      await recheck(s);
      expect(await result()).toBe('ERROR');
      await s.groups.removeMember(SECOND, OTHER);
      await s.refresh();
      expect(await s.members(SECOND)).toEqual([OTHER]);
    });

    it('is put back once a later check confirms them', async () => {
      const s = await refused();
      s.directory.gone.clear();
      await recheck(s);
      await s.refresh();
      expect(await s.members(SECOND)).toEqual([OTHER]);
    });

    it.each(['a renewal', 'an approved renewal'])(
      'is put back after %s',
      async how => {
        const s = await refused();
        s.directory.gone.clear();
        await db
          .knex('license_assignments')
          .update({ expires_at: new Date(Date.now() + 10 * DAY) });
        if (how === 'a renewal') {
          answered(await s.post('/me/renew', OTHER).send({}));
        } else {
          s.directory.noCode.add(OTHER);
          const res = await s.post('/me/renew', OTHER).send({});
          const id = res.body.requestId;
          await s.post(`/me/requests/${id}/escalate`, OTHER).send({
            orgUnit: 'Unit A',
            project: 'Project B',
            reason: 'I still need it for the migration',
          });
          await s.post(`/admin/approvals/${id}/approve`).send({});
        }
        // Extended: the renewal was accepted or approved.
        const { expires_at } = await db.knex('license_assignments').first();
        expect(new Date(expires_at).getTime()).toBeGreaterThan(
          Date.now() + 20 * DAY,
        );
        await s.refresh();
        expect(await s.members(SECOND)).toEqual([OTHER]);
      },
    );
  });
});
