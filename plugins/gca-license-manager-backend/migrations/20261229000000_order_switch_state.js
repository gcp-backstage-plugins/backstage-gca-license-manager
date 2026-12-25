// @ts-check
/*
 * Additive change: a request made from a license record by an order switch keeps the record's `access_withheld`. The
 * requests already made that way and still open take it from the record, with the form answers of its request. An
 * older version ignores the column.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  ADD COLUMN access_withheld BOOLEAN NOT NULL DEFAULT FALSE;
`);
  // The switch ended the record and made the request at the same instant.
  await knex.raw(`
UPDATE license_requests r
SET access_withheld = TRUE,
    form_answers_json = COALESCE(
      (SELECT o.form_answers_json FROM license_requests o WHERE o.id = a.request_id), r.form_answers_json)
FROM license_assignments a
WHERE r.origin = 'MIGRATION' AND r.status IN ('QUEUED', 'BUFFERED')
  AND a.user_email = r.user_email AND a.access_withheld AND a.end_reason = 'SUBSCRIPTION_ENDED'
  AND a.ended_at = r.created_at;
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  DROP COLUMN access_withheld;
`);
};
