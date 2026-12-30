// Expiry of waiting escalations through the started plugin (issue #41): the `buffer-retry` job.
import { startWithEscalations } from './__testUtils__/escalations';
import { failAuditOf } from './__testUtils__/auditFailure';
import { ME, OTHER, StartOptions } from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

describeWithDatabase('expiry of escalations (PostgreSQL 16)', () => {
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
    const plugin = await startWithEscalations(db.knex, options);
    started.push(plugin);
    return plugin;
  }
  type Plugin = Awaited<ReturnType<typeof start>>;

  const row = (id: number) => db.knex('license_requests').where({ id }).first();
  const audits = () =>
    db.knex('gca_audit_log').where({ action: 'request.expire' });
  const escalatedAt = (id: number, at: Date) =>
    db.knex('license_requests').where({ id }).update({ escalated_at: at });
  /** The expiry has been running since then. */
  const activeSince = (at: Date, days = 15) =>
    db
      .knex('escalation_expiry')
      .insert({ id: 1, active_since: at, timeout_days: days })
      .onConflict('id')
      .merge();
  const run = async (plugin: Plugin) => {
    const res = await plugin.run('buffer-retry');
    expect(res.status).toBe('OK');
    await plugin.settled();
    return res.summary;
  };

  it('expires an undecided request past its delay, tells its user once, and leaves the others', async () => {
    const plugin = await start();
    const due = await plugin.escalate(OTHER);
    const recent = await plugin.escalate(ME);
    await escalatedAt(due, ago(16));
    await escalatedAt(recent, ago(14));
    await activeSince(ago(100));

    expect(await run(plugin)).toMatchObject({ expired: 1 });
    expect(await run(plugin)).toMatchObject({ expired: 0 });

    expect(await row(due)).toMatchObject({
      status: 'EXPIRED',
      decision: null,
      completed_at: expect.any(Date),
    });
    expect(await row(recent)).toMatchObject({ status: 'PENDING_ADMIN' });
    expect(await audits()).toMatchObject([
      {
        actor: 'system:buffer-retry',
        target: OTHER,
        details_json: { requestId: due },
      },
    ]);
    expect(plugin.mails('requestExpired')).toMatchObject([{ to: OTHER }]);

    const me = (await plugin.get('/me/status', OTHER)).body;
    expect(me).toMatchObject({ state: 'NEW_REQUEST' });
    expect(me.lastFailure).toMatch(/expired/);
    // They may ask again, and the administrators are told of the new one.
    const again = await plugin.escalate(OTHER);
    expect(again).not.toBe(due);

    for (const act of [plugin.reject(due), plugin.reject(due, OTHER)]) {
      const res = await act;
      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe(
        'this request expired without a decision',
      );
    }
  });

  it('counts the delay from the first live run: nothing overdue expires on going live', async () => {
    const shadow = await start({ shadow: true });
    const id = await shadow.escalate(OTHER);
    await escalatedAt(id, ago(60));
    await activeSince(ago(90));
    expect(await run(shadow)).toMatchObject({ expired: 0 });
    await shadow.stop();
    started.pop();

    const live = await start();
    expect(await run(live)).toMatchObject({ expired: 0 });
    expect(await row(id)).toMatchObject({ status: 'PENDING_ADMIN' });
    const [state] = await db.knex('escalation_expiry');
    expect(Date.now() - state.active_since.getTime()).toBeLessThan(60_000);

    // Made in shadow mode, so it also counts from when an administrator was told, at the first live run
    // (leavingShadow.test.ts): as told long ago.
    await db
      .knex('license_requests')
      .where({ id })
      .update({ admins_told_at: ago(60) });
    await activeSince(ago(14));
    expect(await run(live)).toMatchObject({ expired: 0 });
    await activeSince(ago(16));
    expect(await run(live)).toMatchObject({ expired: 1 });
  });

  it('never expires with a delay of 0, and counts again from when it is set back', async () => {
    const plugin = await start({ policy: { escalationTimeoutDays: 0 } });
    const id = await plugin.escalate(OTHER);
    await escalatedAt(id, ago(400));
    await activeSince(ago(400));
    expect(await run(plugin)).toMatchObject({ expired: 0 });
    expect(await db.knex('escalation_expiry')).toEqual([]);
    expect(await row(id)).toMatchObject({ status: 'PENDING_ADMIN' });
  });

  it('never touches a decided request', async () => {
    const plugin = await start();
    const id = await plugin.escalate(OTHER);
    await plugin.reject(id);
    await escalatedAt(id, ago(100));
    await activeSince(ago(100));
    expect(await run(plugin)).toMatchObject({ expired: 0 });
    expect(await row(id)).toMatchObject({ status: 'REJECTED' });
  });

  it('takes one decision when a rejection and the job meet', async () => {
    const plugin = await start();
    await activeSince(ago(100));
    for (let i = 0; i < 4; i++) {
      const id = await plugin.escalate(OTHER);
      await escalatedAt(id, ago(20));
      const [res] = await Promise.all([plugin.reject(id), run(plugin)]);
      const r = await row(id);
      expect([200, 409]).toContain(res.status);
      expect(r.status).toBe(res.status === 200 ? 'REJECTED' : 'EXPIRED');
      const decided = await db
        .knex('gca_audit_log')
        .whereIn('action', ['request.expire', 'request.reject'])
        .whereRaw("details_json->>'requestId' = ?", [String(id)]);
      expect(decided).toHaveLength(1);
      await plugin.settled();
      expect(
        await db
          .knex('notifications')
          .where({ request_id: id })
          .whereIn('event_type', ['requestExpired', 'requestRejected']),
      ).toHaveLength(1);
    }
  });

  it('keeps an expiry when the e-mail fails, and sends it at a later pass', async () => {
    const plugin = await start();
    const id = await plugin.escalate(OTHER);
    await escalatedAt(id, ago(16));
    await activeSince(ago(100));
    plugin.state.mailDown = true;
    await run(plugin);
    expect(await row(id)).toMatchObject({ status: 'EXPIRED' });
    expect(plugin.mails('requestExpired')).toEqual([]);

    plugin.state.mailDown = false;
    await db
      .knex('notification_outbox')
      .update({ next_attempt_at: new Date() });
    await run(plugin);
    expect(plugin.mails('requestExpired')).toHaveLength(1);
  });

  it('expires nothing without its audit entry', async () => {
    const plugin = await start();
    const id = await plugin.escalate(OTHER);
    await escalatedAt(id, ago(16));
    await activeSince(ago(100));
    await failAuditOf(db.knex, 'request.expire');
    await plugin.run('buffer-retry');
    await plugin.settled();
    expect(await row(id)).toMatchObject({ status: 'PENDING_ADMIN' });
    expect(plugin.mails('requestExpired')).toEqual([]);
  });

  const delay = (days: number) =>
    start({ policy: { escalationTimeoutDays: days } });
  const marker = async () => (await db.knex('escalation_expiry'))[0];

  it('gives a shortened delay in full from the change', async () => {
    const plugin = await delay(5);
    const id = await plugin.escalate(OTHER);
    await escalatedAt(id, ago(10));
    await activeSince(ago(100), 30);
    expect(await run(plugin)).toMatchObject({ expired: 0 });
    expect(await run(plugin)).toMatchObject({ expired: 0 });
    const state = await marker();
    expect(state.timeout_days).toBe(5);
    expect(Date.now() - state.active_since.getTime()).toBeLessThan(60_000);

    await activeSince(ago(4), 5);
    expect(await run(plugin)).toMatchObject({ expired: 0 });
    await activeSince(ago(6), 5);
    expect(await run(plugin)).toMatchObject({ expired: 1 });
  });

  it('keeps counting when the delay is lengthened', async () => {
    const plugin = await delay(30);
    const id = await plugin.escalate(OTHER);
    await escalatedAt(id, ago(20));
    const since = ago(100);
    await activeSince(since, 5);
    expect(await run(plugin)).toMatchObject({ expired: 0 });
    expect(await marker()).toMatchObject({
      active_since: since,
      timeout_days: 30,
    });
    await escalatedAt(id, ago(31));
    expect(await run(plugin)).toMatchObject({ expired: 1 });
  });

  it('expires nothing early while replicas hold both delays', async () => {
    const before = await delay(30);
    const after = await delay(5);
    const id = await before.escalate(OTHER);
    await escalatedAt(id, ago(10));
    await activeSince(ago(100), 30);
    for (const replica of [after, before, after, before, after])
      expect(await run(replica)).toMatchObject({ expired: 0 });
    expect(await row(id)).toMatchObject({ status: 'PENDING_ADMIN' });
    expect(await marker()).toMatchObject({ timeout_days: 5 });
  });
});
