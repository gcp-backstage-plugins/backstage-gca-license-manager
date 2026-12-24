/** A live plugin with waiting escalations, what reaches its mail provider and its approval hooks. */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type {
  GcaApprovalHook,
  GcaNotificationProvider,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import {
  CHECK,
  fakeDirectory,
  fakeGoogle,
  GROUP,
  ME,
  OTHER,
  startPlugin,
  StartOptions,
} from './startedPlugin';

export const ESCALATION = {
  orgUnit: 'Unit A',
  project: 'Project B',
  reason: 'I need it for a migration project',
};

export const ADMINS = 'gca-admins@example.com';
export const ADMIN = 'alice.admin@example.com';

export function spies() {
  const state = {
    /** Every message handed to the mail provider. */
    sent: [] as Array<{ event: string; to: string; text: string }>,
    mailDown: false,
    hookFails: false,
    /** Runs inside `onApproved`: between the decision and the fulfilment. */
    onApproved: undefined as undefined | (() => Promise<unknown>),
    events: [] as Array<{ name: string; requestId?: number; actor: string }>,
    logged: [] as string[],
  };
  const record = (name: string) => async (e: any) => {
    state.events.push({ name, requestId: e.requestId, actor: e.actor });
    if (state.hookFails) throw new Error(`hook failed for ${e.userEmail}`);
  };
  const hooks: GcaApprovalHook[] = [
    {
      id: 'spy',
      onApproved: async e => {
        await state.onApproved?.();
        await record('approved')(e);
      },
      onRejected: record('rejected'),
      onAssigned: record('assigned'),
    },
  ];
  const notifications: GcaNotificationProvider = {
    id: 'spy',
    async send(m) {
      if (state.mailDown) throw new Error('smtp down');
      state.sent.push({ event: m.event, to: m.to[0], text: m.text });
    },
  };
  const log = (message: string) => void state.logged.push(message);
  const logger: LoggerService = {
    error: log,
    warn: log,
    info: log,
    debug: log,
    child: () => logger,
  };
  const mails = (event: string) => state.sent.filter(m => m.event === event);
  return { state, mails, options: { hooks, notifications, logger } };
}

export async function startWithEscalations(
  knex: Knex,
  options: Partial<StartOptions> & { directoryId?: string } = {},
) {
  const google = fakeGoogle();
  const directory = fakeDirectory(options.directoryId);
  const groups = createSimulatedCloudIdentityGroupsClient({
    [GROUP]: [],
    [ADMINS]: [ADMIN],
  });
  const spy = spies();
  const plugin = await startPlugin(
    {
      knex,
      ...spy.options,
      config: { roles: { adminGroups: [ADMINS] } },
      ...options,
    },
    { directory, groups },
  );
  /** The current order, as `subscription-refresh` records it. */
  if (!(await knex('subscriptions').first()))
    await plugin.run('subscription-refresh');

  /** A request refused for a missing code, then escalated by its user. */
  async function escalate(email = OTHER): Promise<number> {
    directory.state.noCode.add(email);
    const check = await plugin.post('/me/requests', email).send(CHECK);
    const id = check.body.requestId;
    const res = await plugin
      .post(`/me/requests/${id}/escalate`, email)
      .send(ESCALATION);
    if (res.body.outcome !== 'PENDING_ADMIN')
      throw new Error(`not escalated: ${JSON.stringify(res.body)}`);
    await plugin.settled();
    return id;
  }
  const approve = (id: number, body: object = {}, email = ME) =>
    plugin.post(`/admin/approvals/${id}/approve`, email).send(body);
  const reject = (id: number, email = ME) =>
    plugin
      .post(`/admin/approvals/${id}/reject`, email)
      .send({ reason: 'not this year' });
  return {
    ...plugin,
    ...spy,
    google,
    directory: directory.state,
    groups,
    escalate,
    approve,
    reject,
  };
}
