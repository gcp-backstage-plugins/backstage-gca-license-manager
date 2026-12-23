// @ts-check
/*
 * Additive change (issues #94, #43): the e-mails to send after the fact, written before anything is sent so that a stop
 * loses none. One ADMINS row stands for "the administrators" until their groups are read; one ADMIN or REQUESTER row per
 * message. `next_attempt_at` is both the claim of a delivery and its retry date. An older version ignores the table.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
CREATE TABLE notification_outbox (
  id              BIGSERIAL PRIMARY KEY,
  event_type      TEXT NOT NULL,
  request_id      BIGINT,
  parent_id       BIGINT REFERENCES notification_outbox (id) ON DELETE CASCADE,
  audience        TEXT NOT NULL CHECK (audience IN ('REQUESTER', 'ADMINS', 'ADMIN')),
  recipient       TEXT NOT NULL DEFAULT '',
  vars_json       JSONB NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL,
  done_at         TIMESTAMPTZ
);
CREATE UNIQUE INDEX notification_outbox_once ON notification_outbox (event_type, request_id, audience)
  WHERE audience <> 'ADMIN';
CREATE UNIQUE INDEX notification_outbox_address ON notification_outbox (parent_id, recipient);
CREATE INDEX notification_outbox_due ON notification_outbox (next_attempt_at) WHERE done_at IS NULL;
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw('DROP TABLE notification_outbox;');
};
