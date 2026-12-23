// @ts-check
/*
 * Additive change (issue #85): license_requests.dir_provider records which directory answered the eligibility check of
 * a request. NULL on the rows written before: "unrecorded".
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE license_requests ADD COLUMN dir_provider TEXT');
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE license_requests DROP COLUMN dir_provider');
};
