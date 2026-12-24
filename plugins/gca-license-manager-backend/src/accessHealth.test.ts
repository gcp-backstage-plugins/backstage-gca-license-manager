// The access group state of *My License* (issue #18), through the started plugin: what Google answers, never the
// record of an old grant, with a bounded number of calls.
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ME,
  ORDER,
  startPlugin,
  StartOptions,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

describeWithDatabase('access group health (PostgreSQL 16)', () => {
  let db: TestDatabase;
  let stop: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    await stop?.();
    jest.restoreAllMocks();
    await db.drop();
  });

  async function setup(
    opts: Omit<StartOptions, 'knex'> = {},
    member: boolean = true,
  ) {
    fakeGoogle();
    const groups = createSimulatedCloudIdentityGroupsClient({
      [GROUP]: member ? [ME] : [],
    });
    const calls = jest.spyOn(groups, 'listMembers');
    const plugin = await startPlugin(
      { knex: db.knex, ...opts },
      { directory: fakeDirectory(), groups },
    );
    stop = plugin.stop;
    const day = 24 * 60 * 60 * 1000;
    await db.knex('license_assignments').insert({
      user_email: ME,
      subscription_id: ORDER,
      source: 'AUTO',
      duration_code: '3M',
      assigned_at: new Date(Date.now() - 10 * day),
      expires_at: new Date(Date.now() + 80 * day),
    });
    const license = async () => {
      const res = await plugin.get('/me/status');
      expect(res.status).toBe(200);
      return res.body.activeLicense;
    };
    const access = async () => (await license()).credentials as string;
    return { groups, calls, license, access };
  }

  it('present: OK, one call for several displays', async () => {
    const s = await setup();
    expect([await s.access(), await s.access(), await s.access()]).toEqual([
      'OK',
      'OK',
      'OK',
    ]);
    expect(s.calls).toHaveBeenCalledTimes(1);
  });

  it('not in the group: MISSING', async () => {
    const s = await setup({}, false);
    expect(await s.access()).toBe('MISSING');
  });

  it('the check fails: UNKNOWN, and the failing Google is not asked at each display', async () => {
    const s = await setup();
    s.calls.mockRejectedValue(new Error('Cloud Identity HTTP 503'));
    expect([await s.access(), await s.access()]).toEqual([
      'UNKNOWN',
      'UNKNOWN',
    ]);
    expect(s.calls).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: 'shadow mode',
      opts: { shadow: true },
      shown: 'UNKNOWN',
      managed: true,
    },
    {
      name: '`credentials.mode: none`',
      opts: { credentials: 'none' as const },
      shown: 'OK',
      managed: false,
    },
  ])('$name: Google is not asked ($shown)', async ({ opts, shown, managed }) => {
    const s = await setup(opts, false);
    expect(await s.license()).toMatchObject({
      credentials: shown,
      credentialsManaged: managed,
    });
    expect(s.calls).not.toHaveBeenCalled();
  });
});
