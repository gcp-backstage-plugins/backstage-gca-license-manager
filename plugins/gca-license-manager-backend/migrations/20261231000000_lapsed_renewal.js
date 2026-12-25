// @ts-check
/*
 * Additive change. `license_requests.license_ended_at`: set on the request that takes the place of a renewal whose
 * license ended before an administrator answered; the date of its place in the waiting list. An older version ignores
 * it: the request is then an ordinary one, and gets its place when it is approved.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(
    'ALTER TABLE license_requests ADD COLUMN license_ended_at TIMESTAMPTZ;',
  );
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE license_requests DROP COLUMN license_ended_at;');
};
