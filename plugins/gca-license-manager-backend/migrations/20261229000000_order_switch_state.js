// @ts-check
/*
 * Additive change: a request made from a license record by an order switch keeps the record's `access_withheld`. An
 * older version ignores the column.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  ADD COLUMN access_withheld BOOLEAN NOT NULL DEFAULT FALSE;
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  DROP COLUMN access_withheld;
`);
};
