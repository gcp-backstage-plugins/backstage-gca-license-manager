// What the administrators are told (issue #94), through the started plugin, live, with fakes at the Google,
// directory, groups and mail boundaries only.
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { GcaNotification } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import {
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ME,
  OTHER,
  StartOptions,
  startPlugin,
} from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const ADMINS = 'gca-admins@example.com';
const SUPERS = 'gca-supers@example.com';
const NESTED = 'gca-admins-nested@example.com';
const ALICE = 'alice.admin@example.com';
const BOB = 'bob.admin@example.com';
const CAROL = 'carol.admin@example.com';
const ROOT = 'root.super@example.com';
const ROLES = { roles: { adminGroups: [ADMINS], superAdminGroups: [SUPERS] } };
const ESCALATION = {
  orgUnit: 'Unit A',
  project: 'Project B',
  reason: 'I need it\nfor a <b>migration</b> project',
  comment: 'Before March',
};

function fakeMail() {
  const state = {
    sent: [] as GcaNotification[],
    down: false,
    /** Addresses whose delivery always fails. */
    refused: new Set<string>(),
  };
  return {
    state,
    provider: {
      id: 'test-mail',
      async send(m: GcaNotification) {
        if (state.down || m.to.some(a => state.refused.has(a)))
          throw new Error('mail server down');
        state.sent.push(m);
      },
    },
  };
}

describeWithDatabase('administrator notifications (PostgreSQL 16)', () => {
  let db: TestDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.drop();
  });

  async function start(opts: Partial<StartOptions> = {}) {
    const google = fakeGoogle();
    const groups = createSimulatedCloudIdentityGroupsClient({
      [GROUP]: [],
      [ADMINS]: [ALICE, NESTED, ROOT],
      [NESTED]: [BOB],
      [SUPERS]: [ROOT],
    });
    const mail = fakeMail();
    const directory = fakeDirectory();
    const plugin = await startPlugin(
      {
        knex: db.knex,
        notifications: mail.provider,
        config: ROLES,
        ...opts,
      },
      { directory, groups },
    );
    const to = (event: string) =>
      mail.state.sent
        .filter(m => m.event === event)
        .map(m => m.to[0])
        .sort();
    const text = (event: string, email: string) =>
      mail.state.sent.find(m => m.event === event && m.to[0] === email)?.text;
    return { ...plugin, google, groups, mail, directory, to, text };
  }

  const insert = async (table: string, row: Record<string, unknown>) =>
    Number((await db.knex(table).insert(row).returning('id'))[0].id);

  const escalate = async (
    post: Awaited<ReturnType<typeof start>>['post'],
    email = ME,
  ) => {
    const id = await insert('license_requests', {
      user_email: email,
      status: 'DIRECTORY_KO',
      duration_code: '1M',
      dir_reason: 'Your code is not allowed',
    });
    return post(`/me/requests/${id}/escalate`, email).send(ESCALATION);
  };

  const journal = (event: string) =>
    db
      .knex('notifications')
      .where({ event_type: event })
      .orderBy(['recipient', 'id']);

  describe('an escalation (#94)', () => {
    it('is e-mailed to each administrator, nested groups included, super admins excluded', async () => {
      const { post, to, text } = await start({
        config: {
          ...ROLES,
          links: { adminGuide: 'https://docs.portal.test/admin' },
        },
      });
      expect((await escalate(post)).body.outcome).toBe('PENDING_ADMIN');
      expect(to('adminNewEscalation')).toEqual([ALICE, BOB]);
      const body = text('adminNewEscalation', ALICE)!;
      expect(body).toContain(ME);
      expect(body).toContain('Your code is not allowed');
      expect(body).toContain('Unit A');
      expect(body).toContain('Project B');
      expect(body).toContain('Before March');
      // Typed text stays indented under its label: it cannot pose as a line of the message.
      expect(body).toContain('\n    I need it\n    for a <b>migration</b>');
      expect(body).toMatch(
        /Administrator guide: https:\/\/docs\.portal\.test\/admin\s*$/,
      );
      expect(to('requestEscalated')).toEqual([ME]);
    });

    it('reads catalog group references too, nested groups included', async () => {
      const entity = (
        kind: string,
        name: string,
        email: string | undefined,
        relations: Array<[string, string]>,
      ) => ({
        apiVersion: 'backstage.io/v1alpha1',
        kind,
        metadata: { name, namespace: 'default' },
        spec: email ? { profile: { email } } : { type: 'team' },
        relations: relations.map(([type, targetRef]) => ({ type, targetRef })),
      });
      const { post, to } = await start({
        config: {
          roles: {
            adminGroups: ['group:default/gca-admins'],
            superAdminGroups: ['group:default/gca-supers'],
          },
        },
        entities: [
          entity('Group', 'gca-admins-nested', undefined, [
            ['childOf', 'group:default/gca-admins'],
          ]),
          entity('User', 'carol', CAROL, [
            ['memberOf', 'group:default/gca-admins'],
          ]),
          entity('User', 'bob', BOB, [
            ['memberOf', 'group:default/gca-admins-nested'],
          ]),
          entity('User', 'root', ROOT, [
            ['memberOf', 'group:default/gca-admins'],
            ['memberOf', 'group:default/gca-supers'],
          ]),
        ],
      });
      await escalate(post);
      expect(to('adminNewEscalation')).toEqual([BOB, CAROL]);
    });

    it('reads the groups once, not at each escalation', async () => {
      const { post, groups, to } = await start();
      const read = jest.spyOn(groups, 'listMembers');
      await escalate(post);
      await escalate(post, OTHER);
      expect(to('adminNewEscalation')).toHaveLength(4);
      expect(read.mock.calls.map(c => c[0]).sort()).toEqual(
        [ADMINS, NESTED, SUPERS].sort(),
      );
    });

    it('still succeeds, and claims nothing sent, when a group read fails', async () => {
      const { post, groups, to } = await start();
      const read = jest
        .spyOn(groups, 'listMembers')
        .mockRejectedValue(new Error('HTTP 403'));
      expect((await escalate(post)).body.outcome).toBe('PENDING_ADMIN');
      expect(read).toHaveBeenCalled();
      expect(to('adminNewEscalation')).toEqual([]);
      expect(await journal('adminNewEscalation')).toEqual([]);
      expect(to('requestEscalated')).toEqual([ME]);
    });

    it('tells the other administrators when one cannot be reached', async () => {
      const { post, mail, to } = await start();
      mail.state.refused.add(ALICE);
      await escalate(post);
      expect(to('adminNewEscalation')).toEqual([BOB]);
      expect(await journal('adminNewEscalation')).toMatchObject([
        { recipient: ALICE, status: 'FAILED' },
        { recipient: BOB, status: 'SENT' },
      ]);
    });

    it('is journalled and not sent in shadow mode', async () => {
      const { post, mail } = await start({ shadow: true });
      await escalate(post);
      expect(mail.state.sent).toEqual([]);
      expect(await journal('adminNewEscalation')).toMatchObject([
        { recipient: ALICE, status: 'SHADOW_SKIPPED' },
        { recipient: BOB, status: 'SHADOW_SKIPPED' },
      ]);
    });

    it('reads no group when the event is switched off', async () => {
      const { post, groups, to } = await start({
        config: {
          ...ROLES,
          notifications: { events: { adminNewEscalation: false } },
        },
      });
      const read = jest.spyOn(groups, 'listMembers');
      await escalate(post);
      expect(to('adminNewEscalation')).toEqual([]);
      expect(read).not.toHaveBeenCalled();
    });

    it('sends each administrator at most 10 alerts an hour, the last one saying so', async () => {
      const { post, mail } = await start();
      for (let i = 0; i < 12; i++) {
        expect((await escalate(post)).body.outcome).toBe('PENDING_ADMIN');
        // Decided meanwhile: the same person can ask again.
        await db.knex('license_requests').update({ status: 'ABANDONED' });
      }
      const mine = mail.state.sent.filter(m => m.to[0] === ALICE);
      expect(mine).toHaveLength(10);
      expect(mine[9].text).toContain('further ones are not e-mailed');
      expect(mine[8].text).not.toContain('further ones are not e-mailed');
      expect(
        (await journal('adminNewEscalation')).filter(
          r => r.recipient === ALICE,
        ),
      ).toHaveLength(12);
    });
  });
});
