// @ts-check
/*
 * Additive change (issue #41): since when the expiry of escalations counts, and with which delay, one row at most.
 * A waiting request has its full delay from then, so that none expires before the administrators could decide on it,
 * nor sooner because the delay was shortened.
 * An older version ignores the table.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
CREATE TABLE escalation_expiry (
  id           SMALLINT PRIMARY KEY CHECK (id = 1),
  active_since TIMESTAMPTZ NOT NULL,
  timeout_days INTEGER NOT NULL
);
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw('DROP TABLE escalation_expiry;');
};
