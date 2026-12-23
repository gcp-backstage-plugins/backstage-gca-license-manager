/**
 * Jobs framework (spec §7.4, issue #19): every run takes a PostgreSQL advisory lock dedicated to its job, so a job
 * never runs twice at once across replicas or with a *Run now*, and every run leaves a `job_runs` row.
 *
 * Behavioural oracle (ADR 0003): internal/jobs/jobs.go:83-124 at 1cb8855. Departure: a run that finds the lock busy
 * is recorded `SKIPPED_LOCKED` (the oracle only logs it), so the Scheduled jobs panel shows it.
 *
 * The lock is a session-level advisory lock held on a dedicated pool connection (gcp-core `withAdvisoryLock`), so a
 * running job holds one database connection for its whole run. At most `maxConcurrent` jobs run at once in a process;
 * the others wait their turn. Without that bound, as many jobs as pool connections starting together (the scheduler
 * at start) left none for their own queries and every one of them waited forever. A second run of a job already
 * running in the process is skipped at once.
 *
 * That connection stays idle with no open transaction, so `idle_in_transaction_session_timeout` does not end it. If
 * it is lost anyway (killed backend, proxy timeout), another replica may run the same job at once (review LOT-002
 * finding 6): gcp-core rejects once the job settles and the runner records the run FAILED with "lock was lost"
 * instead of OK, its summary kept.
 *
 * A process that dies during a run leaves its row RUNNING: the next run of that job, which holds the lock, closes it
 * FAILED ("interrupted").
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import { withAdvisoryLock } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import { errorText } from '../service/logText';

export type JobTrigger = 'SCHEDULER' | 'MANUAL';
export type JobStatus = 'OK' | 'FAILED' | 'SKIPPED_LOCKED';
export type JobSummary = Record<string, unknown>;

export interface JobContext {
  trigger: JobTrigger;
  actor?: string;
  logger: LoggerService;
}

export type JobFn = (ctx: JobContext) => Promise<JobSummary>;

/** A run that failed and still has something to report. */
export class JobFailure extends Error {
  constructor(message: string, readonly summary: JobSummary) {
    super(message);
    this.name = 'JobFailure';
  }
}

export interface JobRunResult {
  job: string;
  runId: number;
  status: JobStatus;
  summary?: JobSummary;
  error?: string;
}

const MAX_ERROR_LENGTH = 1000;

/** Default bound on concurrent runs: each holds a lock connection and needs one more for its work. */
export const DEFAULT_MAX_CONCURRENT_JOBS = 2;

export function jobLockName(job: string): string {
  return `gca-license-manager:job:${job}`;
}

export class JobRunner {
  private readonly jobs = new Map<string, JobFn>();
  private readonly knex: Knex;
  private readonly logger: LoggerService;
  private readonly maxConcurrent: number;
  private readonly runningJobs = new Set<string>();
  private slotsInUse = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(opts: {
    knex: Knex;
    logger: LoggerService;
    maxConcurrent?: number;
  }) {
    this.knex = opts.knex;
    this.logger = opts.logger;
    this.maxConcurrent = Math.max(
      1,
      opts.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_JOBS,
    );
  }

  private async acquireSlot(): Promise<void> {
    if (this.slotsInUse < this.maxConcurrent) {
      this.slotsInUse++;
      return;
    }
    await new Promise<void>(resolve => this.waiting.push(resolve));
  }

  /** Hands the slot to the next waiting run, FIFO. */
  private releaseSlot(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.slotsInUse--;
  }

  private async recordSkipped(
    name: string,
    base: Record<string, unknown>,
  ): Promise<JobRunResult> {
    const [row] = await this.knex('job_runs')
      .insert({
        ...base,
        status: 'SKIPPED_LOCKED',
        finished_at: this.knex.fn.now(),
      })
      .returning('id');
    this.logger.info(`job ${name} skipped: already running`);
    return { job: name, runId: Number(row.id), status: 'SKIPPED_LOCKED' };
  }

  register(name: string, fn: JobFn): void {
    if (this.jobs.has(name)) {
      throw new Error(`job ${name} is already registered`);
    }
    this.jobs.set(name, fn);
  }

  names(): string[] {
    return [...this.jobs.keys()];
  }

  has(name: string): boolean {
    return this.jobs.has(name);
  }

  async run(
    name: string,
    opts: { trigger: JobTrigger; actor?: string },
  ): Promise<JobRunResult> {
    const fn = this.jobs.get(name);
    if (!fn) throw new Error(`unknown job ${name}`);
    const base = {
      job_name: name,
      trigger: opts.trigger,
      actor: opts.actor ?? null,
    };
    if (this.runningJobs.has(name)) return this.recordSkipped(name, base);
    this.runningJobs.add(name);
    try {
      await this.acquireSlot();
      try {
        return await this.runLocked(name, fn, opts, base);
      } finally {
        this.releaseSlot();
      }
    } finally {
      this.runningJobs.delete(name);
    }
  }

  private async runLocked(
    name: string,
    fn: JobFn,
    opts: { trigger: JobTrigger; actor?: string },
    base: Record<string, unknown>,
  ): Promise<JobRunResult> {
    let ran: JobRunResult | undefined;
    let lock;
    try {
      lock = await withAdvisoryLock(this.knex, jobLockName(name), async () => {
        // Holding the lock, no other run of this job is alive: a row still RUNNING is a process that died.
        await this.knex('job_runs')
          .where({ job_name: name, status: 'RUNNING' })
          .update({
            status: 'FAILED',
            finished_at: this.knex.fn.now(),
            error: 'interrupted: the process stopped during the run',
          });
        const [row] = await this.knex('job_runs')
          .insert({ ...base, status: 'RUNNING' })
          .returning('id');
        const runId = Number(row.id);
        const started = Date.now();
        let result: JobRunResult;
        try {
          const summary = await fn({
            trigger: opts.trigger,
            actor: opts.actor,
            logger: this.logger.child({ job: name }),
          });
          result = { job: name, runId, status: 'OK', summary };
        } catch (e) {
          const error = errorText(e).slice(0, MAX_ERROR_LENGTH);
          result = {
            job: name,
            runId,
            status: 'FAILED',
            error,
            ...(e instanceof JobFailure ? { summary: e.summary } : {}),
          };
        }
        await this.knex('job_runs')
          .where({ id: runId })
          .update({
            status: result.status,
            finished_at: this.knex.fn.now(),
            summary_json: result.summary
              ? JSON.stringify(result.summary)
              : null,
            error: result.error ?? null,
          });
        this.logger.info(
          `job ${name} ${result.status} (${opts.trigger}, ${
            Date.now() - started
          } ms)`,
        );
        ran = result;
        return result;
      });
    } catch (e) {
      // The job ran but its lock connection was lost before the run finished (gcp-core rejects after the job).
      if (!ran) throw e;
      const error = `job lock was lost before the run ended (${errorText(
        e,
      )}); another run may have overlapped`.slice(0, MAX_ERROR_LENGTH);
      this.logger.error(`job ${name}: ${error}`);
      await this.knex('job_runs')
        .where({ id: ran.runId })
        .update({ status: 'FAILED', error });
      return { ...ran, status: 'FAILED', error };
    }
    if (lock.acquired) return lock.result;
    return this.recordSkipped(name, base);
  }
}
