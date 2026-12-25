/** What may happen while the plugin waits for Google: an answer held back, and the order switched meanwhile. */
import { Knex } from 'knex';
import { ORDER } from './startedPlugin';

export const NEW_ORDER = 'billingAccounts/BA/orders/order-2';

/**
 * Holds the answer of the next call to Google whose URL holds `part`, until `release`. The answer is the one Google
 * had when it was asked.
 */
export function holdAnswer(part: string | RegExp) {
  const google = jest.mocked(global.fetch).getMockImplementation()!;
  let release!: () => void;
  let reached!: () => void;
  const held = new Promise<void>(resolve => (release = resolve));
  const arrived = new Promise<void>(resolve => (reached = resolve));
  let once = true;
  jest.mocked(global.fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    const meant = typeof part === 'string' ? url.includes(part) : part.test(url);
    if (!once || !meant) return google(input, init);
    once = false;
    const answer = await google(input, init);
    reached();
    await held;
    return answer;
  });
  return { arrived, release };
}

/** The users Google licenses on the order that replaces the current one. */
export function newOrderUsers(users: string[]) {
  const google = jest.mocked(global.fetch).getMockImplementation()!;
  jest.mocked(global.fetch).mockImplementation(async (input, init) => {
    if (String(input).includes(`${NEW_ORDER}/licensePool:enumerate`))
      return new Response(
        JSON.stringify({
          licensedUsers: users.map(username => ({ username })),
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    return google(input, init);
  });
}

/** What the switch of `subscription-refresh` leaves in the database: the new order is the current one. */
export async function switchOrder(knex: Knex) {
  const old = await knex('subscriptions').where({ id: ORDER }).first();
  await knex('subscriptions')
    .where({ id: ORDER })
    .update({ is_current: false });
  await knex('subscriptions').insert({
    ...old,
    id: NEW_ORDER,
    is_current: true,
  });
}
