// @ts-check
/*
 * Additive change (issues #98 and #143): a license recorded from Google for a person the directory did not confirm
 * (`access_withheld`). Its holder is not given the access groups. An older version ignores the column and, as it did
 * before, gives them.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
ALTER TABLE license_assignments
  ADD COLUMN access_withheld BOOLEAN NOT NULL DEFAULT FALSE;
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw(`
ALTER TABLE license_assignments
  DROP COLUMN access_withheld;
`);
};
