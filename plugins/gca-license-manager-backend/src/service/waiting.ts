/**
 * The waiting list as an administrator reads it and removes from it (spec §5.2, issue #98): in the order the `queue`
 * job serves, with the place each user reads and why each one waits.
 */
import type {
  CloseBody,
  CloseResult,
  EntrySource,
  PriorityClass,
  QueueExportQuery,
  QueueQuery,
  WaitingEntry,
  WaitingFor,
  WaitingPage,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  PRIORITY_ADMIN_RESERVATION,
  PRIORITY_BUFFERED,
  PRIORITY_ROLLOVER,
  sortQueue,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { toCsv } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { closeEntry, EntryDeps, entryState } from './adminClose';
import { countingCodes } from './allowlist';
import { auditExport } from './writes';
import { needsNewCheck } from './checkSource';

type Row = Record<string, any>;

const SOURCES: Record<string, EntrySource> = {
  FORM: 'portal',
  IMPORT: 'imported',
  ADMIN: 'admin',
  MIGRATION: 'subscription-change',
};

export function priorityClass(priority: number): PriorityClass {
  if (priority >= PRIORITY_ADMIN_RESERVATION) return 'admin-reservation';
  if (priority >= PRIORITY_ROLLOVER) return 'rollover';
  if (priority >= PRIORITY_BUFFERED) return 'delayed';
  return 'normal';
}

/** What keeps a request from being served whatever the free seats, shared with the recovery buffer. */
export async function blockers(
  deps: Pick<EntryDeps, 'knex' | 'config'> & { directorySource: string },
) {
  const { knex, config, directorySource } = deps;
  const noCode =
    !config.shadowMode &&
    !(await countingCodes(knex, {
      shadowMode: false,
      directorySource,
    }).first());
  return (
    request: Row,
  ):
    | 'account-gone'
    | 'not-in-catalog'
    | 'no-code'
    | 'shadow-mode'
    | undefined => {
    if (!config.shadowMode && request.held_at) return 'account-gone';
    if (!config.shadowMode && needsNewCheck(request)) {
      if (request.dir_reason_code === 'ACCOUNT_NOT_FOUND')
        return 'not-in-catalog';
      if (noCode) return 'no-code';
    }
    return config.shadowMode ? 'shadow-mode' : undefined;
  };
}

export class WaitingService {
  constructor(
    private readonly deps: EntryDeps & {
      directorySource: string;
      /** Serves the list again: a removal may give a seat back. */
      onSeatFreed: () => void;
    },
  ) {}

  async list(actor: string, query: QueueQuery): Promise<WaitingPage> {
    const all = await this.matching(actor, query);
    return {
      items: all.slice(query.offset, query.offset + query.limit),
      total: all.length,
      limit: query.limit,
      offset: query.offset,
    };
  }

  async csv(actor: string, query: QueueExportQuery): Promise<string> {
    const { delimiter, ...filters } = query;
    const entries = await this.matching(actor, filters);
    const file = toCsv(
      entries,
      [
        { header: 'Position', key: e => e.position },
        { header: 'Serving position', key: e => e.servingPosition ?? '' },
        { header: 'User', key: e => e.userEmail },
        { header: 'Priority class', key: e => e.priorityClass },
        { header: 'Waiting since', key: e => e.waitingSince },
        { header: 'Source', key: e => e.source },
        { header: 'Waiting for', key: e => e.waitingFor },
        { header: 'Duration', key: e => e.duration },
        { header: 'Approved by', key: e => e.approvedBy ?? '' },
      ],
      { delimiter },
    );
    await auditExport(this.deps.knex, actor, 'queue.export', 'waiting list', {
      rows: entries.length,
      delimiter,
      filters,
    });
    return file;
  }

  state(id: number) {
    return entryState(this.deps.knex, 'queue', id);
  }

  async remove(
    actor: string,
    id: number,
    body: CloseBody,
  ): Promise<CloseResult> {
    const result = await closeEntry(this.deps, 'queue', actor, id, body.reason);
    this.deps.onSeatFreed();
    return result;
  }

  /** The whole list in serving order: positions count everyone, whatever is filtered. */
  private async matching(
    actor: string,
    query: Omit<QueueExportQuery, 'delimiter'>,
  ): Promise<WaitingEntry[]> {
    const rows: Row[] = await this.deps
      .knex('queue_entries as q')
      .join('license_requests as r', 'r.id', 'q.request_id')
      .where('q.status', 'WAITING')
      .select(
        'q.id as entry_id',
        'q.priority',
        'q.enqueued_at',
        'q.check_failed_at',
        'q.write_refused_at',
        'r.*',
      );
    const blocked = await blockers(this.deps);
    const sorted = sortQueue(
      rows.map(r => ({
        id: Number(r.entry_id),
        userEmail: r.user_email as string,
        priority: r.priority as number,
        enqueuedAt: new Date(r.enqueued_at),
        row: r,
      })),
    );
    let serving = 0;
    const entries = sorted.map(({ row: r, ...e }, i): WaitingEntry => {
      const blocker = blocked(r);
      let waitingFor: WaitingFor = blocker ?? 'seat';
      if (waitingFor === 'seat' && r.check_failed_at)
        waitingFor = 'check-failed';
      const passedOver = waitingFor !== 'seat';
      // Refused by Google, it keeps its turn: each run tries it again.
      if (waitingFor === 'seat' && r.write_refused_at)
        waitingFor = 'google-refused';
      return {
        id: e.id,
        requestId: Number(r.id),
        userEmail: e.userEmail,
        own: e.userEmail === actor,
        position: i + 1,
        servingPosition: passedOver ? null : ++serving,
        priorityClass: priorityClass(e.priority),
        source: SOURCES[r.origin] ?? 'portal',
        approvedBy: r.decision === 'APPROVED' ? r.decision_by : null,
        duration: r.duration_code,
        waitingSince: e.enqueuedAt.toISOString(),
        requestedAt: new Date(r.created_at).toISOString(),
        waitingFor,
      };
    });
    return entries.filter(
      e =>
        (!query.waitingFor || e.waitingFor === query.waitingFor) &&
        (!query.priorityClass || e.priorityClass === query.priorityClass) &&
        (!query.source || e.source === query.source),
    );
  }
}
