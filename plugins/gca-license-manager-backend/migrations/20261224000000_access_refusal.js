// @ts-check
/*
 * Additive change (issues #101, #104):
 * - queue_entries.write_refused_at, buffer_entries.write_refused_at: the last time Google refused a write for this
 *   entry in a way that could be about the person or about the plugin.
 * - access_refusals: the refusals of Google still open, one row per refused call, so that administrators are alerted
 *   once. Emptied by the next license assigned.
 * - queue_entries.check_tried_at: the last lookup of this entry that did not get through, so that the runs take turns.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
ALTER TABLE queue_entries ADD COLUMN write_refused_at TIMESTAMPTZ, ADD COLUMN check_tried_at TIMESTAMPTZ;
ALTER TABLE buffer_entries ADD COLUMN write_refused_at TIMESTAMPTZ;
CREATE TABLE access_refusals (cause TEXT PRIMARY KEY, since TIMESTAMPTZ NOT NULL DEFAULT now());
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw(`
DROP TABLE access_refusals;
ALTER TABLE queue_entries DROP COLUMN write_refused_at, DROP COLUMN check_tried_at;
ALTER TABLE buffer_entries DROP COLUMN write_refused_at;
`);
};
