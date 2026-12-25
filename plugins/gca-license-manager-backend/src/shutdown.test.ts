// What a stop of the plugin waits for, through the started plugin.
import { holdAnswer } from './__testUtils__/googleRaces';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';
import { startWithWaiting } from './__testUtils__/waiting';

describeWithDatabase('stop of the plugin (PostgreSQL 16)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.drop();
  });

  it('waits for the queue run a freed seat started', async () => {
    const plugin = await startWithWaiting(db.knex);
    const { requestId } = await plugin.queue();
    plugin.google.seats = 5;
    const google = holdAnswer('licensePool:assign');
    // The refresh serves the queue in the background once it is done.
    await plugin.run('subscription-refresh');
    await google.arrived;
    let stopped = false;
    const stopping = plugin.stopNow().then(() => {
      stopped = true;
    });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(stopped).toBe(false);
    google.release();
    await stopping;
    expect((await plugin.request(requestId)).status).toBe('ASSIGNED');
  });
});
