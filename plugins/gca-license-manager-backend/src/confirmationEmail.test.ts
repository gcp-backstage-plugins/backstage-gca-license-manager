// The confirmation e-mail of a license is sent by one worker at a time (issue #147). Through the started plugin.
import type { GcaNotificationProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { CHECK, OTHER } from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';
import { startWithWaiting } from './__testUtils__/waiting';

describeWithDatabase('confirmation e-mail (PostgreSQL 16)', () => {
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

  it('is not sent again by buffer-retry while another worker is still sending it', async () => {
    let release = () => {};
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    let sending = () => {};
    const inFlight = new Promise<void>(resolve => {
      sending = resolve;
    });
    const sent: string[] = [];
    const notifications: GcaNotificationProvider = {
      id: 'slow',
      async send(m) {
        if (m.event !== 'licenseAssigned') return;
        sent.push(m.to[0]);
        sending();
        if (sent.length === 1) await blocked;
      },
    };
    const plugin = await startWithWaiting(db.knex, { notifications });
    started.push(plugin);
    const check = await plugin.post('/me/requests', OTHER).send(CHECK);
    const submitted = plugin
      .post(`/me/requests/${check.body.requestId}/submit`, OTHER)
      .then(r => r);
    await inFlight;
    await plugin.run('buffer-retry');
    release();
    expect((await submitted).body.outcome).toBe('ASSIGNED');
    expect(sent).toEqual([OTHER]);
    // Sent: not again later either.
    await plugin.run('buffer-retry');
    expect(sent).toEqual([OTHER]);
  });

  it('is sent again after a delivery that failed', async () => {
    let down = true;
    const sent: string[] = [];
    const notifications: GcaNotificationProvider = {
      id: 'flaky',
      async send(m) {
        if (m.event !== 'licenseAssigned') return;
        if (down) throw new Error('smtp down');
        sent.push(m.to[0]);
      },
    };
    const plugin = await startWithWaiting(db.knex, { notifications });
    started.push(plugin);
    const check = await plugin.post('/me/requests', OTHER).send(CHECK);
    await plugin.post(`/me/requests/${check.body.requestId}/submit`, OTHER);
    down = false;
    await plugin.run('buffer-retry');
    expect(sent).toEqual([OTHER]);
  });
});
