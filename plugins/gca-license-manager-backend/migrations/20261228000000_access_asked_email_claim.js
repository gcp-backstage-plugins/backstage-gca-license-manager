// @ts-check
/*
 * Additive change (issue #147). A license recorded without the group access because the directory did not answer
 * (`access_unanswered`) is asked about again by `subscription-refresh`, the least recently asked first
 * (`access_asked_at`). A confirmation e-mail is sent by one worker at a time (`email_claimed_until`). An older version
 * ignores the three columns.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
ALTER TABLE license_assignments
  ADD COLUMN access_unanswered BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN access_asked_at TIMESTAMPTZ;
ALTER TABLE license_requests
  ADD COLUMN email_claimed_until TIMESTAMPTZ;
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  DROP COLUMN email_claimed_until;
ALTER TABLE license_assignments
  DROP COLUMN access_asked_at,
  DROP COLUMN access_unanswered;
`);
};
