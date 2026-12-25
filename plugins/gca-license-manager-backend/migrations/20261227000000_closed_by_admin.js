// @ts-check
/*
 * Additive change (issues #98 and #99): who closed a waiting or delayed request from the administration
 * (`closed_by`) and the reason its requester reads (`close_reason`). An older version ignores both.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  ADD COLUMN closed_by TEXT,
  ADD COLUMN close_reason TEXT;
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  DROP COLUMN closed_by,
  DROP COLUMN close_reason;
`);
};
