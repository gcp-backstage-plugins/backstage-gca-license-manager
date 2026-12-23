// @ts-check
/*
 * Additive (issue #46): license_requests.reserved_order records the order whose pool a seat was reserved in, so that a
 * reservation made before an order switch is checked again on the new order. NULL (older rows, previous version
 * running alongside) keeps the reservation as it is.
 */

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE license_requests ADD COLUMN reserved_order TEXT');
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE license_requests DROP COLUMN reserved_order');
};
