/**
 * Job `queue` (spec §4.6, issue #22): serves the waiting list in the order of the queue engine while seats are free.
 * Shadow mode serves nobody (serving writes to Google): the list is kept as it is.
 * oracle: internal/service/jobs.go:17-67 at 1cb8855 (ProcessQueue, batch of 50).
 */
import { sortQueue } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { Knex } from 'knex';
import type { FulfilmentService } from '../service/fulfilment';
import { RequestClaimError } from '../service/fulfilment';
import type { Recheck, RequestService } from '../service/requests';
import type { JobFn } from './runner';

export const QUEUE_BATCH = 50;
/** Entries already recorded as impossible to check, retried per run, the least recently tried first. */
export const QUEUE_FAILED_RETRIES = 5;
/** Lookups failing in a row with no answer after which the directory is asked once about someone else, or given up. */
export const QUEUE_SILENCE_LIMIT = 5;

export const noCodeWarning = (kept: number) =>
  `${kept} request(s) kept waiting: no eligibility code is allowed yet (HOW_TO_INTEGRATE.md, Phase 6)`;

/**
 * A waiting request whose check fails is passed over once the directory answers for someone else in the run, and
 * recorded (`queue_entries.check_failed_at`): it keeps its entry and place and holds nobody back. While the directory
 * answers for nobody, the list is left as it is.
 */
export function createQueueJob(opts: {
  knex: Knex;
  fulfilment: Pick<FulfilmentService, 'submit'>;
  requests: Pick<
    RequestService,
    'afterFulfilment' | 'recheckRequest' | 'directoryAnswers'
  >;
  shadowMode: boolean;
}): JobFn {
  return async ctx => {
    const { knex } = opts;
    const waiting = async () => {
      const rows = await knex('queue_entries')
        .where({ status: 'WAITING' })
        .select(
          'id',
          'request_id',
          'user_email',
          'priority',
          'enqueued_at',
          'check_failed_at',
        );
      return sortQueue(
        rows.map(r => ({
          id: Number(r.id),
          requestId: Number(r.request_id),
          userEmail: r.user_email as string,
          priority: r.priority as number,
          enqueuedAt: new Date(r.enqueued_at),
          failedAt: r.check_failed_at ? new Date(r.check_failed_at) : null,
        })),
      );
    };
    if (opts.shadowMode) {
      return { served: 0, waiting: (await waiting()).length, shadowKept: true };
    }
    let served = 0;
    let buffered = 0;
    let failed = 0;
    let cancelled = 0;
    let refused = 0;
    let left: number | undefined;

    const initial = await waiting();
    /** Entries that cannot be checked, recorded earlier or in this run: entry id to request id. */
    const broken = new Map(
      initial.filter(e => e.failedAt).map(e => [e.id, e.requestId]),
    );
    /** Entries whose check failed in this run, recorded at its end if the directory answered. */
    const failedNow = new Set<number>();
    const noCode = new Set<number>();
    const busy = new Set<number>();
    /** Ready, but behind a broken one while nothing shows the directory answers. */
    const held = new Set<number>();
    let answered = false;
    let silent = 0;
    let asked = false;

    const check = async (entry: {
      id: number;
      requestId: number;
    }): Promise<Recheck> => {
      const res = await opts.requests.recheckRequest(entry.requestId);
      if (res.answered) {
        answered = true;
        held.clear();
      }
      if (res.result === 'unchecked') {
        broken.set(entry.id, entry.requestId);
        failedNow.add(entry.id);
        if (!res.answered) silent++;
      } else {
        broken.delete(entry.id);
        if (res.result === 'ready')
          await knex('queue_entries')
            .where({ id: entry.id })
            .whereNotNull('check_failed_at')
            .update({ check_failed_at: null });
        else if (res.result === 'refused') refused++;
        else if (res.result === 'no-code') noCode.add(entry.id);
        else busy.add(entry.id);
      }
      return res;
    };

    /** Once per run: does the directory answer for someone else, the latest holder or the last one waiting? */
    const askSomeoneElse = async () => {
      if (asked || answered) return answered;
      asked = true;
      const rows = await waiting();
      const failing = new Set(
        rows.filter(e => broken.has(e.id)).map(e => e.userEmail),
      );
      const holders = await knex('license_assignments')
        .whereNull('ended_at')
        .orderBy('assigned_at', 'desc')
        .limit(QUEUE_BATCH)
        .pluck('user_email');
      const other =
        holders.find(email => !failing.has(email)) ??
        rows.reverse().find(e => !failing.has(e.userEmail))?.userEmail;
      if (other && (await opts.requests.directoryAnswers(other))) {
        answered = true;
        held.clear();
      }
      return answered;
    };

    // The recorded ones first, so that one that can be checked again is served at its place in this run.
    const retries = initial
      .filter(e => e.failedAt)
      .sort((a, b) => a.failedAt!.getTime() - b.failedAt!.getTime())
      .slice(0, QUEUE_FAILED_RETRIES);
    for (const e of retries) await check(e);
    silent = 0;

    for (let i = 0; i < QUEUE_BATCH; i++) {
      if (!answered && silent >= QUEUE_SILENCE_LIMIT) {
        if (!(await askSomeoneElse())) break;
      }
      const rows = await waiting();
      const at = rows.findIndex(
        e =>
          !broken.has(e.id) &&
          !noCode.has(e.id) &&
          !busy.has(e.id) &&
          !held.has(e.id),
      );
      if (at < 0) break;
      const head = rows[at];
      const req = await knex('license_requests')
        .where({ id: head.requestId })
        .first('status');
      if (req?.status !== 'QUEUED') {
        // Inconsistent entry (request closed meanwhile): dropped (oracle: jobs.go:42-48).
        await knex('queue_entries')
          .where({ id: head.id, status: 'WAITING' })
          .update({ status: 'CANCELLED', left_at: new Date() });
        cancelled++;
        continue;
      }
      const passes = rows.slice(0, at).some(e => broken.has(e.id));
      const res = await check(head);
      if (res.result !== 'ready') continue;
      // Ready without a lookup: it passes a broken one only if the directory answers, for it at least.
      if (passes && !answered) {
        if (!(await opts.requests.directoryAnswers(head.userEmail))) {
          held.add(head.id);
          silent++;
          continue;
        }
        answered = true;
        held.clear();
      }
      let outcome;
      try {
        outcome = await opts.fulfilment.submit(head.requestId, {
          priority: head.priority,
        });
      } catch (e) {
        // Being processed by another worker: the next run serves it.
        if (e instanceof RequestClaimError) break;
        throw e;
      }
      if (outcome.outcome === 'QUEUED') {
        // No seat left: stop here, the order is kept (oracle: jobs.go:54-56).
        left = rows.length;
        break;
      }
      await opts.requests.afterFulfilment(head.userEmail, outcome, {});
      if (outcome.outcome === 'ASSIGNED') served++;
      else if (outcome.outcome === 'BUFFERED') buffered++;
      else failed++;
    }

    if (failedNow.size > 0 && (await askSomeoneElse()))
      await knex('queue_entries')
        .whereIn('id', [...failedNow])
        .where({ status: 'WAITING' })
        .update({ check_failed_at: new Date() });
    if (noCode.size > 0) ctx.logger?.warn(noCodeWarning(noCode.size));
    return {
      served,
      buffered,
      failed,
      cancelled,
      refused,
      ...(left !== undefined ? { waiting: left } : {}),
      // For the administrators (job_runs): request ids, never an address.
      ...(broken.size > 0 ? { checkFailed: [...broken.values()] } : {}),
      ...(noCode.size > 0 ? { keptNoEligibilityCode: noCode.size } : {}),
    };
  };
}
