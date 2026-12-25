// A holder missing from one of several access groups gets it back (issue #124), through the started plugin, live.
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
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

  async function setup(maxChanges = 200) {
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
    const plugin = await startPlugin(
      {
        knex: db.knex,
        config: {
          credentials: {
            mode: 'cloud-identity-groups',
            groups: GROUPS,
            reconcileMaxChangesPerRun: maxChanges,
          },
        },
      },
      { directory: fakeDirectory(), groups },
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
    return { ...plugin, google, groups, added, hold, members, refresh };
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
});
