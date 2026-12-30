// @ts-check
/*
 * Additive change on `license_requests`, for an escalation whose delay must wait until an administrator was told:
 * `admins_alert` (`PENDING`: the alert is not sent yet; `SHADOW`: skipped by shadow mode, to send once live;
 * `UNSENT`: nothing is ever sent; NULL: nothing to wait for) and `admins_told_at` (when somebody was told). An older
 * version ignores both. The escalations waiting today whose alert shadow mode skipped are marked `SHADOW`.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  ADD COLUMN admins_alert TEXT CHECK (admins_alert IN ('PENDING', 'SHADOW', 'UNSENT')),
  ADD COLUMN admins_told_at TIMESTAMPTZ;
UPDATE license_requests r SET admins_alert = 'SHADOW'
  WHERE r.status = 'PENDING_ADMIN' AND r.decision IS NULL
    AND EXISTS (SELECT 1 FROM notifications n WHERE n.request_id = r.id
      AND n.event_type = 'adminNewEscalation' AND n.status = 'SHADOW_SKIPPED' AND n.error IS NULL)
    AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.request_id = r.id
      AND n.event_type = 'adminNewEscalation' AND n.status = 'SENT');
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw(
    'ALTER TABLE license_requests DROP COLUMN admins_alert, DROP COLUMN admins_told_at;',
  );
};
