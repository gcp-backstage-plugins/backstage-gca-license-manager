/**
 * The recovery buffer as an administrator reads it, retries one entry of it or abandons one (spec §5.3, issue #99).
 *
 * A retry does what the `buffer-retry` job does for one entry, at once and under the same claim: a new check when the
 * request needs one, then the fulfilment, which asks Google first whether the earlier call had succeeded. It counts as
 * an attempt, as a run does. Shadow mode retries nothing.
 *
 * Behavioural oracle: internal/service/jobs.go:105-123 (RetryBufferEntry) at 1cb8855.
 */
import type {
  BufferExportQuery,
  BufferQuery,
  CloseBody,
  CloseResult,
  DelayedEntry,
  DelayedPage,
  RetryResult,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { PRIORITY_BUFFERED } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { toCsv } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { Knex } from 'knex';
import {
  BEING_PROCESSED,
  closeEntry,
  EntryDeps,
  entryState,
  openEntry,
  withheldSentence,
} from './adminClose';
import {
  FulfilResult,
  RequestClaimError,
  UnknownDurationError,
} from './fulfilment';
import { PoolLockTimeoutError } from './pool';
import type { Recheck } from './requests';
import { auditExport, auditIn } from './writes';
import { blockers } from './waiting';

type Row = Record<string, any>;

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const conflict = (message: string) => new GcpCoreError('CONFLICT', message);

const SAID: Record<FulfilResult['outcome'], string> = {
  ASSIGNED: 'The license is assigned.',
  QUEUED: 'No seat is free: the request is now in the waiting list.',
  BUFFERED:
    'Google did not answer: the request stays delayed and is retried again.',
  FAILED: 'The license could not be assigned: the request is closed.',
};
const REFUSED_BY_GOOGLE =
  'Google refused the access of the license manager: the request is kept. Check the permissions of its identity.';

/** Why *Retry now* tried nothing. */
function keptMessage(check: Recheck): string {
  if (check.result === 'held')
    return 'The directory does not know this account, or names it inactive: the request is held, and is served if the directory confirms the account again. Abandon it otherwise.';
  if (check.result === 'no-code')
    return 'No eligibility code is allowed yet: the request is kept and nothing was tried.';
  if (check.result === 'unasked')
    return 'The directory check now refuses this request, but Google cannot say whether it already gave this license: it is kept, try again later.';
  if (check.result === 'unrecorded')
    return `Google has already given this license and it could not be recorded: ${check.why}. The request is kept.`;
  return 'The request could not be checked: it is kept and nothing was tried.';
}

export class DelayedService {
  constructor(
    private readonly deps: EntryDeps & {
      directorySource: string;
      /** Serves the waiting list: a seat was taken or given back. */
      onSeatFreed: () => void;
    },
  ) {}

  async list(actor: string, query: BufferQuery): Promise<DelayedPage> {
    const [{ count }] = await this.entries(query).count({ count: '*' });
    return {
      items: await this.read(
        actor,
        this.ordered(this.entries(query))
          .limit(query.limit)
          .offset(query.offset),
      ),
      total: Number(count),
      limit: query.limit,
      offset: query.offset,
    };
  }

  async csv(actor: string, query: BufferExportQuery): Promise<string> {
    const { delimiter, ...filters } = query;
    const rows = await this.read(actor, this.ordered(this.entries(filters)));
    const file = toCsv(
      rows,
      [
        { header: 'User', key: e => e.userEmail },
        { header: 'State', key: e => e.state },
        { header: 'Stage', key: e => e.stage },
        { header: 'Attempts', key: e => e.attempts },
        { header: 'Maximum', key: e => e.maxAttempts },
        { header: 'Last error', key: e => e.lastError ?? '' },
        { header: 'Delayed since', key: e => e.createdAt },
        { header: 'Closed on', key: e => e.resolvedAt ?? '' },
        { header: 'Waiting for', key: e => e.waitingFor ?? '' },
        { header: 'Closed by', key: e => e.closedBy ?? '' },
        { header: 'Reason', key: e => e.closeReason ?? '' },
      ],
      { delimiter },
    );
    await auditExport(
      this.deps.knex,
      actor,
      'buffer.export',
      'delayed requests',
      { rows: rows.length, delimiter, filters },
    );
    return file;
  }

  state(id: number) {
    return entryState(this.deps.knex, 'buffer', id);
  }

  async retry(actor: string, id: number): Promise<RetryResult> {
    const { knex, config, requests, fulfilment, notices } = this.deps;
    const entry = await openEntry(knex, 'buffer', id);
    if (config.shadowMode)
      throw conflict(
        'the license manager runs in shadow mode: nothing is retried until it assigns licenses. The request is kept',
      );
    const requestId = Number(entry.request_id);
    const at = this.deps.now?.() ?? new Date();
    if (
      await knex('license_requests')
        .where({ id: requestId })
        .where('processing_until', '>=', at)
        .first('id')
    )
      throw conflict(BEING_PROCESSED);
    const audit = (outcome?: string) => ({
      actor,
      action: 'buffer.retry',
      target: entry.user_email,
      dryRun: false,
      details: {
        requestId,
        entryId: id,
        ownRequest: entry.user_email === actor,
        ...(outcome ? { outcome } : {}),
      },
    });

    const check = await requests.recheckRequest(requestId, audit('refused'));
    if (check.result === 'busy') throw conflict(BEING_PROCESSED);
    if (check.result === 'refused') {
      void notices.kick();
      return {
        outcome: 'REFUSED',
        message:
          'The directory check now refuses this request: it is closed and the person is told.',
      };
    }
    if (check.result === 'licensed') {
      this.deps.onSeatFreed();
      const { withheld } = check.recorded ?? {};
      return {
        outcome: 'ASSIGNED',
        message: `The directory check now refuses this request, but Google had already given this license: it is now recorded, and nothing was closed.${
          withheld ? withheldSentence(withheld) : ''
        }`,
      };
    }
    if (check.result !== 'ready') {
      await knex.transaction(trx => auditIn(trx).append(audit('kept')));
      return { outcome: 'KEPT', message: keptMessage(check) };
    }

    let res: FulfilResult;
    try {
      res = await fulfilment.submit(requestId, {
        from: ['BUFFERED'],
        priority: PRIORITY_BUFFERED,
        claimAudit: audit(),
      });
    } catch (e) {
      // Taken, or closed, since it was read.
      if (e instanceof RequestClaimError) {
        await openEntry(knex, 'buffer', id);
        throw conflict(BEING_PROCESSED);
      }
      if (e instanceof UnknownDurationError)
        return {
          outcome: 'KEPT',
          message: `Google may already have given this license, and its duration, ${e.duration}, is not offered anymore (policy.durations): the request is kept.`,
        };
      if (e instanceof PoolLockTimeoutError)
        throw new GcpCoreError(
          'LOCKED',
          'Many requests are being processed: retry in a minute.',
        );
      throw e;
    }
    if (res.refusal)
      await knex('buffer_entries')
        .where({ id })
        .update({ write_refused_at: new Date() });
    await requests.afterFulfilment(entry.user_email, res, {});
    void notices.kick();
    if (res.outcome === 'ASSIGNED' || res.outcome === 'QUEUED')
      this.deps.onSeatFreed();
    return {
      outcome: res.outcome,
      message: res.refusal ? REFUSED_BY_GOOGLE : SAID[res.outcome],
      ...(res.refusal ? { refusedByGoogle: true } : {}),
    };
  }

  async abandon(
    actor: string,
    id: number,
    body: CloseBody,
  ): Promise<CloseResult> {
    const result = await closeEntry(
      this.deps,
      'buffer',
      actor,
      id,
      body.reason,
    );
    this.deps.onSeatFreed();
    return result;
  }

  private entries(query: Omit<BufferExportQuery, 'delimiter'>) {
    return this.deps
      .knex('buffer_entries as b')
      .whereIn(
        'b.status',
        query.state ? [query.state] : ['PENDING', 'ABANDONED'],
      )
      .modify(q => {
        if (query.stage) void q.where('b.stage', query.stage);
      });
  }

  /** The delayed ones in the order they are retried, then the abandoned ones, the latest first. */
  private ordered(query: Knex.QueryBuilder) {
    return query.orderByRaw(
      "b.status <> 'PENDING', case when b.status = 'PENDING' then b.created_at end, b.resolved_at desc, b.id",
    );
  }

  private async read(
    actor: string,
    query: Knex.QueryBuilder,
  ): Promise<DelayedEntry[]> {
    const rows: Row[] = await query
      .join('license_requests as r', 'r.id', 'b.request_id')
      .select(
        'r.*',
        'b.id as entry_id',
        'b.request_id',
        'b.user_email as entry_email',
        'b.status as entry_status',
        'b.stage',
        'b.attempts',
        'b.last_error',
        'b.created_at as entry_created_at',
        'b.last_attempt_at',
        'b.resolved_at',
        'b.write_refused_at',
      );
    const blocked = await blockers(this.deps);
    return rows.map(r => ({
      id: Number(r.entry_id),
      requestId: Number(r.request_id),
      userEmail: r.entry_email,
      own: r.entry_email === actor,
      state: r.entry_status,
      stage: r.stage,
      attempts: r.attempts,
      maxAttempts: this.deps.config.policy.bufferMaxAttempts,
      lastError: r.last_error ?? null,
      createdAt: iso(r.entry_created_at)!,
      lastAttemptAt: iso(r.last_attempt_at),
      resolvedAt: iso(r.resolved_at),
      waitingFor:
        r.entry_status === 'PENDING'
          ? blocked(r) ?? (r.write_refused_at ? 'google-refused' : 'next-retry')
          : null,
      requestStatus: r.status,
      closedBy: r.closed_by ?? null,
      closeReason: r.close_reason ?? null,
    }));
  }
}
