/**
 * What a log line or a `job_runs` row may say: no address (SUITE.md §5 "Logs"). Errors of the database and of Google
 * are passed on by the libraries with their text, which may quote one.
 */
const ADDRESS = /[^\s'"<>()[\]{},;:=/]+(?:@|%40)[^\s'"<>()[\]{},;:=/?&]+/gi;

export const withoutAddresses = (text: string): string =>
  text.replace(ADDRESS, '<address>');

/**
 * The text of an error, without addresses. A database error is named by its code only: knex puts the statement and its
 * values in the message.
 */
export function errorText(error: unknown): string {
  const db = error as { severity?: unknown; code?: unknown } | null;
  if (typeof db?.severity === 'string') return `database error ${db.code}`;
  return withoutAddresses(
    error instanceof Error ? error.message : String(error),
  );
}
