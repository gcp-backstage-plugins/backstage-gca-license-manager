/** A live plugin whose people wait: in the list for a seat, or delayed because Google did not answer. */
import { Knex } from 'knex';
import { ADMINS, startWithEscalations } from './escalations';
import {
  CHECK,
  CHECKED,
  ME,
  ORDER,
  OTHER,
  StartOptions,
} from './startedPlugin';

export async function startWithWaiting(
  knex: Knex,
  options: Partial<StartOptions> & { directoryId?: string } = {},
) {
  const plugin = await startWithEscalations(knex, {
    config: { roles: { adminGroups: [ADMINS] } },
    ...options,
  });

  // The first `subscription-refresh` starts a `queue` run in the background: it is let end, so that it claims and
  // checks nothing a test stores next.
  await plugin.settled();

  await knex('allowed_eligibility_codes')
    .insert({ code: 'eng1', added_by: 'system:test' })
    .onConflict('code')
    .ignore();

  /** A request stored directly, with its entry: for someone the test never signs in as. */
  async function stored(
    email: string,
    status: 'QUEUED' | 'BUFFERED',
    request: Record<string, unknown> = {},
    entry: Record<string, unknown> = {},
  ) {
    const at = (entry.at as Date | undefined) ?? new Date();
    const { at: _, ...columns } = entry;
    const [{ id }] = await knex('license_requests')
      .insert({
        user_email: email,
        status,
        duration_code: '1M',
        dir_outcome: 'OK',
        ...CHECKED,
        ...(status === 'QUEUED' ? { queued_at: at } : { buffered_at: at }),
        ...request,
      })
      .returning('id');
    const [row] = await knex(
      status === 'QUEUED' ? 'queue_entries' : 'buffer_entries',
    )
      .insert({
        request_id: id,
        user_email: email,
        ...(status === 'QUEUED'
          ? { enqueued_at: at }
          : { stage: 'LICENSE', created_at: at, last_error: 'timed out' }),
        ...columns,
      })
      .returning('id');
    return { requestId: Number(id), entryId: Number(row.id) };
  }

  /** OTHER asks while no seat is free: they wait in the list, as through the pages. */
  async function queue() {
    plugin.google.seats = 0;
    const check = await plugin.post('/me/requests', OTHER).send(CHECK);
    const requestId: number = check.body.requestId;
    const res = await plugin.post(`/me/requests/${requestId}/submit`, OTHER);
    if (res.body.outcome !== 'QUEUED')
      throw new Error(`not queued: ${JSON.stringify(res.body)}`);
    await plugin.settled();
    const entry = await knex('queue_entries')
      .where({ request_id: requestId })
      .first();
    return { requestId, entryId: Number(entry.id) };
  }

  /** OTHER asks while Google does not answer the assignment: the request is delayed. */
  async function buffer() {
    plugin.google.assignStatus = 503;
    const check = await plugin.post('/me/requests', OTHER).send(CHECK);
    const requestId: number = check.body.requestId;
    const res = await plugin.post(`/me/requests/${requestId}/submit`, OTHER);
    if (res.body.outcome !== 'BUFFERED')
      throw new Error(`not delayed: ${JSON.stringify(res.body)}`);
    plugin.google.assignStatus = 0;
    await plugin.settled();
    const entry = await knex('buffer_entries')
      .where({ request_id: requestId })
      .first();
    return { requestId, entryId: Number(entry.id) };
  }

  const request = (id: number) =>
    knex('license_requests').where({ id }).first();
  const audits = (action: string) =>
    knex('gca_audit_log').where({ action }).orderBy('id');
  const mails = async (event: string) => {
    await plugin.settled();
    return plugin.state.sent.filter(m => m.event === event);
  };
  const order = () => ORDER;
  return { ...plugin, stored, queue, buffer, request, audits, mails, order, ME };
}
