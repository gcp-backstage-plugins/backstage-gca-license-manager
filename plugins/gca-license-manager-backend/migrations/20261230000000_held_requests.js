// @ts-check
/*
 * Additive change. `license_requests.held_at`: since when an approved request is held because the directory, asked
 * before serving it, no longer confirms the account. `buffer_entries.check_tried_at`: when the check of a delayed
 * request last got no answer, so that the others are asked first. An older version ignores both columns, and serves a
 * held request.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  ADD COLUMN held_at TIMESTAMPTZ;
ALTER TABLE buffer_entries
  ADD COLUMN check_tried_at TIMESTAMPTZ;
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  DROP COLUMN held_at;
ALTER TABLE buffer_entries
  DROP COLUMN check_tried_at;
`);
};
