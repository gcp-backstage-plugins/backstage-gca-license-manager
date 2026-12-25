/**
 * The eligibility codes approved automatically (spec §5.5), managed by the administrators. A database write only,
 * with its audit row in the same transaction: nothing is sent to Google, so it works in shadow mode.
 *
 * A code may be sensitive: no log and no database error carries it. The audit log records it in full, as the oracle
 * does: a removed code is nowhere else.
 *
 * Behavioural oracle: internal/service/admin.go:687-724, internal/store/role_code_notifications.go:14-33.
 */
import {
  AddCodesBody,
  AddCodesResult,
  AllowedCodesPage,
  AllowlistExportQuery,
  CODE_MAX_LENGTH,
  CODES_PER_CALL,
  eligibilityCodeForms,
  normalizeEligibilityCode,
  RemoveCodesBody,
  RemoveCodesResult,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  GcpCoreError,
  toCsv,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createDatabaseAuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Knex } from 'knex';
import { isRealSource } from './checkSource';
import { AUDIT_TABLE, auditIn, SIMULATOR_ACTOR } from './writes';

const TABLE = 'allowed_eligibility_codes';

/** What decides whether the codes seeded with the simulated directory count. */
export interface CodeSetup {
  shadowMode: boolean;
  /** The directory that answers the checks, as recorded on them. */
  directorySource: string;
}

const ignoresSimulatorCodes = (setup: CodeSetup) =>
  !setup.shadowMode || isRealSource(setup.directorySource);

/**
 * The codes that count. Those seeded with the simulated directory count only with it, in shadow mode: an earlier
 * local run leaves them in the table.
 */
export function countingCodes(knex: Knex, setup: CodeSetup) {
  const codes = knex(TABLE);
  if (ignoresSimulatorCodes(setup))
    void codes.whereNot({ added_by: SIMULATOR_ACTOR });
  return codes;
}

/** Control characters and lone surrogates: not text a database keeps as given. */
const UNSTORABLE = /[\p{Cc}\p{Cs}]/u;
/** Characters that do not show, or break a line: a code holding one looks right and never matches. */
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** What a removal accepts: also a code stored before the rules of an addition. */
const isStorable = (code: string) =>
  code.length <= CODE_MAX_LENGTH && !UNSTORABLE.test(code);

const invalidCodes = (message: string, details: Record<string, unknown> = {}) =>
  new GcpCoreError('INVALID_REQUEST', message, { field: 'codes', ...details });

/**
 * A database error quotes its statement with the values: only its class is passed on, so that no code reaches the
 * log of the unexpected errors.
 */
async function withoutValues<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GcpCoreError) throw e;
    const { code, name } = e as { code?: string; name?: string };
    throw new Error(`allowlist database error (${code ?? name})`);
  }
}

export class AllowlistService {
  constructor(
    private readonly options: CodeSetup & {
      knex: Knex;
      codePattern?: string;
    },
  ) {}

  async list(page: {
    limit: number;
    offset: number;
  }): Promise<AllowedCodesPage> {
    const { knex } = this.options;
    const [{ count }] = await knex(TABLE).count({ count: '*' });
    const rows = await knex(TABLE)
      .orderBy('code')
      .limit(page.limit)
      .offset(page.offset);
    return {
      items: await this.describe(rows),
      total: Number(count),
      ...page,
      noUsableCode: await this.noUsableCode(),
    };
  }

  /** Every code as a CSV file; the export is audited before anything is given. */
  async csv(
    actor: string,
    { delimiter }: AllowlistExportQuery,
  ): Promise<string> {
    return withoutValues(async () => {
      const { knex } = this.options;
      const items = await this.describe(await knex(TABLE).orderBy('code'));
      const file = toCsv(
        items,
        [
          { header: 'Code', key: c => c.code },
          { header: 'Description', key: c => c.description },
          { header: 'Added by', key: c => c.addedBy },
          { header: 'Added on', key: c => c.addedAt },
          { header: 'Active licenses', key: c => c.activeLicenses },
          { header: 'Waiting requests', key: c => c.waitingRequests },
          { header: 'Counted', key: c => (c.ignored ? 'no' : 'yes') },
        ],
        { delimiter },
      );
      await createDatabaseAuditLog({ knex, table: AUDIT_TABLE }).append({
        actor,
        action: 'allowlist.export',
        target: 'eligibility codes',
        dryRun: false,
        details: { rows: items.length, delimiter },
      });
      return file;
    });
  }

  /** The codes of the rows, with who each one concerns. */
  private async describe(rows: any[]) {
    const { knex } = this.options;
    const codes = rows.map(r => r.code);
    const licenses = await this.activeLicenses(knex, codes);
    const waiting = await this.waitingRequests(knex, codes);
    const ignores = ignoresSimulatorCodes(this.options);
    return rows.map(r => ({
      code: r.code as string,
      description: r.description as string,
      addedBy: r.added_by as string,
      addedAt: new Date(r.added_at).toISOString(),
      activeLicenses: licenses.get(normalizeEligibilityCode(r.code)) ?? 0,
      waitingRequests: waiting.get(normalizeEligibilityCode(r.code)) ?? 0,
      ignored: ignores && r.added_by === SIMULATOR_ACTOR,
    }));
  }

  /**
   * Live, and no code can approve anyone: an empty list, the simulator's codes only, or none that the configured
   * format accepts.
   */
  async noUsableCode(): Promise<boolean> {
    const { knex, shadowMode, codePattern } = this.options;
    if (shadowMode) return false;
    // The format applies to the directory's own spelling, the list is in lower case: any casing may fit.
    const pattern = codePattern ? new RegExp(codePattern, 'i') : undefined;
    return withoutValues(async () => {
      const codes = await countingCodes(knex, this.options).select('code');
      return !codes.some(r => !pattern || pattern.test(r.code));
    });
  }

  /**
   * Adds the codes of the input; one invalid code rejects the whole input. A code already there is left as it is,
   * except one the simulator seeded: the administrator takes it over, so that it counts.
   */
  async add(actor: string, body: AddCodesBody): Promise<AddCodesResult> {
    const codes = this.codesOf(body.codes);
    const added = await withoutValues(() =>
      this.options.knex.transaction(async trx => {
        const rows: { code: string }[] = await trx(TABLE)
          .insert(
            codes.map(code => ({
              code,
              description: body.description,
              added_by: actor,
            })),
          )
          .onConflict('code')
          // added_at is the default of the excluded row: the time of this call.
          .merge(['description', 'added_by', 'added_at'])
          .where(`${TABLE}.added_by`, SIMULATOR_ACTOR)
          .returning('code');
        const written = new Set(rows.map(r => r.code));
        for (const code of codes.filter(c => written.has(c))) {
          await auditIn(trx).append({
            actor,
            action: 'allowlist.add',
            target: code,
            dryRun: false,
            details: { description: body.description },
          });
        }
        return written;
      }),
    );
    return {
      added: codes.filter(c => added.has(c)),
      existing: codes.filter(c => !added.has(c)),
    };
  }

  /**
   * Removes the codes listed. It revokes nothing: the answer counts who each code had let in. The configured format
   * is not applied, so that a code stored under an earlier one can still be removed.
   */
  async remove(
    actor: string,
    body: RemoveCodesBody,
  ): Promise<RemoveCodesResult> {
    const codes = body.codes.map(normalizeEligibilityCode);
    if (codes.some(code => !code || !isStorable(code)))
      throw invalidCodes(
        `a code is empty, longer than ${CODE_MAX_LENGTH} characters or holds a control character`,
      );
    const asked = [...new Set(codes)].sort();
    // Counted before the commit: a failure removes nothing.
    return withoutValues(() =>
      this.options.knex.transaction(async trx => {
        const rows: { code: string }[] = await trx(TABLE)
          .whereIn('code', body.codes.flatMap(eligibilityCodeForms))
          .delete()
          .returning('code');
        const gone = new Set(rows.map(r => normalizeEligibilityCode(r.code)));
        for (const { code } of rows) {
          await auditIn(trx).append({
            actor,
            action: 'allowlist.remove',
            target: code,
            dryRun: false,
          });
        }
        const removed = asked.filter(c => gone.has(c));
        const licenses = await this.activeLicenses(trx, removed);
        const waiting = await this.waitingRequests(trx, removed);
        return {
          removed: removed.map(code => ({
            code,
            activeLicenses: licenses.get(code) ?? 0,
            waitingRequests: waiting.get(code) ?? 0,
          })),
          notFound: asked.filter(c => !gone.has(c)),
        };
      }),
    );
  }

  /** The codes of the input, checked as typed, then stored form, once each, in order. */
  private codesOf(input: string): string[] {
    const typed = input.split(/[,;\s]+/).filter(Boolean);
    if (typed.length === 0) throw invalidCodes('enter at least one code');
    if (typed.length > CODES_PER_CALL)
      throw invalidCodes(`at most ${CODES_PER_CALL} codes in one call`);
    const { codePattern } = this.options;
    const pattern = codePattern ? new RegExp(codePattern) : undefined;
    const invalid = typed.filter(
      code =>
        !isStorable(code) ||
        INVISIBLE.test(code) ||
        (pattern && !pattern.test(code.normalize('NFC'))),
    );
    if (invalid.length > 0)
      throw invalidCodes(`invalid code(s): ${invalid.join(', ')}`, { invalid });
    return [...new Set(typed.map(normalizeEligibilityCode))].sort();
  }

  /** Active licenses per code, compared as a request is: the column keeps the directory's value. */
  private activeLicenses(knex: Knex, codes: string[]) {
    return countByCode(
      knex('license_assignments').whereNull('ended_at'),
      knex.raw('lower(trim(eligibility_code))'),
      codes,
    );
  }

  /** Waiting and delayed requests per code of their check. */
  private waitingRequests(knex: Knex, codes: string[]) {
    return countByCode(
      knex('license_requests').whereIn('status', ['QUEUED', 'BUFFERED']),
      knex.raw("lower(trim(dir_snapshot_json->>'eligibilityCode'))"),
      codes,
    );
  }
}

/** Rows per code, whatever the composition of the value counted. */
async function countByCode(
  query: Knex.QueryBuilder,
  code: Knex.Raw,
  codes: string[],
): Promise<Map<string, number>> {
  const rows: any[] = await query
    .whereRaw('? = any(?)', [code, codes.flatMap(eligibilityCodeForms)])
    .groupBy(code)
    .select({ code })
    .count({ count: '*' });
  const counts = new Map<string, number>();
  for (const r of rows) {
    const key = normalizeEligibilityCode(r.code);
    counts.set(key, (counts.get(key) ?? 0) + Number(r.count));
  }
  return counts;
}
