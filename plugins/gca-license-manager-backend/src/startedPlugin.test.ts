// The HTTP routes of the started plugin, live, with fakes at the Google and directory boundaries only: no test adds
// anything in front of the router that production does not have (issue #84).
import { mockCredentials } from '@backstage/backend-test-utils';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  BASE,
  CHECK,
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ME,
  ORDER,
  startPlugin,
  CHECKED,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

/** A User entity without `spec.profile.email`, as the guest's in a first installation. */
const nameless = {
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'User',
  metadata: { name: 'nameless', namespace: 'default' },
  spec: {},
};

const ESCALATION = {
  orgUnit: 'Unit A',
  project: 'Project B',
  reason: 'I need it for a migration project',
};

describeWithDatabase('started plugin, live (PostgreSQL 16)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.drop();
  });

  async function start() {
    const google = fakeGoogle();
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const plugin = await startPlugin(
      { knex: db.knex },
      { directory: fakeDirectory(), groups },
    );
    return { ...plugin, google, groups };
  }

  const insert = async (table: string, row: Record<string, unknown>) =>
    Number((await db.knex(table).insert(row).returning('id'))[0].id);

  it('POST /v1/me/requests reads its body', async () => {
    const { post } = await start();
    const res = await post('/me/requests').send(CHECK);
    expect(res.body).toMatchObject({ requestId: expect.any(Number) });
    expect(res.status).toBe(200);
  });

  it('POST /v1/me/requests/:id/escalate reads its body', async () => {
    const { post } = await start();
    const id = await insert('license_requests', {
      user_email: ME,
      status: 'DIRECTORY_KO',
      ...CHECKED,
      duration_code: '1M',
    });
    const res = await post(`/me/requests/${id}/escalate`).send(ESCALATION);
    expect(res.body).toMatchObject({ outcome: 'PENDING_ADMIN' });
    expect(
      await db.knex('license_requests').where({ id }).first(),
    ).toMatchObject({ escalation_reason: ESCALATION.reason });
  });

  it('POST /v1/me/renew reads its body', async () => {
    const { post } = await start();
    // A renewal is checked like a request: the code of the directory must be allowed.
    await db.knex('allowed_eligibility_codes').insert({
      code: 'eng1',
      added_by: 'admin@example.com',
    });
    const day = 24 * 60 * 60 * 1000;
    const id = await insert('license_assignments', {
      user_email: ME,
      subscription_id: ORDER,
      source: 'AUTO',
      duration_code: '3M',
      assigned_at: new Date(Date.now() - 80 * day),
      expires_at: new Date(Date.now() + 5 * day),
    });
    const res = await post('/me/renew').send({ duration: '7d' });
    expect(res.body).toMatchObject({ outcome: 'RENEWED' });
    expect(
      await db.knex('license_assignments').where({ id }).first(),
    ).toMatchObject({ duration_code: '7d' });
  });

  describe.each(['/me/requests', '/me/requests/1/escalate', '/me/renew'])(
    'POST /v1%s',
    path => {
      it.each([
        ['a malformed', '{"duration":', 400, 'malformed-body'],
        [
          'a too large',
          JSON.stringify({ duration: 'x'.repeat(70_000) }),
          413,
          'body-too-large',
        ],
      ])(
        'answers %s body with the error envelope',
        async (_name, body, status, reason) => {
          const { post } = await start();
          const res = await post(path)
            .set('content-type', 'application/json')
            .send(body);
          expect(res.status).toBe(status);
          expect(res.body.error).toMatchObject({
            code: 'INVALID_REQUEST',
            details: { reason },
          });
        },
      );
    },
  );

  it.each([
    ['charset', 'application/json; charset=latin9', {}],
    ['encoding', 'application/json', { 'content-encoding': 'compress' }],
  ])('answers an unsupported %s with 415', async (_name, type, headers) => {
    const { post } = await start();
    const res = await post('/me/requests')
      .set({ 'content-type': type, ...headers })
      .send('{}');
    expect(res.status).toBe(415);
    expect(res.body.error).toMatchObject({
      code: 'INVALID_REQUEST',
      message: 'the body charset or encoding is not supported',
      details: { reason: 'unsupported-encoding' },
    });
  });

  it('walks a request from the directory check to the assigned license', async () => {
    const { post, get, google, groups } = await start();
    // No route manages the allow-list yet: the code is stored directly, as an administrator has to today.
    await db
      .knex('allowed_eligibility_codes')
      .insert({ code: 'eng1', added_by: 'system:test' });
    const refresh = await post('/admin/jobs/subscription-refresh/run');
    expect(refresh.body).toMatchObject({ status: 'OK' });

    const before = await get('/me/status');
    expect(before.body).toMatchObject({
      state: 'NEW_REQUEST',
      pool: { total: 5, assigned: 0 },
    });
    const check = await post('/me/requests').send(CHECK);
    expect(check.body).toMatchObject({ outcome: 'DRAFT' });
    const submit = await post(`/me/requests/${check.body.requestId}/submit`);
    expect(submit.body).toMatchObject({ outcome: 'ASSIGNED' });

    expect([...google.licensed]).toEqual([ME]);
    expect(await groups.isMember(GROUP, ME)).toBe(true);
    const after = await get('/me/status');
    expect(after.body).toMatchObject({
      state: 'ACTIVE',
      activeLicense: { credentials: 'OK' },
    });
    const audit = await db
      .knex('gca_audit_log')
      .whereIn('action', ['gca.credentials.grant', 'gca.license.assign']);
    expect(audit).toHaveLength(2);
  });

  it('says why a signed-in person without a catalog e-mail is refused, unlike an expired session', async () => {
    const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
    const { anonymous } = await startPlugin(
      { knex: db.knex, entities: [nameless] },
      { directory: fakeDirectory(), groups },
    );
    const status = () => anonymous().get(`${BASE}/me/status`);
    const res = await status().set(
      'authorization',
      mockCredentials.user.header('user:default/nameless'),
    );
    expect([res.status, res.body.error.code, res.body.error.message]).toEqual([
      401,
      'UNAUTHENTICATED',
      'The signed-in user has no e-mail in the catalog (spec.profile.email)',
    ]);
    const signedOut = await status().set('authorization', 'Bearer expired');
    expect(signedOut.status).toBe(401);
    expect(signedOut.body.error.code).toBeUndefined();
    expect(signedOut.body.error.message).not.toContain('spec.profile.email');
  });
});
