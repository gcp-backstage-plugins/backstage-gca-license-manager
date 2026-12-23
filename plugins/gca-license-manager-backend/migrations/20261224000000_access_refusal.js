// @ts-check
/*
 * Additive change (issues #101, #104):
 * - queue_entries.write_refused_at, buffer_entries.write_refused_at: the last time Google refused a write for this
 *   entry in a way that could be about the person or about the plugin.
 * - queue_entries.refusal_proven_at, buffer_entries.refusal_proven_at: the last time such a refusal stood while the
 *   same calls went through for someone else.
 * - license_assignments.check_tried_at: the last time the directory was asked about this holder and did not answer.
 * - access_refusals: the refusals of Google still open, one row per refused call, so that administrators are alerted
 *   once. Emptied by the next license assigned.
 * - request_refusals: the refused calls a request was already reported for.
 * - queue_entries.check_tried_at: the last lookup of this entry that did not get through, so that the runs take turns.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
ALTER TABLE queue_entries ADD COLUMN write_refused_at TIMESTAMPTZ, ADD COLUMN refusal_proven_at TIMESTAMPTZ,
  ADD COLUMN check_tried_at TIMESTAMPTZ;
ALTER TABLE buffer_entries ADD COLUMN write_refused_at TIMESTAMPTZ, ADD COLUMN refusal_proven_at TIMESTAMPTZ;
ALTER TABLE license_assignments ADD COLUMN check_tried_at TIMESTAMPTZ;
CREATE TABLE access_refusals (cause TEXT PRIMARY KEY, since TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE request_refusals (
  request_id BIGINT NOT NULL REFERENCES license_requests (id) ON DELETE CASCADE,
  cause      TEXT NOT NULL,
  PRIMARY KEY (request_id, cause)
);
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw(`
DROP TABLE request_refusals;
DROP TABLE access_refusals;
ALTER TABLE queue_entries DROP COLUMN write_refused_at, DROP COLUMN refusal_proven_at,
  DROP COLUMN check_tried_at;
ALTER TABLE buffer_entries DROP COLUMN write_refused_at, DROP COLUMN refusal_proven_at;
ALTER TABLE license_assignments DROP COLUMN check_tried_at;
`);
};
