// An order switch against everything that writes a license record (issue #46), through the started plugin. Every
// interleaving is forced: the switch runs inside the Google call it must overtake, or the pool lock is held until the
// other side is known to wait on it. Nothing sleeps.
import type { GcaEligibilityRule } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import knexFactory from 'knex';
import { switchOrder } from './__testUtils__/googleRaces';
import {
  holdPoolLock,
  waitForBlockedSessions,
  waitForLockWaiters,
} from './__testUtils__/poolBarrier';
import {
  CHECK,
  CHECKED,
  fakeDirectory,
  GROUP,
  ME,
  ORDER,
  OTHER,
  startPlugin,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const NEXT = 'billingAccounts/BA/orders/order-2';
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

interface Order {
  start: Date;
  seats: number;
  /** The order disappeared from Google's answers. */
  gone?: boolean;
  /** Answers 503 to the list of its licensed users. */
  unreadable?: boolean;
  /** Answers 403 to every call on its pool. */
  forbidden?: boolean;
  /** Answers 503 to assignments. */
  refusing?: boolean;
  licensed: Map<string, Date | undefined>;
}

/** Consumer Procurement with several orders, and a hook that runs before a call is answered. */
function fakeOrders() {
  const orders = new Map<string, Order>();
  const state = {
    orders,
    before: async (_url: string) => {},
    add(name: string, start: Date, seats: number) {
      orders.set(name, { start, seats, licensed: new Map() });
    },
    licensed: (name: string) => [...orders.get(name)!.licensed.keys()].sort(),
  };
  state.add(ORDER, new Date('2020-01-01T00:00:00Z'), 5);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const url = decodeURIComponent(String(input));
    await state.before(url);
    if (url.includes('/orders?'))
      return json({
        orders: [...orders]
          .filter(([, o]) => !o.gone)
          .map(([name, o]) => ({
            name,
            displayName: 'Gemini Code Assist',
            lineItems: [
              {
                lineItemInfo: {
                  offer: 'services/example/standardOffers/seat',
                  subscription: { startTime: o.start.toISOString() },
                },
              },
            ],
          })),
      });
    const [, name, verb] =
      /\/(billingAccounts\/[^?]*)\/licensePool(?::(\w+))?/.exec(url) ?? [];
    const o = orders.get(name);
    if (!o || o.gone) return json({}, 404);
    if (o.forbidden) return json({}, 403);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (verb === 'assign') {
      if (o.refusing) return json({}, 503);
      const fresh = body.usernames.filter((u: string) => !o.licensed.has(u));
      if (o.licensed.size + fresh.length > o.seats) return json({}, 400);
      for (const u of fresh) o.licensed.set(u, undefined);
      return json({});
    }
    if (verb === 'unassign') {
      for (const u of body.usernames) o.licensed.delete(u);
      return json({});
    }
    if (verb === 'enumerateLicensedUsers' && o.unreadable) return json({}, 503);
    if (verb === 'enumerateLicensedUsers')
      return json({
        licensedUsers: [...o.licensed].map(([username, used]) => ({
          username,
          ...(used ? { recentUsageTime: used.toISOString() } : {}),
        })),
      });
    return json({
      licenseAssignmentProtocol: { manualAssignmentType: {} },
      totalLicenseCount: o.seats,
      availableLicenseCount: o.seats - o.licensed.size,
    });
  });
  return state;
}

/** A gate: `wait` resolves once `open` is called; `reached` once somebody waits. */
function gate() {
  let open!: () => void;
  let arrive!: () => void;
  const opened = new Promise<void>(r => (open = r));
  const reached = new Promise<void>(r => (arrive = r));
  return {
    open,
    reached,
    wait() {
      arrive();
      return opened;
    },
  };
}

describeWithDatabase('order switch and license records (PostgreSQL 16)', () => {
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

  async function setup(options: { rules?: GcaEligibilityRule[] } = {}) {
    const google = fakeOrders();
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const directory = fakeDirectory();
    // Wired before the start: gcp-core keeps the write methods it was given.
    const hooks = {
      duringRemoval: async () => {},
      /** Refuses every member added to the group. */
      refuseAdd: false,
    };
    const removeMember = groups.removeMember.bind(groups);
    groups.removeMember = async (group, member) => {
      await hooks.duringRemoval();
      return removeMember(group, member);
    };
    const addMember = groups.addMember.bind(groups);
    groups.addMember = async (group, member) => {
      if (hooks.refuseAdd)
        throw new GcpCoreError('FORBIDDEN', 'not allowed on the group', {
          status: 403,
          operation: 'memberships.create',
        });
      return addMember(group, member);
    };
    const replica = async () => {
      const p = await startPlugin(
        { knex: db.knex, ...options },
        { directory, groups },
      );
      stops.push(p.stop);
      return p;
    };
    const plugin = await replica();
    await plugin.run('subscription-refresh');
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'admin@example.com' });
    const members = async () =>
      (await groups.listMembers(GROUP)).map(m => m.email).sort();
    const records = (email = ME) =>
      db
        .knex('license_assignments')
        .where({ user_email: email })
        .whereNull('ended_at');
    const request = async (email = ME) => {
      const res = await plugin.post('/me/requests', email).send(CHECK);
      return res.body.requestId as number;
    };
    const submit = (id: number, email = ME) =>
      plugin.post(`/me/requests/${id}/submit`, email).then(r => r.body);
    /** The next run of the refresh switches to the new order. */
    const newOrder = (seats = 5) => google.add(NEXT, ago(1), seats);
    /** A license in Google, in the group and in the database. */
    const holder = async (
      email: string,
      order: string,
      extra: Record<string, unknown> = {},
    ) => {
      google.orders.get(order)!.licensed.set(email, undefined);
      await groups.addMember(GROUP, email);
      await db.knex('license_assignments').insert({
        user_email: email,
        subscription_id: order,
        source: 'AUTO',
        duration_code: '3M',
        assigned_at: ago(10),
        expires_at: ago(-80),
        ...extra,
      });
    };
    /** Holds the first call whose URL holds `suffix`. */
    const holdCall = (suffix: string) => {
      const g = gate();
      let held = false;
      google.before = async url => {
        if (held || !url.includes(suffix)) return;
        held = true;
        await g.wait();
      };
      return g;
    };
    return {
      ...plugin,
      replica,
      google,
      groups,
      hooks,
      members,
      records,
      request,
      submit,
      newOrder,
      holder,
      holdCall,
      directory: directory.state,
    };
  }

  /** One record, on the new order, seated in Google and in the group, also after the next refresh. */
  async function expectLicensedOnNext(s: Awaited<ReturnType<typeof setup>>) {
    await s.run('subscription-refresh');
    expect(await s.records()).toMatchObject([{ subscription_id: NEXT }]);
    expect(s.google.licensed(NEXT)).toContain(ME);
    expect(await s.members()).toContain(ME);
  }

  it('assigned before the switch: migrated', async () => {
    const s = await setup();
    expect(await s.submit(await s.request())).toMatchObject({
      outcome: 'ASSIGNED',
    });
    s.newOrder();
    await expectLicensedOnNext(s);
  });

  it('the switch runs while the assignment on the old order is in flight', async () => {
    const s = await setup();
    const id = await s.request();
    const g = s.holdCall(`${ORDER}/licensePool:assign`);
    const answer = s.submit(id);
    await g.reached;
    s.newOrder();
    await s.run('subscription-refresh');
    g.open();
    expect(await answer).toMatchObject({ outcome: 'ASSIGNED' });
    await expectLicensedOnNext(s);
  });

  it('the same between two replicas', async () => {
    const s = await setup();
    const other = await s.replica();
    const id = await s.request();
    const g = s.holdCall(`${ORDER}/licensePool:assign`);
    const answer = s.submit(id);
    await g.reached;
    s.newOrder();
    await other.run('subscription-refresh');
    g.open();
    expect(await answer).toMatchObject({ outcome: 'ASSIGNED' });
    await expectLicensedOnNext(s);
  });

  it('submitted while the switch holds the pool: nothing is taken on the old order', async () => {
    const s = await setup();
    await s.holder(OTHER, ORDER);
    const id = await s.request();
    s.newOrder();
    const g = s.holdCall(`${NEXT}/licensePool:assign`);
    const refresh = s.run('subscription-refresh');
    await g.reached;
    // The fulfilment has read the old order, still current until the switch commits, and waits for the pool.
    const answer = s.submit(id);
    await waitForLockWaiters(db.knex, 1);
    g.open();
    await refresh;
    expect(await answer).toMatchObject({ outcome: 'ASSIGNED' });
    expect(s.google.licensed(ORDER)).not.toContain(ME);
    await expectLicensedOnNext(s);
  });

  it('the new pool is full once switched: queued, never a record or a seat on top', async () => {
    const s = await setup();
    await s.holder(OTHER, ORDER);
    const id = await s.request();
    const g = s.holdCall(`${ORDER}/licensePool:assign`);
    const answer = s.submit(id);
    await g.reached;
    s.newOrder(1);
    await s.run('subscription-refresh');
    g.open();
    expect(await answer).toMatchObject({ outcome: 'QUEUED' });
    expect(await s.records()).toEqual([]);
    expect(s.google.licensed(NEXT)).toEqual([OTHER]);
  });

  it('the old order is gone when the assignment reaches Google: assigned on the new one, not failed', async () => {
    const s = await setup();
    const id = await s.request();
    const g = s.holdCall(`${ORDER}/licensePool:assign`);
    const answer = s.submit(id);
    await g.reached;
    s.newOrder();
    s.google.orders.get(ORDER)!.gone = true;
    await s.run('subscription-refresh');
    g.open();
    expect(await answer).toMatchObject({ outcome: 'ASSIGNED' });
    await expectLicensedOnNext(s);
  });

  /** Nothing refused: a replaced order says nothing about the access of the plugin. */
  async function expectNoRefusal() {
    expect(await db.knex('access_refusals')).toEqual([]);
    expect(
      await db.knex('gca_audit_log').where({ action: 'google.access.refused' }),
    ).toEqual([]);
  }

  it('the old order answers 403 to the assignment once replaced: assigned on the new one', async () => {
    const s = await setup();
    const id = await s.request();
    const g = s.holdCall(`${ORDER}/licensePool:assign`);
    const answer = s.submit(id);
    await g.reached;
    s.newOrder();
    await s.run('subscription-refresh');
    s.google.orders.get(ORDER)!.forbidden = true;
    g.open();
    expect(await answer).toMatchObject({ outcome: 'ASSIGNED' });
    await expectNoRefusal();
    await expectLicensedOnNext(s);
  });

  it('the old order answers 403 to the list of its users once replaced: the retry is served', async () => {
    const s = await setup();
    const id = await s.request();
    s.google.orders.get(ORDER)!.refusing = true;
    expect(await s.submit(id)).toMatchObject({ outcome: 'BUFFERED' });
    const g = s.holdCall(`${ORDER}/licensePool:enumerateLicensedUsers`);
    const retry = s.run('buffer-retry');
    await g.reached;
    s.newOrder();
    await s.run('subscription-refresh');
    s.google.orders.get(ORDER)!.forbidden = true;
    g.open();
    expect(await retry).toMatchObject({ status: 'OK' });
    await expectNoRefusal();
    await expectLicensedOnNext(s);
  });

  it('the old order answers 403 to the read of its pool, replaced meanwhile: assigned on the new one', async () => {
    const s = await setup();
    const id = await s.request();
    let once = false;
    // The read runs under the pool lock, which a switch needs: the current order is moved directly.
    s.google.before = async url => {
      if (once || !url.endsWith(`${ORDER}/licensePool`)) return;
      once = true;
      s.newOrder();
      s.google.orders.get(ORDER)!.forbidden = true;
      await db
        .knex('subscriptions')
        .where({ id: ORDER })
        .update({ is_current: false, state: 'INACTIVE' });
      await db
        .knex('subscriptions')
        .insert({ id: NEXT, state: 'ACTIVE', is_current: true });
    };
    expect(await s.submit(id)).toMatchObject({ outcome: 'ASSIGNED' });
    await expectNoRefusal();
    expect(await s.records()).toMatchObject([{ subscription_id: NEXT }]);
  });

  it.each([
    { seats: 5, outcome: 'ASSIGNED' },
    { seats: 1, outcome: 'QUEUED' },
  ])(
    'crash after the Google assignment, then a switch to $seats seat(s): $outcome on retry',
    async ({ seats, outcome }) => {
      const s = await setup();
      await s.holder(OTHER, ORDER);
      const id = await s.request();
      // The record cannot be written: what a crash between the Google call and the commit leaves behind.
      await db.knex.raw(`
        CREATE FUNCTION crash() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'crash'; END $$;
        CREATE TRIGGER crash BEFORE INSERT ON license_assignments FOR EACH ROW EXECUTE FUNCTION crash()`);
      await s.submit(id);
      await db.knex.raw('DROP TRIGGER crash ON license_assignments');
      expect(s.google.licensed(ORDER)).toContain(ME);
      s.newOrder(seats);
      await s.run('subscription-refresh');
      expect(await s.submit(id)).toMatchObject({ outcome });
      // Queued: the new pool holds the other license only; assigned: both.
      expect(s.google.licensed(NEXT)).toEqual(
        outcome === 'QUEUED' ? [OTHER] : [ME, OTHER],
      );
      await s.run('subscription-refresh');
      expect(await s.records()).toMatchObject(
        outcome === 'QUEUED' ? [] : [{ subscription_id: NEXT }],
      );
    },
  );

  it('the record is written just before the switch takes the pool: migrated', async () => {
    const s = await setup();
    const id = await s.request();
    const g = s.holdCall(`${ORDER}/licensePool:assign`);
    const answer = s.submit(id);
    await g.reached;
    const lock = await holdPoolLock(db.knex);
    g.open();
    await waitForLockWaiters(db.knex, 1);
    s.newOrder();
    await lock.release();
    await answer;
    await s.run('subscription-refresh');
    await expectLicensedOnNext(s);
  });

  it('stops following after three switches under one assignment: buffered', async () => {
    const s = await setup();
    const id = await s.request();
    let switches = 0;
    let busy = false;
    s.google.before = async url => {
      if (busy || switches >= 5 || !url.endsWith('/licensePool:assign')) return;
      busy = true;
      switches++;
      s.google.add(
        `billingAccounts/BA/orders/order-${switches + 1}`,
        ago(10 - switches),
        5,
      );
      await s.run('subscription-refresh');
      busy = false;
    };
    expect(await s.submit(id)).toMatchObject({ outcome: 'BUFFERED' });
    expect(switches).toBe(3);
    expect(await s.records()).toEqual([]);
  });

  it('a replaced order refusing the list of its users does not fail a retry', async () => {
    const s = await setup();
    const id = await s.request();
    s.google.orders.get(ORDER)!.refusing = true;
    expect(await s.submit(id)).toMatchObject({ outcome: 'BUFFERED' });
    const g = s.holdCall(`${ORDER}/licensePool:enumerateLicensedUsers`);
    const retry = s.run('buffer-retry');
    await g.reached;
    s.newOrder();
    await s.run('subscription-refresh');
    s.google.orders.get(ORDER)!.gone = true;
    g.open();
    await retry;
    await expectLicensedOnNext(s);
  });

  it('switches even when the usage of the previous order cannot be read', async () => {
    const s = await setup();
    await s.holder(ME, ORDER);
    s.google.orders.get(ORDER)!.unreadable = true;
    s.newOrder();
    await expectLicensedOnNext(s);
  });

  it('purge removes nothing when the usage of the current order cannot be read', async () => {
    const s = await setup();
    await s.holder(ME, ORDER);
    s.google.orders.get(ORDER)!.unreadable = true;
    expect(await s.run('purge')).toMatchObject({ status: 'FAILED' });
    expect(await s.records()).toHaveLength(1);
  });

  /** `ME` is in the group without a license: the next reconciliation wants them out. */
  describe('a license assigned while the group reconciliation runs', () => {
    it.each(['the listing of the members', 'its removal'])(
      'keeps its access when it is served during %s',
      async during => {
        const s = await setup();
        const id = await s.request();
        await s.groups.addMember(GROUP, ME);
        let served: unknown;
        let once = false;
        const serve = async () => {
          if (once) return;
          once = true;
          served = await s.submit(id);
        };
        let removals = 0;
        if (during === 'its removal') s.hooks.duringRemoval = serve;
        else {
          s.hooks.duringRemoval = async () => {
            removals++;
          };
          const listMembers = s.groups.listMembers.bind(s.groups);
          jest
            .spyOn(s.groups, 'listMembers')
            .mockImplementation(async group => {
              await serve();
              return listMembers(group);
            });
        }
        await s.run('subscription-refresh');
        expect(served).toMatchObject({ outcome: 'ASSIGNED' });
        expect(await s.members()).toContain(ME);
        // Licensed by the time of the removal: never taken out, not even for a moment.
        expect(removals).toBe(0);
      },
    );
  });

  /** Every grant of the group goes through one place: whatever removed the member since, being served puts them back. */
  describe('the group, after a first attempt had granted it', () => {
    it('queued by a switch, removed by the refresh, then served from the queue', async () => {
      const s = await setup();
      await s.holder(OTHER, ORDER);
      const id = await s.request();
      const g = s.holdCall(`${ORDER}/licensePool:assign`);
      const answer = s.submit(id);
      await g.reached;
      s.newOrder(1);
      await s.run('subscription-refresh');
      g.open();
      expect(await answer).toMatchObject({ outcome: 'QUEUED' });
      expect(
        await db.knex('license_requests').where({ id }).first(),
      ).toMatchObject({ credentials_at: null });
      await s.run('subscription-refresh');
      expect(await s.members()).not.toContain(ME);
      s.google.orders.get(NEXT)!.seats = 2;
      await s.run('queue');
      expect(await s.records()).toMatchObject([{ subscription_id: NEXT }]);
      expect(await s.members()).toContain(ME);
    });

    it('buffered, removed meanwhile, then served by the retry', async () => {
      const s = await setup();
      const id = await s.request();
      s.google.orders.get(ORDER)!.refusing = true;
      expect(await s.submit(id)).toMatchObject({ outcome: 'BUFFERED' });
      await s.groups.removeMember(GROUP, ME);
      s.google.orders.get(ORDER)!.refusing = false;
      await s.run('buffer-retry');
      expect(await s.records()).toHaveLength(1);
      expect(await s.members()).toContain(ME);
    });

    it('crashed before the record, removed meanwhile, then submitted again', async () => {
      const s = await setup();
      const id = await s.request();
      await db.knex.raw(`
        CREATE FUNCTION crash() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'crash'; END $$;
        CREATE TRIGGER crash BEFORE INSERT ON license_assignments FOR EACH ROW EXECUTE FUNCTION crash()`);
      await s.submit(id);
      await db.knex.raw('DROP TRIGGER crash ON license_assignments');
      await s.groups.removeMember(GROUP, ME);
      expect(await s.submit(id)).toMatchObject({ outcome: 'ASSIGNED' });
      expect(await s.members()).toContain(ME);
    });
  });

  it('keeps the member whose request a worker holds', async () => {
    const s = await setup();
    await s.groups.addMember(GROUP, ME);
    await db.knex('license_requests').insert({
      user_email: ME,
      status: 'DRAFT',
      duration_code: '3M',
      processing_until: new Date(Date.now() + 60_000),
    });
    await s.run('subscription-refresh');
    expect(await s.members()).toContain(ME);
  });

  describe('a record already left on the previous order', () => {
    /** `NEXT` current, one record still on `ORDER`, its holder dropped from the group as before the fix. */
    async function stranded(
      seats = 5,
      usedDaysAgo?: number,
      extra: Record<string, unknown> = {},
    ) {
      const s = await setup();
      s.newOrder(seats);
      await s.run('subscription-refresh');
      await s.holder(ME, ORDER, extra);
      if (usedDaysAgo !== undefined)
        s.google.orders.get(ORDER)!.licensed.set(ME, ago(usedDaysAgo));
      return s;
    }

    it('is moved to the current order, its holder seated and put back in the group', async () => {
      const s = await stranded();
      await s.groups.removeMember(GROUP, ME);
      await s.run('subscription-refresh');
      await expectLicensedOnNext(s);
      expect(await db.knex('deviations').whereNull('resolved_at')).toEqual([]);
      await s.run('purge');
      expect(await s.records()).toHaveLength(1);
    });

    it('without a free seat: kept, still in the group, and recorded as a deviation', async () => {
      const s = await stranded(1);
      await s.holder(OTHER, NEXT);
      await s.run('subscription-refresh');
      expect(await s.records()).toMatchObject([{ subscription_id: ORDER }]);
      expect(await s.members()).toContain(ME);
      expect(
        await db.knex('deviations').whereNull('resolved_at'),
      ).toMatchObject([
        { user_email: ME, subscription_id: NEXT, kind: 'DB_ONLY' },
      ]);
    });

    it.each([
      { name: 'the old order is gone', reserved: false, priority: 10 },
      { name: 'an administrator reservation', reserved: true, priority: 15 },
    ])(
      'without a free seat once $name: head of the waiting list, told, and served first',
      async ({ reserved, priority }) => {
        const s = await stranded(
          1,
          undefined,
          reserved
            ? {
                admin_reserved: true,
                admin_reserved_by: 'admin@example.com',
                admin_reserved_at: ago(10),
              }
            : {},
        );
        await s.holder(OTHER, NEXT);
        s.google.orders.get(ORDER)!.gone = true;
        await s.run('subscription-refresh');
        expect(await s.records()).toEqual([]);
        expect(await db.knex('queue_entries')).toMatchObject([
          { user_email: ME, priority, status: 'WAITING' },
        ]);
        expect(await db.knex('license_requests')).toMatchObject([
          {
            origin: 'MIGRATION',
            duration_code: '3M',
            decision: reserved ? 'APPROVED' : null,
            decision_by: reserved ? 'admin@example.com' : null,
          },
        ]);
        expect(await s.members()).not.toContain(ME);
        expect(
          await db.knex('notifications').where({ recipient: ME }),
        ).toMatchObject([{ event_type: 'removedSubscription' }]);
        // The seat that frees up is theirs.
        s.google.orders.get(NEXT)!.seats = 2;
        await s.run('queue');
        await expectLicensedOnNext(s);
      },
    );

    it('a requeue leaves an owner of the group in it', async () => {
      const s = await stranded(1);
      await s.holder(OTHER, NEXT);
      s.google.orders.get(ORDER)!.gone = true;
      const listMembers = s.groups.listMembers.bind(s.groups);
      jest.spyOn(s.groups, 'listMembers').mockImplementation(async group =>
        (await listMembers(group)).map(m => ({
          ...m,
          roles: m.email === ME ? ['OWNER' as const] : m.roles,
        })),
      );
      await s.run('subscription-refresh');
      expect(await s.records()).toEqual([]);
      expect(await s.members()).toContain(ME);
    });

    it('keeps the approval of the request that got the license', async () => {
      const s = await setup();
      s.newOrder(1);
      await s.run('subscription-refresh');
      const [{ id }] = await db
        .knex('license_requests')
        .insert({
          user_email: ME,
          status: 'ASSIGNED',
          duration_code: '3M',
          decision: 'APPROVED',
          decision_by: 'admin@example.com',
        })
        .returning('id');
      await s.holder(ME, ORDER, { request_id: id });
      await s.holder(OTHER, NEXT);
      s.google.orders.get(ORDER)!.gone = true;
      await s.run('subscription-refresh');
      expect(
        await db.knex('license_requests').where({ origin: 'MIGRATION' }),
      ).toMatchObject([{ status: 'QUEUED', dir_provider: 'approval' }]);
    });

    it('leaves the free seat to the assignment in progress', async () => {
      const s = await stranded(1);
      await db.knex('license_requests').insert({
        user_email: OTHER,
        status: 'DRAFT',
        duration_code: '3M',
        reserved_at: new Date(),
        reserved_order: NEXT,
      });
      await s.run('subscription-refresh');
      expect(await s.records()).toMatchObject([{ subscription_id: ORDER }]);
      expect(s.google.licensed(NEXT)).toEqual([]);
    });

    it.each([
      {
        name: 'its old order cannot be read',
        unreadable: true,
        extra: {},
      },
      {
        name: 'it has expired',
        unreadable: false,
        extra: { assigned_at: ago(90), expires_at: ago(1) },
      },
    ])('without a free seat, not requeued when $name', async c => {
      const s = await stranded(1, undefined, c.extra);
      await s.holder(OTHER, NEXT);
      const old = s.google.orders.get(ORDER)!;
      if (c.unreadable) old.unreadable = true;
      else old.licensed.delete(ME);
      await s.run('subscription-refresh');
      expect(await s.records()).toMatchObject([{ subscription_id: ORDER }]);
      expect(await db.knex('queue_entries')).toEqual([]);
    });

    it('Google refuses the move: the run still reconciles and keeps the holder in the group', async () => {
      const s = await stranded();
      s.google.orders.get(NEXT)!.refusing = true;
      const run = await s.run('subscription-refresh');
      expect(run.status).toBe('OK');
      expect(await s.records()).toMatchObject([{ subscription_id: ORDER }]);
      expect(await s.members()).toContain(ME);
    });

    it('gets the group back when it is seated on its own order only', async () => {
      const s = await stranded(1);
      await s.holder(OTHER, NEXT);
      await s.groups.removeMember(GROUP, ME);
      await s.run('subscription-refresh');
      expect(await s.members()).toContain(ME);
    });

    it('is not purged as unused when it is used on its own order', async () => {
      const s = await stranded(5, 0);
      await s.run('purge');
      expect(await s.records()).toHaveLength(1);
    });

    it('is not purged as unused when the usage of its order cannot be read', async () => {
      const s = await stranded();
      s.google.orders.get(ORDER)!.unreadable = true;
      await s.run('purge');
      expect(await s.records()).toHaveLength(1);
    });
  });

  // Issue #95: the one-open-request rule; the holder is in line for a new license, a full period.
  it('closes the waiting renewal of a holder the new pool cannot seat', async () => {
    const s = await setup();
    await s.holder(ME, ORDER, { admin_reserved: true });
    await s.holder(OTHER, ORDER, { expires_at: ago(-5) });
    s.directory.code = 'XXX999';
    const refused = await s.post('/me/renew', OTHER).send({});
    const id = refused.body.requestId;
    await s.post(`/me/requests/${id}/escalate`, OTHER).send({
      orgUnit: 'Unit A',
      project: 'Project B',
      reason: 'I still need it for the migration',
    });
    // Eligible again, so that the check of that run keeps them in the list.
    s.directory.code = 'ENG1';
    s.newOrder(1);
    await s.run('subscription-refresh');
    // The switch starts a `queue` run, which checks the displaced holder again: it is let end.
    await s.settled();
    expect(
      await db.knex('license_requests').where({ id }).first(),
    ).toMatchObject({ status: 'ABANDONED', decision: null });
    const status = await s.get('/me/status', OTHER);
    expect(status.body.state).toBe('WAITING_LIST');
    const [told] = await db
      .knex('notifications')
      .where({ recipient: OTHER, event_type: 'removedSubscription' });
    expect(told.body_text).toContain('renewal request is closed');
    const approval = await s.post(`/admin/approvals/${id}/approve`, ME);
    expect(approval.status).toBe(409);
  });

  // Review of #137: both take the pool lock first, so that neither holds a row the other needs.
  it('approves a renewal while a switch displaces its holder, without a deadlock', async () => {
    const s = await setup();
    await s.holder(ME, ORDER, { admin_reserved: true });
    await s.holder(OTHER, ORDER, { expires_at: ago(-5) });
    s.directory.code = 'XXX999';
    const refused = await s.post('/me/renew', OTHER).send({});
    const id = refused.body.requestId;
    await s.post(`/me/requests/${id}/escalate`, OTHER).send({
      orgUnit: 'Unit A',
      project: 'Project B',
      reason: 'I still need it for the migration',
    });
    // The approval stops right after it locked the request, until the switch waits on a lock too.
    await db.knex.raw(`
      CREATE FUNCTION hold_decision() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(1, 1);
        RETURN NEW;
      END $$;
      CREATE TRIGGER hold_decision BEFORE UPDATE OF decision ON license_requests
        FOR EACH ROW EXECUTE FUNCTION hold_decision();`);
    // The barrier and the looks at the locks have their own connections: the plugin keeps its whole pool.
    const own = knexFactory({
      client: 'pg',
      connection: db.knex.client.config.connection,
      pool: { min: 0, max: 2 },
    });
    const barrier = await own.transaction();
    await barrier.raw('select pg_advisory_xact_lock(1, 1)');
    const approval = s
      .post(`/admin/approvals/${id}/approve`, ME)
      .then(r => r.status);
    try {
      await waitForLockWaiters(own, 1);
      s.newOrder(1);
      const switched = s.run('subscription-refresh');
      // The switch waits for the pool (an advisory lock) or, without it, for the row of the request.
      await waitForBlockedSessions(own, 2);
      await barrier.commit();
      expect(await approval).toBe(200);
      expect(await switched).toMatchObject({ status: 'OK' });
    } finally {
      if (!barrier.isCompleted()) await barrier.commit();
      await own.destroy();
    }
    expect(await s.records(OTHER)).toHaveLength(0);
  }, 30_000);

  // Issue #140: the removal ends the record of an order the license has left meanwhile.
  describe('a switch landing while a removal unassigns', () => {
    /** ME with an expired license; the switch commits before Google answers the removal on the old order. */
    async function removing(then: () => void = () => {}) {
      const s = await setup();
      await s.holder(ME, ORDER, { expires_at: ago(1) });
      let switched = false;
      s.google.before = async url => {
        if (switched || !url.includes(`${ORDER}/licensePool:unassign`)) return;
        switched = true;
        s.newOrder();
        await s.run('subscription-refresh');
        then();
      };
      return s;
    }

    it('removes the seat of the new order too, and only then ends the record', async () => {
      const s = await removing();
      expect(await s.run('purge')).toMatchObject({
        status: 'OK',
        summary: { expired: 1, failed: 0 },
      });
      expect(s.google.licensed(NEXT)).toEqual([]);
      expect(s.google.licensed(ORDER)).toEqual([]);
      expect(await s.records()).toEqual([]);
      expect(await s.members()).toEqual([]);
    });

    it('leaves the access of who has a license again once theirs ended', async () => {
      const s = await setup();
      await s.holder(ME, ORDER, { expires_at: ago(1) });
      // A new license, taken as soon as the former one ends.
      await db.knex.raw(`
        CREATE FUNCTION again() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO license_assignments
            (user_email, subscription_id, source, duration_code, assigned_at, expires_at)
          VALUES (OLD.user_email, OLD.subscription_id, 'AUTO', '1M', now(), now() + interval '30 days');
          RETURN NULL;
        END $$;
        CREATE TRIGGER again AFTER UPDATE OF ended_at ON license_assignments
          FOR EACH ROW EXECUTE FUNCTION again();`);
      expect(await s.run('purge')).toMatchObject({ summary: { expired: 1 } });
      expect(await s.records()).toHaveLength(1);
      expect(await s.members()).toEqual([ME]);
    });

    it('leaves the access of who a fulfilment is about to give a license', async () => {
      const s = await setup();
      await s.holder(ME, ORDER, { expires_at: ago(1) });
      // Claimed by a job as soon as the former license ends, its record not written yet.
      await db.knex.raw(`
        CREATE FUNCTION claimed() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO license_requests (user_email, status, duration_code, processing_until)
          VALUES (OLD.user_email, 'QUEUED', '1M', now() + interval '5 minutes');
          RETURN NULL;
        END $$;
        CREATE TRIGGER claimed AFTER UPDATE OF ended_at ON license_assignments
          FOR EACH ROW EXECUTE FUNCTION claimed();`);
      expect(await s.run('purge')).toMatchObject({ summary: { expired: 1 } });
      expect(await s.records()).toEqual([]);
      expect(await s.members()).toEqual([ME]);
    });

    it('keeps a license moved while the removal waits for the pool', async () => {
      const s = await setup();
      await s.holder(ME, ORDER, { expires_at: ago(1) });
      let lock: Awaited<ReturnType<typeof holdPoolLock>> | undefined;
      let held = false;
      s.google.before = async url => {
        if (held || !url.includes(`${ORDER}/licensePool:unassign`)) return;
        held = true;
        lock = await holdPoolLock(db.knex);
      };
      const run = s.run('purge');
      while (!lock) await new Promise(r => setTimeout(r, 10));
      await waitForLockWaiters(db.knex, 1);
      // What a switch committing during that wait leaves.
      await switchOrder(db.knex);
      await db.knex('license_assignments').update({ subscription_id: NEXT });
      await lock.release();
      expect(await run).toMatchObject({ summary: { expired: 0, failed: 1 } });
      expect(await s.records()).toMatchObject([{ subscription_id: NEXT }]);
      expect(await s.members()).toEqual([ME]);
    });

    it('keeps the record and the access while the new order cannot release the seat', async () => {
      const s = await removing(() => {
        s.google.orders.get(NEXT)!.forbidden = true;
      });
      expect(await s.run('purge')).toMatchObject({
        status: 'OK',
        summary: { expired: 0, failed: 1 },
      });
      expect(await s.records()).toMatchObject([{ subscription_id: NEXT }]);
      expect(await s.members()).toEqual([ME]);
      // The next run finishes the removal.
      s.google.orders.get(NEXT)!.forbidden = false;
      expect(await s.run('purge')).toMatchObject({ summary: { expired: 1 } });
      expect(s.google.licensed(NEXT)).toEqual([]);
      expect(await s.records()).toEqual([]);
    });
  });

  describe('keeps the state of the record it replaces', () => {
    /**
     * OTHER's license is recorded from Google as `access_withheld`, then does not fit in the new order: it ends and
     * OTHER waits again, until a seat is free.
     */
    async function replaced(
      prepare: (
        s: Awaited<ReturnType<typeof setup>>,
      ) => Promise<void> = async () => {},
      options: Parameters<typeof setup>[0] = {},
    ) {
      const s = await setup(options);
      s.google.orders.get(ORDER)!.seats = 0;
      expect(await s.submit(await s.request(OTHER), OTHER)).toMatchObject({
        outcome: 'QUEUED',
      });
      await s.settled();
      s.google.orders.get(ORDER)!.seats = 5;
      s.google.orders.get(ORDER)!.licensed.set(OTHER, undefined);
      s.directory.noCode.add(OTHER);
      const entry = await db.knex('queue_entries').first('id');
      const removal = await s
        .post(`/admin/queue/${entry.id}/remove`)
        .send({ reason: 'Not needed' });
      expect(removal.body.outcome).toBe('LICENSED');
      expect(await s.records(OTHER)).toMatchObject([{ access_withheld: true }]);
      await prepare(s);
      // One seat on the new order, kept by a reserved license.
      await s.holder(ME, ORDER, { admin_reserved: true });
      s.newOrder(1);
      await s.run('subscription-refresh');
      await s.settled();
      expect(await s.records(OTHER)).toEqual([]);
      s.google.orders.get(NEXT)!.seats = 5;
      return s;
    }
    const serve = async (s: Awaited<ReturnType<typeof setup>>) => {
      await s.run('subscription-refresh');
      await s.run('queue');
      await s.settled();
    };

    it('when the directory still does not confirm the person', async () => {
      const s = await replaced();
      await serve(s);
      await s.run('subscription-refresh');
      expect(await s.records(OTHER)).toMatchObject([
        { subscription_id: NEXT, access_withheld: true },
      ]);
      expect(await s.members()).not.toContain(OTHER);
    });

    it('through a delayed assignment too', async () => {
      const s = await replaced();
      s.google.orders.get(NEXT)!.refusing = true;
      await serve(s);
      s.google.orders.get(NEXT)!.refusing = false;
      await s.run('buffer-retry');
      await s.settled();
      expect(await s.records(OTHER)).toMatchObject([{ access_withheld: true }]);
      expect(await s.members()).not.toContain(OTHER);
    });

    it('and lifts it once the directory, asked again, confirms the person', async () => {
      const s = await replaced();
      s.directory.noCode.delete(OTHER);
      await serve(s);
      expect(await s.records(OTHER)).toMatchObject([
        { access_withheld: false },
      ]);
      expect(await s.members()).toContain(OTHER);
    });

    it('does not count a license given without the group write as proof of access', async () => {
      const s = await replaced();
      // Ahead of OTHER, someone who can be served: every group write is refused.
      const at = new Date(Date.now() + 1000);
      const [{ id }] = await db
        .knex('license_requests')
        .insert({
          user_email: 'next.person@example.com',
          status: 'QUEUED',
          duration_code: '1M',
          dir_outcome: 'OK',
          ...CHECKED,
          queued_at: at,
        })
        .returning('id');
      await db.knex('queue_entries').insert({
        request_id: id,
        user_email: 'next.person@example.com',
        enqueued_at: at,
        priority: 20,
      });
      s.hooks.refuseAdd = true;
      for (let i = 0; i < 4; i++) {
        await s.run('queue').catch(() => {});
        await s.settled();
      }
      expect(await s.records(OTHER)).toMatchObject([{ access_withheld: true }]);
      expect(await db.knex('access_refusals')).not.toEqual([]);
      // Nothing shows that the refusal is about this person.
      expect(
        await db.knex('queue_entries').where({ request_id: id }).first(),
      ).toMatchObject({ status: 'WAITING', refusal_proven_at: null });
      expect(
        await db.knex('license_requests').where({ id }).first(),
      ).toMatchObject({ status: 'QUEUED' });
    });

    it('asks with the answers stored with the request of the record', async () => {
      let strict = false;
      const s = await replaced(
        async () => {
          await db
            .knex('license_requests')
            .update({ form_answers_json: JSON.stringify({ team: 'core' }) });
          strict = true;
        },
        {
          rules: [
            {
              id: 'team',
              order: 100,
              evaluate: async ({ formAnswers }) => ({
                eligible: !strict || formAnswers.team === 'core',
              }),
            },
          ],
        },
      );
      s.directory.noCode.delete(OTHER);
      await serve(s);
      expect(await s.records(OTHER)).toMatchObject([
        { access_withheld: false },
      ]);
    });

    it('and reads an approval carried over as such', async () => {
      const s = await replaced(async () => {
        await db
          .knex('license_requests')
          .update({ decision: 'APPROVED', decision_by: ME });
      });
      await serve(s);
      expect(await s.records(OTHER)).toMatchObject([
        { access_withheld: false },
      ]);
      expect(await s.members()).toContain(OTHER);
    });

    it('and asks again later when the directory does not answer', async () => {
      const s = await replaced();
      s.directory.noCode.delete(OTHER);
      s.directory.down = true;
      await serve(s);
      expect(await s.records(OTHER)).toMatchObject([
        { access_withheld: true, access_unanswered: true },
      ]);
      expect(await s.members()).not.toContain(OTHER);
      s.directory.down = false;
      await s.run('subscription-refresh');
      expect(await s.records(OTHER)).toMatchObject([
        { access_withheld: false },
      ]);
      expect(await s.members()).toContain(OTHER);
    });
  });
});
