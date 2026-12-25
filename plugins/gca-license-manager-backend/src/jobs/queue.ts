/**
 * Job `queue` (spec §4.6, issue #22): serves the waiting list in the order of the queue engine while seats are free.
 * Shadow mode serves nobody (serving writes to Google): the list is kept as it is.
 * oracle: internal/service/jobs.go:17-67 at 1cb8855 (ProcessQueue, batch of 50).
 */
import { sortQueue } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { Knex } from 'knex';
import {
  FulfilmentService,
  RequestClaimError,
  UnknownDurationError,
} from '../service/fulfilment';
import type { Recheck, RequestService } from '../service/requests';
import {
  LOOKUP_TIME_LIMIT_MS,
  outOfTime,
  servingRun,
} from '../service/servingRun';
import { JobFailure, JobFn } from './runner';

export const QUEUE_BATCH = 50;
/** Failed retries of recorded entries after which a run stops them, while the directory answers for nobody. */
export const QUEUE_FAILED_RETRIES = 5;
/** Recorded entries retried per run at most, the least recently tried first. */
export const QUEUE_RETRY_BOUND = 200;
/** Lookups failing in a row with no answer after which the directory is asked about someone else, or given up. */
export const QUEUE_SILENCE_LIMIT = 5;
/** Others asked in turn, one after the other until one answers. */
export const QUEUE_PROBES = 5;

export const accessRefusedError = (cause: string) =>
  `Google refused the license manager (${cause}): the requests are kept`;

export const noCodeWarning = (kept: number) =>
  `${kept} request(s) kept waiting: no eligibility code is allowed yet (HOW_TO_INTEGRATE.md, Phase 6)`;

/**
 * A waiting request whose check fails is passed over once the directory answers for someone else in the run, and
 * recorded (`queue_entries.check_failed_at`): it keeps its entry and place and holds nobody back. While the directory
 * answers for nobody, the list is left as it is, and each run asks about a few others, license holders and waiting
 * people, those asked the longest ago first (`check_tried_at`), so that failing accounts never hold the list for good
 * (issue #104).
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
          'check_tried_at',
          'write_refused_at',
          'refusal_proven_at',
        );
      return sortQueue(
        rows.map(r => ({
          id: Number(r.id),
          requestId: Number(r.request_id),
          userEmail: r.user_email as string,
          priority: r.priority as number,
          enqueuedAt: new Date(r.enqueued_at),
          failedAt: r.check_failed_at ? new Date(r.check_failed_at) : null,
          triedAt: r.check_tried_at ? new Date(r.check_tried_at) : null,
          refusedAt: r.write_refused_at ? new Date(r.write_refused_at) : null,
          provenAt: r.refusal_proven_at ? new Date(r.refusal_proven_at) : null,
        })),
      );
    };
    if (opts.shadowMode) {
      return { served: 0, waiting: (await waiting()).length, shadowKept: true };
    }
    const run = servingRun();
    let served = 0;
    let buffered = 0;
    let failed = 0;
    let cancelled = 0;
    let refused = 0;
    /** Licenses Google had given to a request the directory now refuses. */
    let recorded = 0;
    let left: number | undefined;

    const initial = await waiting();
    /** Entries that cannot be checked, recorded earlier or in this run: entry id to request id. */
    const broken = new Map(
      initial.filter(e => e.failedAt).map(e => [e.id, e.requestId]),
    );
    /** Entries whose check failed in this run, recorded at its end if the directory answered. */
    const failedNow = new Set<number>();
    const noCode = new Set<number>();
    /** Entries held in this run: the directory no longer confirms the account. Entry id to request id. */
    const gone = new Map<number, number>();
    const busy = new Set<number>();
    /** Entries whose license cannot be recorded (#145): kept, and nobody waits behind them. */
    const unrecordable = new Set<number>();
    /**
     * A refusal that may be about one person (issue #101): the run stops at it. Refused again at a later run, one
     * other entry is tried: if both writes go through for that one, it is noted on the refused one
     * (`refusal_proven_at`), which ends only when a still later run proves it again. A role that is propagating never
     * ends a request in the run that gave the first proof.
     */
    const provenBefore = new Set(
      initial.filter(e => e.provenAt).map(e => e.id),
    );
    const refusedBefore = new Set([
      ...initial.filter(e => e.refusedAt).map(e => e.id),
      ...provenBefore,
    ]);
    const note = (id: number, column: string) =>
      knex('queue_entries')
        .where({ id })
        .update({ [column]: new Date() });
    const refusedNow = new Set<number>();
    /** A license went through in this run. */
    let proven = false;
    /** The entry refused twice, until another one tells whether it is about its person. */
    let suspect: number | undefined;
    let refusedBy: string | undefined;
    /** Ready, but behind a broken one while nothing shows the directory answers. */
    const held = new Set<number>();
    let answered = false;
    let silent = 0;
    let asked = false;

    const tried = (id: number, at: Date | null) =>
      knex('queue_entries')
        .where({ id })
        .modify(q => void (at ? q : q.whereNotNull('check_tried_at')))
        .update({ check_tried_at: at });

    const check = async (entry: {
      id: number;
      requestId: number;
    }): Promise<Recheck> => {
      const res = await opts.requests.recheckRequest(
        entry.requestId,
        undefined,
        run,
      );
      if (res.answered) {
        answered = true;
        held.clear();
      }
      // Every attempt is dated, so that none stays ahead of the others for good.
      if (res.result === 'held') {
        // Recorded already: retried with those that cannot be checked, and nobody waits behind it.
        broken.set(entry.id, entry.requestId);
        gone.set(entry.id, entry.requestId);
        await tried(entry.id, new Date());
      } else if (res.result === 'unchecked') {
        broken.set(entry.id, entry.requestId);
        failedNow.add(entry.id);
        if (!res.answered) silent++;
        await tried(entry.id, new Date());
      } else {
        broken.delete(entry.id);
        await tried(
          entry.id,
          ['ready', 'refused', 'licensed'].includes(res.result)
            ? null
            : new Date(),
        );
        if (res.result === 'ready')
          await knex('queue_entries')
            .where({ id: entry.id })
            .whereNotNull('check_failed_at')
            .update({ check_failed_at: null });
        else if (res.result === 'refused') refused++;
        else if (res.result === 'licensed') recorded++;
        else if (res.result === 'no-code') noCode.add(entry.id);
        else busy.add(entry.id);
      }
      return res;
    };

    /**
     * Once per run: does the directory answer for someone else? License holders and waiting people take turns: those
     * never asked first (the latest holder, then the last in the list, and so on), then the one asked the longest ago.
     */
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
        .select('id', 'user_email', 'check_tried_at');
      const people = [
        holders.map(h => ({
          table: 'license_assignments',
          id: Number(h.id),
          email: h.user_email as string,
          triedAt: h.check_tried_at ? new Date(h.check_tried_at) : null,
        })),
        rows.reverse().map(e => ({
          table: 'queue_entries',
          id: e.id,
          email: e.userEmail,
          triedAt: e.triedAt,
        })),
      ];
      const next = Array.from(
        { length: Math.max(people[0].length, people[1].length) },
        (_, i) => [people[0][i], people[1][i]],
      )
        .flat()
        .filter(p => p && !failing.has(p.email))
        .sort(
          (a, b) => (a.triedAt?.getTime() ?? 0) - (b.triedAt?.getTime() ?? 0),
        )
        .slice(0, QUEUE_PROBES);
      for (const p of next) {
        const ok = await opts.requests.directoryAnswers(p.email);
        await knex(p.table)
          .where({ id: p.id })
          .update({ check_tried_at: ok ? null : new Date() });
        if (ok) {
          answered = true;
          held.clear();
          break;
        }
      }
      return answered;
    };

    // The recorded ones first, so that all who can be checked again are served at their places in this run.
    const retries = initial
      .filter(e => e.failedAt)
      .sort(
        (a, b) =>
          (a.triedAt ?? a.failedAt!).getTime() -
          (b.triedAt ?? b.failedAt!).getTime(),
      )
      .slice(0, QUEUE_RETRY_BOUND);
    let stillFailing = 0;
    // Half of the run at most: serving those behind always has the rest, however slow the look-ups are.
    const retryUntil = run.until - LOOKUP_TIME_LIMIT_MS / 2;
    for (const e of retries) {
      if (Date.now() >= retryUntil) break;
      if (
        stillFailing >= QUEUE_FAILED_RETRIES &&
        !answered &&
        !(await askSomeoneElse())
      )
        break;
      if ((await check(e)).result === 'unchecked') stillFailing++;
    }
    silent = 0;

    // A request held takes no place in the batch: those behind it are served in the same run.
    let batch = QUEUE_BATCH;
    for (let i = 0; i < batch; i++) {
      if (outOfTime(run)) break;
      if (!answered && silent >= QUEUE_SILENCE_LIMIT) {
        if (!(await askSomeoneElse())) break;
      }
      const rows = await waiting();
      const open = rows.filter(
        e =>
          !broken.has(e.id) &&
          !noCode.has(e.id) &&
          !busy.has(e.id) &&
          !unrecordable.has(e.id) &&
          !held.has(e.id) &&
          !refusedNow.has(e.id),
      );
      let head = open[0];
      const doubted = suspect;
      if (doubted !== undefined) {
        // Those never proven to be refused for themselves first, then the least recently refused.
        const other = [...open]
          .sort(
            (a, b) =>
              Number(!!a.provenAt) - Number(!!b.provenAt) ||
              (a.refusedAt?.getTime() ?? 0) - (b.refusedAt?.getTime() ?? 0),
          )
          .find(e => e.id !== doubted);
        const back = rows.find(e => e.id === doubted);
        head = proven && back ? back : other!;
      }
      if (!head) break;
      const at = rows.findIndex(e => e.id === head.id);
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
      if (res.result === 'held' && batch < QUEUE_BATCH + QUEUE_RETRY_BOUND)
        batch++;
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
          endIfAboutOne: proven && provenBefore.has(head.id),
        });
      } catch (e) {
        // Held by another action, such as an administrator's removal: passed over, the next run looks again (#145).
        if (e instanceof RequestClaimError) {
          busy.add(head.id);
          continue;
        }
        if (e instanceof UnknownDurationError) {
          unrecordable.add(head.id);
          continue;
        }
        throw e;
      }
      if (outcome.refusal) {
        await note(head.id, 'write_refused_at');
        refusedNow.add(head.id);
        if (outcome.refusal.certain) {
          refusedBy = outcome.refusal.cause;
          break;
        }
        if (proven) {
          if (refusedBefore.has(head.id))
            await note(head.id, 'refusal_proven_at');
          continue;
        }
        refusedBy = outcome.refusal.cause;
        // Refused for the first time, or a second entry refused: nothing tells it apart from the plugin's access.
        if (suspect !== undefined || !refusedBefore.has(head.id)) break;
        suspect = head.id;
        continue;
      }
      if (suspect === head.id) suspect = undefined;
      if (outcome.provesAccess) {
        proven = true;
        refusedBy = undefined;
        if (suspect !== undefined) {
          // The proof cleared the marks: kept, the pool may be full before this one is tried again.
          await note(suspect, 'write_refused_at');
          if (provenBefore.has(suspect)) refusedNow.delete(suspect);
          else await note(suspect, 'refusal_proven_at');
          suspect = undefined;
        }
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
    const summary = {
      served,
      buffered,
      failed,
      cancelled,
      refused,
      ...(recorded > 0 ? { recorded } : {}),
      ...(left !== undefined ? { waiting: left } : {}),
      // For the administrators (job_runs): request ids, never an address.
      ...(broken.size > gone.size
        ? {
            checkFailed: [...broken]
              .filter(([id]) => !gone.has(id))
              .map(([, requestId]) => requestId),
          }
        : {}),
      ...(gone.size > 0 ? { held: [...gone.values()] } : {}),
      ...(noCode.size > 0 ? { keptNoEligibilityCode: noCode.size } : {}),
    };
    if (refusedBy)
      throw new JobFailure(accessRefusedError(refusedBy), {
        ...summary,
        accessRefused: refusedBy,
      });
    return summary;
  };
}
