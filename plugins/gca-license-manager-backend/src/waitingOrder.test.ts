// The served order of the waiting list while directory checks fail, through the started plugin (issue #104),
// compared with a reference model: in queue order, everyone the directory answers for, as many as there are seats.
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  CHECK,
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ORDER,
  OTHER,
  startPlugin,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

/** Deterministic generator (mulberry32): a failure names its seed. */
function random(seed: number) {
  let a = seed;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

describeWithDatabase('served order of the waiting list (PostgreSQL 16)', () => {
  let db: TestDatabase;
  let google: ReturnType<typeof fakeGoogle>;
  let directory: ReturnType<typeof fakeDirectory>;
  let plugin: Awaited<ReturnType<typeof startPlugin>>;

  beforeEach(async () => {
    db = await createTestDatabase();
    google = fakeGoogle();
    directory = fakeDirectory();
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    plugin = await startPlugin({ knex: db.knex }, { directory, groups });
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'system:test' });
    await plugin.run('subscription-refresh');
    for (let i = 0; i < 500; i++) {
      const done = await db
        .knex('job_runs')
        .where({ job_name: 'queue' })
        .whereNotNull('finished_at')
        .first('id');
      if (done) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    google.seats = 0;
  });
  afterEach(async () => {
    await plugin.stop();
    jest.restoreAllMocks();
    await db.drop();
  });

  const user = (n: number) => `user${n}@example.com`;
  /** `count` requests checked before the plugin was live: each needs a lookup before it is served. */
  async function waiting(count: number) {
    for (let n = 0; n < count; n++) {
      const at = new Date(Date.UTC(2030, 0, 1, 0, n));
      const [{ id }] = await db
        .knex('license_requests')
        .insert({
          user_email: user(n),
          status: 'QUEUED',
          duration_code: '1M',
          dir_outcome: 'OK',
          training_ack: true,
          queued_at: at,
        })
        .returning('id');
      await db.knex('queue_entries').insert({
        request_id: id,
        user_email: user(n),
        priority: 0,
        enqueued_at: at,
      });
    }
  }
  const holder = () =>
    db.knex('license_assignments').insert({
      user_email: 'holder@example.com',
      subscription_id: ORDER,
      source: 'AUTO',
      duration_code: '1M',
      assigned_at: new Date(),
      expires_at: new Date(Date.now() + 86_400_000),
    });
  /** Runs the queue job `times`, with a bounded number of lookups and no failure. */
  async function runs(times: number) {
    for (let i = 0; i < times; i++) {
      const before = directory.state.lookups.length;
      expect(await plugin.run('queue')).toMatchObject({ status: 'OK' });
      expect(directory.state.lookups.length - before).toBeLessThanOrEqual(260);
    }
  }

  it('serves someone when the one other person asked fails too', async () => {
    google.seats = 3;
    await waiting(8);
    for (const n of [0, 1, 2, 3, 4, 7]) directory.state.broken.add(user(n));
    await runs(8);
    expect(google.assignCalls).toEqual([5, 6].map(user));
  });

  it('after a fault, serves in order, before a newcomer', async () => {
    await holder();
    await waiting(60);
    for (let n = 0; n < 60; n++) directory.state.broken.add(user(n));
    google.seats = 1;
    google.licensed.add('holder@example.com');
    await runs(2);
    expect(google.assignCalls).toEqual([]);

    directory.state.broken.clear();
    google.seats = 21;
    await runs(1);
    const check = await plugin.post('/me/requests', OTHER).send(CHECK);
    const submit = await plugin.post(
      `/me/requests/${check.body.requestId}/submit`,
      OTHER,
    );
    expect(submit.body).toMatchObject({ outcome: 'QUEUED' });
    expect(google.assignCalls).toEqual([...Array(20).keys()].map(user));
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])(
    'matches the reference model (seed %d)',
    async seed => {
      const next = random(seed);
      const count = 8 + next(8);
      const all = [...Array(count).keys()];
      // Accounts that always fail, mostly at the head, and accounts that fail until the fault is over.
      const head = next(8);
      const always = all.filter(n => n < head || next(4) === 0);
      const fault = all.filter(() => next(3) === 0);
      const firstSeats = next(4);
      const laterSeats = firstSeats + 1 + next(count);
      await waiting(count);
      if (next(2) === 0) {
        await holder();
        google.licensed.add('holder@example.com');
      }
      const base = google.licensed.size;

      for (const n of [...always, ...fault])
        directory.state.broken.add(user(n));
      google.seats = base + firstSeats;
      await runs(count + 2);
      const duringFault = all
        .filter(n => !always.includes(n) && !fault.includes(n))
        .slice(0, firstSeats);
      expect(google.assignCalls).toEqual(duringFault.map(user));

      directory.state.broken.clear();
      for (const n of always) directory.state.broken.add(user(n));
      google.seats = base + laterSeats;
      await runs(count + 2);
      const after = all
        .filter(n => !always.includes(n) && !duringFault.includes(n))
        .slice(0, laterSeats - duringFault.length);
      expect(google.assignCalls).toEqual([...duringFault, ...after].map(user));
    },
  );
});
