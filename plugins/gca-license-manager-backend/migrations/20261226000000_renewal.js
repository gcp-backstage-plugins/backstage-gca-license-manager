// @ts-check
/*
 * Additive change (issue #95): a request that asks to extend a license (`renewal_of`), and the planned end of that
 * license the request is about (`renewal_expires_at`): the end asked about, then the new one once approved. An older
 * version ignores both, and refuses to approve such a request while the license is held.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  ADD COLUMN renewal_of BIGINT,
  ADD COLUMN renewal_expires_at TIMESTAMPTZ;
CREATE INDEX license_requests_renewal ON license_requests (renewal_of) WHERE renewal_of IS NOT NULL;
`);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw(`
ALTER TABLE license_requests
  DROP COLUMN renewal_of,
  DROP COLUMN renewal_expires_at;
`);
};
