// An approved request is checked again in the directory just before the license is given (issue #26, operator decision
// of 2026-12-25). Through the started plugin, live. ME administers, OTHER and others wait.
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';
import { ADMIN } from './__testUtils__/escalations';
import {
  NEW_ORDER,
  newOrderUsers,
  switchOrder,
} from './__testUtils__/googleRaces';
import { GROUP, OTHER, StartOptions } from './__testUtils__/startedPlugin';
import { startWithWaiting } from './__testUtils__/waiting';

const LEAVER = 'gone.person@example.com';
const NEXT = 'next.person@example.com';
const HOUR = 60 * 60 * 1000;

describeWithDatabase('checked again before serving (PostgreSQL 16)', () => {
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

  async function start(
    options: Partial<StartOptions> & { directoryId?: string } = {},
  ) {
    const plugin = await startWithWaiting(db.knex, options);
    started.push(plugin);
    return plugin;
  }
  type Plugin = Awaited<ReturnType<typeof start>>;

  const APPROVED = { decision: 'APPROVED', decision_by: 'alice@example.com' };
  /** Stored in the order they wait. */
  const waits = (
    plugin: Plugin,
    email: string,
    request: Record<string, unknown> = APPROVED,
    minutes = 0,
  ) =>
    plugin.stored(email, 'QUEUED', request, {
      at: new Date(Date.now() - HOUR + minutes * 60_000),
    });
  const delayed = (plugin: Plugin, email: string) =>
    plugin.stored(email, 'BUFFERED', APPROVED);
  const served = async (email: string) =>
    !!(await db
      .knex('license_assignments')
      .where({ user_email: email })
      .whereNull('ended_at')
      .first());
  const listed = async (plugin: Plugin) =>
    (await plugin.get('/admin/queue')).body.items.map(
      (e: { userEmail: string; waitingFor: string }) => [
        e.userEmail,
        e.waitingFor,
      ],
    );
  const told = (plugin: Plugin) => plugin.mails('adminRequestHeld');

  it.each([
    ['approved by an administrator, not found', APPROVED, 'gone'],
    ['approved by an administrator, inactive', APPROVED, 'inactive'],
    ['accepted automatically, inactive', {}, 'inactive'],
  ] as const)(
    'holds a waiting request %s, and serves the next',
    async (_, how, state) => {
      const plugin = await start();
      const gone = await waits(plugin, LEAVER, how);
      await waits(plugin, NEXT, APPROVED, 1);
      plugin.directory[state].add(LEAVER);

      const run = await plugin.run('queue');
      expect(run.summary).toMatchObject({ served: 1, held: [gone.requestId] });
      expect(await served(LEAVER)).toBe(false);
      expect(await served(NEXT)).toBe(true);
      expect(plugin.google.assignCalls).not.toContain(LEAVER);
      expect(await plugin.request(gone.requestId)).toMatchObject({
        status: 'QUEUED',
      });
      expect(await listed(plugin)).toEqual([[LEAVER, 'account-gone']]);
      await plugin.run('queue');
      expect((await told(plugin)).map(m => m.text)).toEqual([
        expect.stringContaining(LEAVER),
      ]);
      expect(await plugin.audits('request.hold')).toHaveLength(1);
    },
  );

  it('serves a held request once the directory confirms the account again', async () => {
    const plugin = await start();
    const { requestId } = await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    await plugin.run('queue');
    plugin.directory.gone.clear();
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(true);
    expect((await plugin.request(requestId)).held_at).toBeNull();
  });

  it('lets an administrator remove a held request', async () => {
    const plugin = await start();
    const { entryId, requestId } = await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    await plugin.run('queue');
    const res = await plugin
      .post(`/admin/queue/${entryId}/remove`)
      .send({ reason: 'Left' });
    expect(res.body.outcome).toBe('CLOSED');
    expect((await plugin.request(requestId)).status).toBe('ABANDONED');
  });

  it('keeps the place while the directory is down, and serves at a later run', async () => {
    const plugin = await start();
    const { requestId } = await waits(plugin, LEAVER);
    plugin.directory.down = true;
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(false);
    expect((await plugin.request(requestId)).held_at).toBeNull();
    expect(await told(plugin)).toEqual([]);
    plugin.directory.down = false;
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(true);
  });

  it('serves whom the catalog does not list: it proves nothing', async () => {
    const plugin = await start({ directoryId: 'catalog' });
    await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(true);
  });

  it.each([
    ['the retry job', { held: 1 }],
    ['Retry now', { outcome: 'KEPT', message: expect.stringMatching(/held/) }],
  ])(
    'holds a delayed request at %s, which an administrator can abandon',
    async (who, answer) => {
      const plugin = await start();
      const { entryId, requestId } = await delayed(plugin, LEAVER);
      plugin.directory.inactive.add(LEAVER);
      const said =
        who === 'Retry now'
          ? (await plugin.post(`/admin/buffer/${entryId}/retry`)).body
          : (await plugin.run('buffer-retry')).summary;
      expect(said).toMatchObject(answer);
      expect(await served(LEAVER)).toBe(false);
      expect(await plugin.request(requestId)).toMatchObject({
        status: 'BUFFERED',
      });
      expect(await told(plugin)).toHaveLength(1);
      const list = (await plugin.get('/admin/buffer')).body.items;
      expect(list).toMatchObject([{ waitingFor: 'account-gone' }]);
      const res = await plugin
        .post(`/admin/buffer/${entryId}/abandon`)
        .send({ reason: 'Left' });
      expect(res.body.outcome).toBe('CLOSED');
    },
  );

  it('checks an approval that resumes, and holds it in the waiting list', async () => {
    const plugin = await start();
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: LEAVER,
        status: 'PENDING_ADMIN',
        duration_code: '1M',
        escalated_at: new Date(),
        decided_at: new Date(),
        ...APPROVED,
      })
      .returning('id');
    plugin.directory.gone.add(LEAVER);
    await plugin.run('buffer-retry');
    expect(await served(LEAVER)).toBe(false);
    expect(await plugin.request(id)).toMatchObject({ status: 'QUEUED' });
    expect(await listed(plugin)).toEqual([[LEAVER, 'account-gone']]);
    expect(await told(plugin)).toHaveLength(1);
    // Nothing announces to them an approval they cannot use.
    expect(await plugin.mails('requestApproved')).toEqual([]);
  });

  it('leaves an approval to resume as it is while the directory is down', async () => {
    const plugin = await start();
    const [{ id }] = await db
      .knex('license_requests')
      .insert({
        user_email: LEAVER,
        status: 'PENDING_ADMIN',
        duration_code: '1M',
        escalated_at: new Date(),
        decided_at: new Date(),
        ...APPROVED,
      })
      .returning('id');
    plugin.directory.down = true;
    await plugin.run('buffer-retry');
    expect(await plugin.request(id)).toMatchObject({
      status: 'PENDING_ADMIN',
      held_at: null,
    });
    plugin.directory.down = false;
    await plugin.run('buffer-retry');
    expect(await served(LEAVER)).toBe(true);
  });

  it('keeps a held request held while the directory is down', async () => {
    const plugin = await start();
    const { requestId } = await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    await plugin.run('queue');
    plugin.directory.gone.clear();
    plugin.directory.down = true;
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(false);
    expect((await plugin.request(requestId)).held_at).not.toBeNull();
  });

  it('lets a newcomer take a free seat past a held request', async () => {
    const plugin = await start();
    await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    await plugin.run('queue');
    const check = await plugin
      .post('/me/requests')
      .send({ trainingAck: true, duration: '1M', answers: {} });
    const res = await plugin.post(
      `/me/requests/${check.body.requestId}/submit`,
    );
    expect(res.body.outcome).toBe('ASSIGNED');
  });

  it('asks about the other delayed requests before those that got no answer', async () => {
    const plugin = await start();
    for (let i = 0; i < 6; i++) {
      const email = `broken${i}@example.com`;
      await delayed(plugin, email);
      plugin.directory.broken.add(email);
    }
    await delayed(plugin, NEXT);
    await plugin.run('buffer-retry');
    expect(await served(NEXT)).toBe(false);
    await plugin.run('buffer-retry');
    expect(await served(NEXT)).toBe(true);
  });

  it('records, without the access, the license Google had already given', async () => {
    const plugin = await start();
    await waits(plugin, LEAVER);
    plugin.directory.gone.add(LEAVER);
    plugin.google.licensed.add(LEAVER);
    await plugin.run('queue');
    expect(
      await db.knex('license_assignments').where({ user_email: LEAVER }),
    ).toMatchObject([{ access_withheld: true }]);
  });

  it('serves nobody a run found gone while another was about to', async () => {
    const plugin = await start();
    const { requestId } = await waits(plugin, LEAVER);
    // What another run writes between this one's lookup and its claim.
    plugin.directory.onLookup = async email => {
      if (email !== LEAVER) return;
      plugin.directory.onLookup = undefined;
      await db
        .knex('license_requests')
        .where({ id: requestId })
        .update({ held_at: new Date(Date.now() + 1000) });
    };
    await plugin.run('queue');
    expect(await served(LEAVER)).toBe(false);
    expect(plugin.google.assignCalls).not.toContain(LEAVER);
  });

  it('counts no held request against the batch of a run', async () => {
    const plugin = await start();
    for (let i = 0; i < 55; i++) {
      const email = `gone${i}@example.com`;
      await waits(plugin, email, APPROVED, i / 100);
      plugin.directory.gone.add(email);
    }
    await waits(plugin, NEXT, APPROVED, 2);
    await plugin.run('queue');
    expect(await served(NEXT)).toBe(true);
  }, 60_000);

  it('stops asking a silent directory about the delayed requests', async () => {
    const plugin = await start();
    for (let i = 0; i < 12; i++) await delayed(plugin, `late${i}@example.com`);
    plugin.directory.down = true;
    plugin.directory.lookups.length = 0;
    await plugin.run('buffer-retry');
    expect(plugin.directory.lookups).toHaveLength(5);
  });

  it('asks again at each run, never keeping an answer', async () => {
    const plugin = await start();
    plugin.google.seats = 0;
    await waits(plugin, LEAVER);
    plugin.directory.lookups.length = 0;
    await plugin.run('queue');
    await plugin.run('queue');
    expect(plugin.directory.lookups).toEqual([LEAVER, LEAVER]);
  });

  // Review of #168: a request held once the access was given for it keeps none of it.
  describe('the access given for a request then held', () => {
    const SECOND = 'gca-more@example.com';
    const members = async (plugin: Plugin, group = GROUP) =>
      (await plugin.groups.listMembers(group)).map(m => m.email);
    const two = {
      config: {
        roles: { adminGroups: ['gca-admins@example.com'] },
        credentials: {
          mode: 'cloud-identity-groups',
          groups: [GROUP, SECOND],
        },
      },
    };
    /** OTHER's request, delayed after the group step, then gone from the directory. */
    async function delayedThenGone(
      options: Partial<StartOptions> = {},
      before: (plugin: Plugin) => Promise<unknown> = async () => {},
    ) {
      const plugin = await start(options);
      await before(plugin);
      const at = await plugin.buffer();
      expect(await members(plugin)).toContain(OTHER);
      plugin.directory.inactive.add(OTHER);
      return { plugin, ...at };
    }

    it('is taken back', async () => {
      const { plugin, requestId } = await delayedThenGone();
      await plugin.run('buffer-retry');
      expect((await plugin.request(requestId)).held_at).not.toBeNull();
      expect(await members(plugin)).not.toContain(OTHER);
      expect(await plugin.audits('credentials.revoke')).toHaveLength(1);
    });

    it('leaves a group the person was in before', async () => {
      const { plugin } = await delayedThenGone(two, p =>
        p.groups.addMember(SECOND, OTHER),
      );
      await plugin.run('buffer-retry');
      expect(await members(plugin)).not.toContain(OTHER);
      expect(await members(plugin, SECOND)).toContain(OTHER);
    });

    it('is left to another license', async () => {
      const { plugin } = await delayedThenGone();
      const order = await db.knex('subscriptions').first();
      await db.knex('license_assignments').insert({
        user_email: OTHER,
        subscription_id: order.id,
        source: 'AUTO',
        duration_code: '1M',
        assigned_at: new Date(),
        expires_at: new Date(Date.now() + 30 * 24 * HOUR),
      });
      await plugin.run('buffer-retry');
      expect(await members(plugin)).toContain(OTHER);
    });

    it('is taken back at a later run when the groups cannot be reached', async () => {
      const { plugin } = await delayedThenGone();
      const state: Set<string> = (plugin.groups as any).state.get(GROUP);
      const broken = jest.spyOn(state, 'delete').mockImplementation(() => {
        throw new Error('groups HTTP 503');
      });
      await plugin.run('buffer-retry');
      expect(await members(plugin)).toContain(OTHER);
      broken.mockRestore();
      // Also while the directory is down: what was given is not forgotten.
      plugin.directory.down = true;
      await plugin.run('buffer-retry');
      expect(await members(plugin)).not.toContain(OTHER);
    });

    it('is left while another request of theirs is being fulfilled', async () => {
      const { plugin } = await delayedThenGone();
      await db.knex('license_requests').insert({
        user_email: OTHER,
        status: 'ASSIGNED',
        duration_code: '1M',
        processing_until: new Date(Date.now() + HOUR),
      });
      await plugin.run('buffer-retry');
      expect(await members(plugin)).toContain(OTHER);
    });

    it('leaves alone a group that is not a target group anymore', async () => {
      const { plugin, requestId } = await delayedThenGone();
      await db
        .knex('license_requests')
        .where({ id: requestId })
        .update({ access_added: [GROUP, 'gca-old@example.com'] });
      await plugin.groups.addMember('gca-old@example.com', OTHER);
      await plugin.run('buffer-retry');
      expect(await members(plugin)).not.toContain(OTHER);
      expect(await members(plugin, 'gca-old@example.com')).toContain(OTHER);
    });

    it('is taken back whole when the groups given were not told apart', async () => {
      const { plugin, requestId } = await delayedThenGone();
      await db
        .knex('license_requests')
        .where({ id: requestId })
        .update({ access_added: ['*'] });
      await plugin.run('buffer-retry');
      expect(await members(plugin)).not.toContain(OTHER);
    });

    it('is not spared by the reconciliation as a request in flight', async () => {
      const { plugin } = await delayedThenGone();
      const state: Set<string> = (plugin.groups as any).state.get(GROUP);
      const broken = jest.spyOn(state, 'delete').mockImplementation(() => {
        throw new Error('groups HTTP 503');
      });
      await plugin.run('buffer-retry');
      broken.mockRestore();
      await plugin.run('subscription-refresh');
      expect(await members(plugin)).not.toContain(OTHER);
    });
  });

  describe('what a run costs', () => {
    const many = async (
      n: number,
      f: (email: string, i: number) => unknown,
    ) => {
      for (let i = 0; i < n; i++) await f(`gone${i}@example.com`, i);
    };

    it('tries the delayed request behind 200 held ones at the next run', async () => {
      const plugin = await start();
      await many(200, async email => {
        await delayed(plugin, email);
        plugin.directory.gone.add(email);
      });
      await delayed(plugin, NEXT);
      await plugin.run('buffer-retry');
      expect(await served(NEXT)).toBe(false);
      await plugin.run('buffer-retry');
      expect(await served(NEXT)).toBe(true);
    }, 180_000);

    it('asks about at most 200 delayed and 200 recorded waiting requests', async () => {
      const plugin = await start();
      await many(203, async (email, i) => {
        await waits(plugin, email, APPROVED, i / 100);
      });
      await db.knex('queue_entries').update({ check_failed_at: new Date() });
      await many(203, email => delayed(plugin, `late.${email}`));
      plugin.google.seats = 0;
      plugin.directory.down = false;
      plugin.directory.noStatus = new Set();
      plugin.directory.lookups.length = 0;
      await many(203, email => plugin.directory.gone.add(email));
      await plugin.run('queue');
      expect(plugin.directory.lookups).toHaveLength(200);
      plugin.directory.lookups.length = 0;
      await many(203, email => plugin.directory.gone.add(`late.${email}`));
      await plugin.run('buffer-retry');
      expect(plugin.directory.lookups).toHaveLength(200);
    }, 300_000);

    it('reads the licensed users of Google once, however many are held', async () => {
      const plugin = await start();
      await many(3, async email => {
        await delayed(plugin, email);
        plugin.directory.gone.add(email);
      });
      const reads = () =>
        jest
          .mocked(global.fetch)
          .mock.calls.filter(([url]) =>
            String(url).includes('enumerateLicensedUsers'),
          ).length;
      const before = reads();
      await plugin.run('buffer-retry');
      expect(reads() - before).toBe(1);
      expect(
        await db.knex('license_requests').whereNotNull('held_at'),
      ).toHaveLength(3);
    });

    it.each(['queue', 'buffer-retry'] as const)(
      'stops looking up after two minutes (%s)',
      async job => {
        const plugin = await start();
        await many(3, async (email, i) => {
          if (job === 'queue') await waits(plugin, email, APPROVED, i);
          else await delayed(plugin, email);
          plugin.directory.gone.add(email);
        });
        const real = Date.now.bind(Date);
        let late = 0;
        jest.spyOn(Date, 'now').mockImplementation(() => real() + late);
        plugin.directory.onLookup = async () => {
          late += 3 * 60_000;
        };
        plugin.directory.lookups.length = 0;
        await plugin.run(job);
        expect(plugin.directory.lookups).toHaveLength(1);
      },
    );
  });

  it('asks Google again for an order that replaced the one it had read', async () => {
    const plugin = await start();
    await delayed(plugin, LEAVER);
    await delayed(plugin, 'second.leaver@example.com');
    plugin.directory.gone.add(LEAVER);
    plugin.directory.gone.add('second.leaver@example.com');
    newOrderUsers(['second.leaver@example.com']);
    plugin.directory.onLookup = async email => {
      if (email === 'second.leaver@example.com') await switchOrder(db.knex);
    };
    await plugin.run('buffer-retry');
    expect(
      await db
        .knex('license_assignments')
        .where({ user_email: 'second.leaver@example.com' }),
    ).toMatchObject([{ access_withheld: true, subscription_id: NEW_ORDER }]);
  });

  describe('approvals to resume', () => {
    const approvals = async (n: number) => {
      for (let i = 0; i < n; i++)
        await db.knex('license_requests').insert({
          user_email: `late${i}@example.com`,
          status: 'PENDING_ADMIN',
          duration_code: '1M',
          escalated_at: new Date(),
          decided_at: new Date(),
          ...APPROVED,
        });
    };

    it('are not looked up past the time of the run', async () => {
      const plugin = await start();
      await approvals(3);
      slowLookups(plugin, 3 * 60_000);
      plugin.directory.lookups.length = 0;
      await plugin.run('buffer-retry');
      expect(plugin.directory.lookups).toHaveLength(1);
    });

    it('are left after five in a row without an answer', async () => {
      const plugin = await start();
      await approvals(7);
      plugin.directory.down = true;
      plugin.directory.lookups.length = 0;
      await plugin.run('buffer-retry');
      expect(plugin.directory.lookups).toHaveLength(5);
    });
  });

  it('keeps every notice of a grouped e-mail that could not be sent', async () => {
    const plugin = await start();
    for (let i = 0; i < 10; i++)
      await db.knex('notifications').insert({
        recipient: ADMIN,
        event_type: 'adminRequestHeld',
        subject: 'Request held',
        status: 'SENT',
        created_at: new Date(),
      });
    await waits(plugin, LEAVER);
    await waits(plugin, NEXT, APPROVED, 1);
    plugin.directory.gone.add(LEAVER);
    plugin.directory.gone.add(NEXT);
    await plugin.run('queue');
    const real = Date.now.bind(Date);
    let later = 61 * 60_000;
    jest.spyOn(Date, 'now').mockImplementation(() => real() + later);
    plugin.state.mailDown = true;
    await plugin.run('queue');
    await plugin.settled();
    plugin.state.mailDown = false;
    later += 3 * 60 * 60_000;
    await plugin.run('queue');
    const [mail, ...others] = await told(plugin);
    expect(others).toEqual([]);
    expect(mail.text).toContain(LEAVER);
    expect(mail.text).toContain(NEXT);
  });

  it('frees the seat a held request had reserved', async () => {
    const plugin = await start();
    const { requestId } = await delayed(plugin, LEAVER);
    await db
      .knex('license_requests')
      .where({ id: requestId })
      .update({ reserved_at: new Date() });
    plugin.directory.gone.add(LEAVER);
    await plugin.run('buffer-retry');
    expect((await plugin.request(requestId)).reserved_at).toBeNull();
  });

  it('gives a resumed approval its place from the day it was decided', async () => {
    const plugin = await start();
    const decided = new Date(Date.now() - 48 * HOUR);
    await db.knex('license_requests').insert({
      user_email: LEAVER,
      status: 'PENDING_ADMIN',
      duration_code: '1M',
      escalated_at: decided,
      decided_at: decided,
      ...APPROVED,
    });
    await waits(plugin, NEXT);
    plugin.google.seats = 0;
    plugin.directory.gone.add(LEAVER);
    await plugin.run('buffer-retry');
    expect((await listed(plugin)).map(([email]: string[]) => email)).toEqual([
      LEAVER,
      NEXT,
    ]);
  });

  it('never loses a notice over the hourly limit: one e-mail groups them', async () => {
    const plugin = await start();
    for (let i = 0; i < 10; i++)
      await db.knex('notifications').insert({
        recipient: ADMIN,
        event_type: 'adminRequestHeld',
        subject: 'Request held',
        status: 'SENT',
        created_at: new Date(),
      });
    await waits(plugin, LEAVER);
    await waits(plugin, 'second.leaver@example.com', APPROVED, 1);
    plugin.directory.gone.add(LEAVER);
    plugin.directory.gone.add('second.leaver@example.com');
    await plugin.run('queue');
    expect(await told(plugin)).toEqual([]);
    const real = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => real() + 61 * 60_000);
    await plugin.run('queue');
    const mails = await told(plugin);
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain(LEAVER);
    expect(mails[0].text).toContain('second.leaver@example.com');
    // Both are told: neither is sent again.
    await plugin.settled();
    expect(await db.knex('notification_outbox').whereNull('done_at')).toEqual(
      [],
    );
  });

  it('says on My license that the request needs an administrator, without why', async () => {
    const plugin = await start();
    await plugin.queue();
    const status = async () =>
      (await plugin.get('/me/status', OTHER)).body.held;
    expect(await status()).toBeUndefined();
    plugin.google.seats = 5;
    plugin.directory.gone.add(OTHER);
    await plugin.run('queue');
    expect(await status()).toBe(true);
  });

  // Review of #168, round 2: the one table of the playbook. `served`, `held`, or `kept` (asked again next run).
  describe('accepted automatically or approved by an administrator', () => {
    const DIRECTORY = {
      eligible: () => {},
      'refused by a rule': (p: Plugin) => p.directory.noCode.add(LEAVER),
      inactive: (p: Plugin) => p.directory.inactive.add(LEAVER),
      'not found': (p: Plugin) => p.directory.gone.add(LEAVER),
      'no status': (p: Plugin) => p.directory.noStatus.add(LEAVER),
      'no answer': (p: Plugin) => {
        p.directory.down = true;
      },
    };
    type State = keyof typeof DIRECTORY;
    /** The columns: real directory (HTTP API, LDAP, Workspace) then gcp-core's catalog. */
    const TABLE: Array<[State, string[], string[]]> = [
      ['eligible', ['served', 'served'], ['served', 'served']],
      ['refused by a rule', ['served', 'served'], ['served', 'served']],
      ['inactive', ['held', 'served'], ['held', 'served']],
      ['not found', ['held', 'served'], ['held', 'served']],
      ['no status', ['kept', 'kept'], ['served', 'served']],
      ['no answer', ['kept', 'kept'], ['kept', 'kept']],
    ];
    const CELLS = TABLE.flatMap(([state, automatic, approved]) =>
      (['real', 'catalog'] as const).flatMap((source, i) => [
        ['automatic', state, source, automatic[i]] as const,
        ['approved', state, source, approved[i]] as const,
      ]),
    );

    it.each(CELLS)('%s, %s (%s): %s', async (how, state, source, outcome) => {
      const plugin = await start(
        source === 'catalog' ? { directoryId: 'catalog' } : {},
      );
      const { requestId } = await waits(
        plugin,
        LEAVER,
        how === 'approved' ? APPROVED : {},
      );
      DIRECTORY[state](plugin);
      await plugin.run('queue');
      expect({
        served: await served(LEAVER),
        held: (await plugin.request(requestId)).held_at !== null,
      }).toEqual({ served: outcome === 'served', held: outcome === 'held' });
    });
  });

  /** A clock the test moves: every look-up then takes `ms`. */
  function slowLookups(plugin: Plugin, ms: number) {
    const real = Date.now.bind(Date);
    let spent = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => real() + spent);
    plugin.directory.onLookup = async () => {
      spent += ms;
    };
  }

  describe('the time of a run', () => {
    it.each([700, 5000])(
      'leaves serving its part behind 200 held requests, at %i ms a look-up',
      async ms => {
        const plugin = await start();
        for (let i = 0; i < 200; i++) {
          const email = `gone${i}@example.com`;
          await waits(
            plugin,
            email,
            { ...APPROVED, held_at: new Date() },
            i / 100,
          );
          plugin.directory.gone.add(email);
        }
        await db.knex('queue_entries').update({ check_failed_at: new Date() });
        await waits(plugin, NEXT, APPROVED, 3);
        await waits(plugin, LEAVER, APPROVED, 4);
        slowLookups(plugin, ms);
        plugin.google.seats = 1;
        await plugin.run('queue');
        expect(await served(NEXT)).toBe(true);
        plugin.google.seats = 2;
        await plugin.run('queue');
        expect(await served(LEAVER)).toBe(true);
      },
      300_000,
    );

    it.each([700, 5000])(
      'does the same for the delayed requests, at %i ms a look-up',
      async ms => {
        const plugin = await start();
        for (let i = 0; i < 200; i++) {
          const email = `gone${i}@example.com`;
          await plugin.stored(email, 'BUFFERED', {
            ...APPROVED,
            held_at: new Date(),
          });
          plugin.directory.gone.add(email);
        }
        await db.knex('buffer_entries').update({ check_tried_at: new Date() });
        await delayed(plugin, NEXT);
        slowLookups(plugin, ms);
        await plugin.run('buffer-retry');
        expect(await served(NEXT)).toBe(true);
      },
      300_000,
    );
  });

  // First in, first out among those that can be served, whatever was tried before.
  describe('the order', () => {
    /** A seeded generator, so that a failing case can be run again. */
    const random = (seed: number) => () => {
      // eslint-disable-next-line no-param-reassign
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    const names = Array.from({ length: 8 }, (_, i) => `p${i}@example.com`);
    const holders = async () =>
      (
        await db.knex('license_assignments').orderBy('id').select('user_email')
      ).map(a => a.user_email as string);

    it.each([1, 2, 3, 4, 5])(
      'of the waiting list, one seat a run (seed %i)',
      async seed => {
        const plugin = await start();
        const next = random(seed * 7919);
        const good: string[] = [];
        for (const [i, email] of names.entries()) {
          const roll = next();
          const { requestId } = await waits(plugin, email, APPROVED, i);
          if (roll < 0.3) plugin.directory.gone.add(email);
          else good.push(email);
          // Tried before without an answer: it waits among those asked again.
          if (next() < 0.4)
            await db
              .knex('queue_entries')
              .where({ request_id: requestId })
              .update({
                check_failed_at: new Date(),
                check_tried_at: new Date(Date.now() - next() * HOUR),
              });
        }
        for (let seats = 1; seats <= good.length; seats++) {
          plugin.google.seats = seats;
          await plugin.run('queue');
        }
        expect(await holders()).toEqual(good);
      },
      60_000,
    );

    it.each([1, 2, 3, 4, 5])(
      'of the delayed requests, after an attempt that failed (seed %i)',
      async seed => {
        const plugin = await start();
        const next = random(seed * 104729);
        const good: string[] = [];
        const add = async (email: string, i: number) => {
          const { entryId } = await plugin.stored(email, 'BUFFERED', APPROVED, {
            at: new Date(Date.now() - HOUR + i * 60_000),
          });
          if (next() < 0.25) plugin.directory.gone.add(email);
          else good.push(email);
          return entryId;
        };
        const older: number[] = [];
        for (let i = 0; i < 4; i++) older.push(await add(names[i], i));
        plugin.google.assignStatus = 503;
        await plugin.run('buffer-retry');
        plugin.google.assignStatus = 0;
        // Their reservations are over: the seats are to be taken again, in order.
        await db.knex('license_requests').update({ reserved_at: null });
        for (let i = 4; i < 8; i++) await add(names[i], i);
        // Some got no answer last time.
        for (const id of older)
          if (next() < 0.5)
            await db
              .knex('buffer_entries')
              .where({ id })
              .update({ check_tried_at: new Date(Date.now() - next() * HOUR) });
        const seats = 1 + Math.floor(next() * good.length);
        plugin.google.seats = seats;
        await plugin.run('buffer-retry');
        expect((await holders()).sort()).toEqual(good.slice(0, seats).sort());
      },
      60_000,
    );
  });

  describe('gone, and Google had given the license already', () => {
    const members = async (plugin: Plugin) =>
      (await plugin.groups.listMembers(GROUP)).map(m => m.email);

    it('is recorded without the access, the added one taken back, the administrators told, not the person', async () => {
      const plugin = await start();
      const { requestId } = await plugin.buffer();
      expect(await members(plugin)).toContain(OTHER);
      await plugin.settled();
      plugin.state.sent.length = 0;
      plugin.google.licensed.add(OTHER);
      plugin.directory.inactive.add(OTHER);
      await plugin.run('buffer-retry');
      await plugin.run('buffer-retry');
      await plugin.settled();
      expect(
        await db.knex('license_assignments').where({ user_email: OTHER }),
      ).toMatchObject([{ access_withheld: true }]);
      expect(await members(plugin)).not.toContain(OTHER);
      expect(plugin.state.sent.filter(m => m.to === OTHER)).toEqual([]);
      expect(await told(plugin)).toHaveLength(1);
      expect((await told(plugin))[0].text).toContain(
        'without the group access',
      );
      expect((await plugin.request(requestId)).held_at).not.toBeNull();
    });

    /** The one e-mail about OTHER, delayed after the group step, then gone and licensed at Google. */
    async function mailOf(plugin: Plugin, before: () => void = () => {}) {
      await plugin.buffer();
      plugin.google.licensed.add(OTHER);
      plugin.directory.inactive.add(OTHER);
      before();
      await plugin.run('buffer-retry');
      const [mail] = await told(plugin);
      return mail.text;
    }

    it('says in the e-mail that the access was taken back', async () => {
      const plugin = await start();
      expect(await mailOf(plugin)).toContain(
        'the access added for this request is taken back',
      );
    });

    it('says in the e-mail that the removal is tried again', async () => {
      const plugin = await start();
      const text = await mailOf(plugin, () => {
        const state: Set<string> = (plugin.groups as any).state.get(GROUP);
        jest.spyOn(state, 'delete').mockImplementation(() => {
          throw new Error('groups HTTP 503');
        });
      });
      expect(text).toContain('could not be taken back yet');
      expect(text).not.toContain('is taken back');
    });

    it('asks for a removal by hand when the look-up could not say', async () => {
      const plugin = await start();
      (plugin.groups as any).denied.add(GROUP);
      const text = await mailOf(plugin);
      expect(text).toContain('remove it by hand in the access groups');
      expect(text).not.toContain('is taken back');
      expect(await members(plugin)).toContain(OTHER);
    });

    it('says in one e-mail for several what became of each access', async () => {
      const plugin = await start();
      for (let i = 0; i < 10; i++)
        await db.knex('notifications').insert({
          recipient: ADMIN,
          event_type: 'adminRequestHeld',
          subject: 'Request held',
          status: 'SENT',
          created_at: new Date(),
        });
      const noted = {
        taken: [GROUP],
        pending: [GROUP],
        manual: ['?'],
      };
      for (const [name, access_added] of Object.entries(noted)) {
        const email = `${name}@example.com`;
        await plugin.stored(email, 'BUFFERED', {
          ...APPROVED,
          credentials_at: new Date(),
          access_added,
        });
        await plugin.groups.addMember(GROUP, email);
        plugin.google.licensed.add(email);
        plugin.directory.gone.add(email);
      }
      const state: Set<string> = (plugin.groups as any).state.get(GROUP);
      const remove = state.delete.bind(state);
      jest.spyOn(state, 'delete').mockImplementation(member => {
        if (member === 'pending@example.com') throw new Error('groups 503');
        return remove(member);
      });
      await plugin.run('buffer-retry');
      const real = Date.now.bind(Date);
      jest.spyOn(Date, 'now').mockImplementation(() => real() + 61 * 60_000);
      await plugin.run('queue');
      const mails = await told(plugin);
      expect(mails).toHaveLength(1);
      const line = (name: string) =>
        mails[0].text.split('\n').find(l => l.includes(`${name}@example.com`))!;
      expect(line('taken')).toContain('the access added is taken back');
      expect(line('pending')).toContain('could not be taken back yet');
      expect(line('manual')).toContain('remove it by hand');
    });

    it('takes the access back at a later run when the groups could not be reached', async () => {
      const plugin = await start();
      await plugin.buffer();
      plugin.google.licensed.add(OTHER);
      plugin.directory.inactive.add(OTHER);
      const state: Set<string> = (plugin.groups as any).state.get(GROUP);
      const broken = jest.spyOn(state, 'delete').mockImplementation(() => {
        throw new Error('groups HTTP 503');
      });
      await plugin.run('buffer-retry');
      expect(await members(plugin)).toContain(OTHER);
      broken.mockRestore();
      await plugin.run('buffer-retry');
      expect(await members(plugin)).not.toContain(OTHER);
    });
  });

  describe('what is noted before a grant', () => {
    const noted = async (requestId: number) =>
      (await db.knex('license_requests').where({ id: requestId }).first())
        .access_added;

    it('asks about the one person, not the whole group', async () => {
      const plugin = await start();
      const lookup = jest.spyOn(plugin.groups as any, 'lookupMember');
      const list = jest.spyOn(plugin.groups, 'listMembers');
      const { requestId } = await plugin.buffer();
      expect(await noted(requestId)).toEqual([GROUP]);
      expect(lookup).toHaveBeenCalledWith(GROUP, OTHER);
      expect(list).not.toHaveBeenCalledWith(GROUP);
    });

    it('notes nothing when the look-up cannot say', async () => {
      const plugin = await start();
      (plugin.groups as any).denied.add(GROUP);
      const { requestId } = await plugin.buffer();
      // That it could not be told is kept, so that nobody is told it was taken back.
      expect(await noted(requestId)).toEqual(['?']);
    });

    it('lists the members with a client that has no look-up', async () => {
      const plugin = await start();
      (plugin.groups as any).lookupMember = undefined;
      const { requestId } = await plugin.buffer();
      expect(await noted(requestId)).toEqual([GROUP]);
    });

    it('keeps what was noted when the grant is made again', async () => {
      const plugin = await start();
      const { requestId } = await plugin.buffer();
      plugin.google.assignStatus = 503;
      await plugin.run('buffer-retry');
      plugin.google.assignStatus = 0;
      expect(await noted(requestId)).toEqual([GROUP]);
    });
  });
});
