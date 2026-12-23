/**
 * The eligibility codes approved automatically (spec §5.5), managed by the administrators. A database write only,
 * with its audit row in the same transaction: nothing is sent to Google, so it works in shadow mode.
 *
 * A code may be sensitive: the audit log and the errors carry it masked, only the answers to a holder of
 * `gca.admin.allowlist.manage` in full.
 *
 * Behavioural oracle: internal/service/admin.go:687-724, internal/store/role_code_notifications.go:14-33.
 */
import {
  AddCodesBody,
  AddCodesResult,
  AllowedCodesPage,
  CODE_MAX_LENGTH,
  CODES_PER_CALL,
  maskEligibilityCode,
  normalizeEligibilityCode,
  RemoveCodeResult,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { Knex } from 'knex';
import { isRealSource } from './checkSource';
import { auditIn, SIMULATOR_ACTOR } from './writes';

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

/** Dot segments are removed from a URL by its client: such a code could never be named again. */
// eslint-disable-next-line no-control-regex
const UNNAMEABLE = /^\.\.?$|[\u0000-\u001F\u007F-\u009F]/;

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
    const licenses = await this.activeLicenses(rows.map(r => r.code));
    const ignores = ignoresSimulatorCodes(this.options);
    return {
      items: rows.map(r => ({
        code: r.code,
        description: r.description,
        addedBy: r.added_by,
        addedAt: new Date(r.added_at).toISOString(),
        activeLicenses: licenses.get(r.code) ?? 0,
        ignored: ignores && r.added_by === SIMULATOR_ACTOR,
      })),
      total: Number(count),
      ...page,
      noUsableCode: await this.noUsableCode(),
    };
  }

  /** Live, and no code counts: an empty list, or the simulator's codes only. */
  async noUsableCode(): Promise<boolean> {
    const { knex, shadowMode } = this.options;
    if (shadowMode) return false;
    return withoutValues(
      async () => !(await countingCodes(knex, this.options).first()),
    );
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
            target: maskEligibilityCode(code),
            dryRun: false,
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

  /** Removes a code. It revokes nothing: the answer says who the code had let in. */
  async remove(actor: string, input: string): Promise<RemoveCodeResult> {
    const code = normalizeEligibilityCode(input);
    const unknown = () =>
      new GcpCoreError('NOT_FOUND', 'this code is not in the list');
    if (UNNAMEABLE.test(code)) throw unknown();
    return withoutValues(async () => {
      await this.options.knex.transaction(async trx => {
        if (!(await trx(TABLE).where({ code }).delete())) throw unknown();
        await auditIn(trx).append({
          actor,
          action: 'allowlist.remove',
          target: maskEligibilityCode(code),
          dryRun: false,
        });
      });
      const [{ count }] = await this.options
        .knex('license_requests')
        .whereIn('status', ['QUEUED', 'BUFFERED'])
        .whereRaw("lower(trim(dir_snapshot_json->>'eligibilityCode')) = ?", [
          code,
        ])
        .count({ count: '*' });
      return {
        removed: code,
        activeLicenses: (await this.activeLicenses([code])).get(code) ?? 0,
        waitingRequests: Number(count),
      };
    });
  }

  /** The codes of the input, checked as typed, then stored form, once each, in order. */
  private codesOf(input: string): string[] {
    const refuse = (message: string, details: Record<string, unknown> = {}) =>
      new GcpCoreError('INVALID_REQUEST', message, {
        field: 'codes',
        ...details,
      });
    const typed = input.split(/[,;\s]+/).filter(Boolean);
    if (typed.length === 0) throw refuse('enter at least one code');
    if (typed.length > CODES_PER_CALL)
      throw refuse(`at most ${CODES_PER_CALL} codes in one call`);
    const { codePattern } = this.options;
    const pattern = codePattern ? new RegExp(codePattern) : undefined;
    const invalid = typed.filter(
      code =>
        code.length > CODE_MAX_LENGTH ||
        UNNAMEABLE.test(code) ||
        (pattern && !pattern.test(code)),
    );
    if (invalid.length > 0)
      throw refuse(`invalid code(s): ${invalid.join(', ')}`, { invalid });
    return [...new Set(typed.map(normalizeEligibilityCode))].sort();
  }

  /** Active licenses per code, compared as a request is: the column keeps the directory's value. */
  private async activeLicenses(codes: string[]): Promise<Map<string, number>> {
    const code = this.options.knex.raw('lower(trim(eligibility_code))');
    const rows: any[] = await this.options
      .knex('license_assignments')
      .whereNull('ended_at')
      .whereRaw('lower(trim(eligibility_code)) = any(?)', [codes])
      .groupBy(code)
      .select({ code })
      .count({ count: '*' });
    return new Map(rows.map(r => [r.code, Number(r.count)]));
  }
}
