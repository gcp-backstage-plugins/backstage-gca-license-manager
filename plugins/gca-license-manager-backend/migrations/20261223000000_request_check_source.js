// @ts-check
/*
 * Additive change (issue #85):
 * - license_requests.dir_provider records which directory answered the eligibility check of a request, and
 *   dir_provider_at the time of that check: a check written without them is not attributed to an earlier directory.
 *   NULL on the rows written before: "unrecorded".
 * - queue_entries.check_failed_at: the last time a waiting request could not be checked while the directory answered.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
ALTER TABLE license_requests ADD COLUMN dir_provider TEXT, ADD COLUMN dir_provider_at TIMESTAMPTZ;
ALTER TABLE queue_entries ADD COLUMN check_failed_at TIMESTAMPTZ;
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw(`
ALTER TABLE queue_entries DROP COLUMN check_failed_at;
ALTER TABLE license_requests DROP COLUMN dir_provider, DROP COLUMN dir_provider_at;
`);
};
