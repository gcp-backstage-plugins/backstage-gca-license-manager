/**
 * The e-mails sent after the fact: to the administrators (issue #94), about a request a job ended as FAILED
 * (issue #43, docs/DECISIONS.md › notifications.request-failed) and about the decision on an escalated one. `alert` is the one way to tell the administrators;
 * other parts of the plugin call it with their own event.
 *
 * A notice is written in `notification_outbox` first, then sent in the background: nobody waits for a mail server or a
 * group read, and a stop loses nothing (the next pass, after the `queue` and `buffer-retry` jobs or a new notice, sends
 * it). Claiming a row is one conditional update that also sets its next attempt, so two replicas never send it at once.
 * A delivery that fails is tried again later and later for `NOTICE_DAYS`. A pass sends to `SENDS_AT_ONCE` addresses at
 * once, starts nothing after `PASS_MS`, and stops waiting for one delivery after `SEND_WAIT_MS`. When the plugin stops,
 * no delivery is started anymore and the stop waits for the pass in hand, so that nothing writes to a closed database.
 *
 * Bound: at most `ALERTS_PER_HOUR` e-mails of one event to one administrator within an hour, counted in the journal
 * (the last one says so).
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  GcaEvent,
  ExternalAccountPolicy,
  GROUPED_EVENTS,
  recogniseExternal,
  NotificationVars,
  queuePositions,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { Knex } from 'knex';
import type { AdminRoster } from './adminRoster';
import { logged } from './logged';
import type { Notifier } from './notifier';
import { renewalVars } from './renewal';

export const NOTICE_DAYS = 7;
export const ALERTS_PER_HOUR = 10;
export const FIRST_RETRY_MS = 5 * 60 * 1000;
const LONGEST_RETRY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SENDS_AT_ONCE = 5;
const PASS_MS = 60 * 1000;
const SEND_WAIT_MS = 30 * 1000;
/** How long a stop waits for the pass in hand. */
export const STOP_WAIT_MS = 10 * 1000;
const ROWS_PER_PASS = 500;
/** What the grouped e-mail says beside an address whose license Google had given. */
const RECORDED_ACCESS = {
  taken: 'the access added is taken back',
  pending:
    'the access added could not be taken back yet, it is tried again at each run',
  manual:
    'the access could not be taken back: remove it by hand in the access groups',
  none: 'no access was added for this request',
};
/** A delivery to try again; any other journal status is final. */
const RETRIED = ['FAILED', 'UNREACHABLE'];

/** What an alert says; `requester` when it is about someone. */
export type AlertVars = Omit<NotificationVars, 'email' | 'toAdmin'> & {
  /** The escalated requests one alert is about, when it is about several. */
  requestIds?: number[];
};

export interface NoticeOutboxOptions {
  knex: Knex;
  notifier: Pick<Notifier, 'notify'>;
  roster: Pick<AdminRoster, 'read' | 'noRecipient'>;
  events: Record<GcaEvent, boolean>;
  externalAccounts: ExternalAccountPolicy;
  shadowMode: boolean;
  /** Days the journal is kept: nothing older is looked at. */
  retentionDays: number;
  /** How long a pass waits for one delivery (default `SEND_WAIT_MS`). */
  sendWaitMs?: number;
  /** How long a stop waits for the pass in hand (default `STOP_WAIT_MS`). */
  stopWaitMs?: number;
  logger: LoggerService;
}

interface Row {
  id: string | number;
  event_type: GcaEvent;
  request_id: string | number | null;
  audience: 'REQUESTER' | 'ADMINS' | 'ADMIN';
  recipient: string;
  vars_json: AlertVars & { at: string };
  attempts: number;
}

const now = () => new Date(Date.now());

export class NoticeOutbox {
  private running?: Promise<void>;
  private again = false;
  private stopped = false;

  constructor(private readonly options: NoticeOutboxOptions) {}

  private get days() {
    return Math.min(NOTICE_DAYS, this.options.retentionDays);
  }

  private row(
    event: GcaEvent,
    audience: Row['audience'],
    vars: AlertVars,
    requestId: number | undefined,
    extra: { parent_id?: number; recipient?: string } = {},
  ) {
    return {
      event_type: event,
      audience,
      request_id: requestId ?? null,
      vars_json: JSON.stringify(vars),
      next_attempt_at: now(),
      created_at: now(),
      ...extra,
    };
  }

  private insert(db: Knex, row: ReturnType<NoticeOutbox['row']>) {
    return db('notification_outbox').insert(row).onConflict().ignore();
  }

  /**
   * E-mails the administrators, one message each, once per event and request. Returns once the alert is written, before
   * it is sent. Never throws.
   */
  async alert(
    event: GcaEvent,
    vars: AlertVars,
    requestId?: number,
  ): Promise<void> {
    if (!this.options.events[event]) return;
    try {
      await this.insert(
        this.options.knex,
        this.row(event, 'ADMINS', vars, requestId),
      );
      void this.kick();
    } catch (e) {
      this.options.logger.error(`${event}: not recorded, ${logged(e)}`);
    }
  }

  /**
   * An escalated request waits for a decision (the fields of the oracle's e-mail). Written in the transaction of the
   * escalation; `kick` after the commit sends it. A request escalated again is announced again.
   */
  async escalated(trx: Knex.Transaction, requestId: number): Promise<void> {
    if (!this.options.events.adminNewEscalation) return;
    // The alert of an earlier escalation of this request, with its messages, is over.
    await trx('notification_outbox')
      .where({ event_type: 'adminNewEscalation', request_id: requestId })
      .delete();
    // Made in shadow mode: nobody is told, so its delay to decide waits until somebody is (`announceUntold`). One
    // made live counts from the escalation, whatever becomes of its e-mail.
    await trx('license_requests')
      .where({ id: requestId })
      .update({
        admins_alert: this.options.shadowMode ? 'SHADOW' : null,
        admins_told_at: null,
      });
    const r = await trx('license_requests').where({ id: requestId }).first();
    // What the check found, with the directory's answer; the address alone for a request never checked.
    const byEmail = recogniseExternal(
      this.options.externalAccounts,
      r.user_email,
    );
    const checked = r.dir_snapshot_json;
    const settings: string[] = checked?.externalBy ?? byEmail.matchedBy;
    await this.insert(
      trx,
      this.row(
        'adminNewEscalation',
        'ADMINS',
        {
          at: now(),
          requester: r.user_email,
          external:
            checked?.isExternal === true || byEmail.status === 'external',
          externalSettings: settings.join(', ') || undefined,
          checkReason: r.dir_reason ?? undefined,
          orgUnit: r.escalation_org_unit ?? undefined,
          project: r.escalation_project ?? undefined,
          reason: r.escalation_reason ?? undefined,
          comment: r.escalation_comment ?? undefined,
          ...(await renewalVars(trx, r)),
        },
        requestId,
      ),
    );
  }

  /**
   * Live: one alert for the escalated requests that wait and that nobody was told of: those made in shadow mode, and
   * those whose alert ran out of retries. Returns how many requests it announces.
   */
  async announceUntold(): Promise<number> {
    if (!this.options.events.adminNewEscalation) return 0;
    const { knex } = this.options;
    // What is still being sent is left alone.
    const sending: Row[] = await knex('notification_outbox')
      .where({ event_type: 'adminNewEscalation' })
      .whereNull('done_at')
      .where('created_at', '>=', this.since());
    const busy = new Set(
      sending.flatMap(r => r.vars_json.requestIds ?? [Number(r.request_id)]),
    );
    const untold: Array<{ id: string; user_email: string }> = await knex(
      'license_requests',
    )
      .where({ status: 'PENDING_ADMIN' })
      .whereNull('decision')
      .whereIn('admins_alert', ['PENDING', 'SHADOW'])
      .orderBy('id')
      .select('id', 'user_email');
    const due = untold.filter(r => !busy.has(Number(r.id)));
    if (due.length === 0) return 0;
    const ids = due.map(r => Number(r.id));
    await knex.transaction(async trx => {
      // One request: the alert with all it says.
      if (ids.length === 1) {
        await this.escalated(trx, ids[0]);
        return trx('license_requests')
          .where({ id: ids[0] })
          .update({ admins_alert: 'PENDING' });
      }
      await trx('notification_outbox')
        .where({ event_type: 'adminNewEscalation' })
        .whereIn('request_id', ids)
        .delete();
      await trx('license_requests')
        .whereIn('id', ids)
        .update({ admins_alert: 'PENDING' });
      return this.insert(
        trx,
        this.row(
          'adminNewEscalation',
          'ADMINS',
          { at: now(), holders: due.map(r => r.user_email), requestIds: ids },
          undefined,
        ),
      );
    });
    void this.kick();
    return ids.length;
  }

  /** What became of an alert about escalated requests: the delay to decide starts when somebody was told. */
  private async noteAlert(row: Row, status: string, held: boolean) {
    // Held by the hourly bound: the alert before it said that more wait.
    const told = status === 'SENT' || held;
    if (!told && status !== 'SHADOW_SKIPPED') return;
    await this.options
      .knex('license_requests')
      .whereIn('id', row.vars_json.requestIds ?? [Number(row.request_id)])
      .whereNotNull('admins_alert')
      .update(
        told
          ? { admins_alert: null, admins_told_at: now() }
          : { admins_alert: this.options.shadowMode ? 'SHADOW' : 'UNSENT' },
      );
  }

  /**
   * An e-mail to the requester about a request, written in the transaction that changed it: once per event and
   * request; `kick` after the commit sends it.
   */
  async toRequester(
    trx: Knex.Transaction,
    event: GcaEvent,
    requestId: number,
    recipient: string,
    vars: AlertVars,
  ): Promise<void> {
    await this.insert(
      trx,
      this.row(event, 'REQUESTER', vars, requestId, { recipient }),
    );
  }

  /** Sends what is due, without the caller waiting; one pass at a time in this process. */
  kick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.again = true;
    this.running ??= (async () => {
      while (this.again && !this.stopped) {
        this.again = false;
        await this.pass();
      }
      this.running = undefined;
    })();
    return this.running;
  }

  /** Starts nothing more, and waits for the pass in hand. What is left is sent after the next start. */
  async stop(waitMs?: number): Promise<void> {
    this.stopped = true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.running,
      new Promise<void>(resolve => {
        timer = setTimeout(
          resolve,
          waitMs ?? this.options.stopWaitMs ?? STOP_WAIT_MS,
        );
      }),
    ]);
    clearTimeout(timer);
  }

  /** One pass. Never throws. */
  async pass(): Promise<void> {
    const deadline = Date.now() + PASS_MS;
    try {
      await this.recordApprovals();
      await this.recordFailures();
      for (const row of await this.due(['ADMINS'])) {
        if (this.stopped) return;
        await this.expand(row);
      }
      // One address after the other for its own messages (the hourly bound), several addresses at once.
      const byAddress = new Map<string, Row[]>();
      for (const row of await this.due(['REQUESTER', 'ADMIN'])) {
        const mine = byAddress.get(row.recipient);
        if (mine) mine.push(row);
        else byAddress.set(row.recipient, [row]);
      }
      const queue = [...byAddress.values()];
      const worker = async () => {
        for (let rows = queue.shift(); rows; rows = queue.shift()) {
          for (const row of rows) {
            if (
              GROUPED_EVENTS.includes(row.event_type) &&
              row.audience === 'ADMIN'
            )
              continue;
            if (this.stopped || Date.now() >= deadline) return;
            await this.deliver(row);
          }
          for (const event of GROUPED_EVENTS) {
            const same = rows.filter(
              r => r.event_type === event && r.audience === 'ADMIN',
            );
            if (same.length === 0) continue;
            if (this.stopped || Date.now() >= deadline) return;
            await this.deliverGrouped(same);
          }
        }
      };
      await Promise.all(Array.from({ length: SENDS_AT_ONCE }, worker));
    } catch (e) {
      this.options.logger.error(`notices not sent: ${logged(e)}`);
    }
  }

  private since() {
    return new Date(Date.now() - this.days * DAY_MS);
  }

  /**
   * The approved requests that are not active at once (waiting list or delayed) get `requestApproved` here, read from
   * the database: nothing is lost when a stop follows the approval or its processing. One that is active already is
   * told by the license e-mail alone (oracle: docs/wiki/Notifications.md:42-45).
   */
  private async recordApprovals() {
    const { knex } = this.options;
    const approved = await knex('license_requests as r')
      .where('r.decision', 'APPROVED')
      .whereIn('r.status', ['QUEUED', 'BUFFERED'])
      // Not the reservations a change of order carries over.
      .whereNot('r.origin', 'MIGRATION')
      // Held: nothing to announce until it is confirmed again.
      .whereNull('r.held_at')
      .where('r.decided_at', '>=', this.since())
      .whereNotExists(
        knex('notification_outbox as o')
          .where('o.event_type', 'requestApproved')
          .whereRaw('o.request_id = r.id'),
      )
      .orderBy('r.id')
      .limit(ROWS_PER_PASS)
      .select('r.id', 'r.user_email', 'r.decided_at', 'r.decision_by');
    if (approved.length === 0) return;
    const waiting = await knex('queue_entries')
      .where({ status: 'WAITING' })
      .select('id', 'user_email', 'priority', 'enqueued_at');
    const { positions } = queuePositions(
      waiting.map(w => ({
        id: Number(w.id),
        userEmail: w.user_email,
        priority: w.priority,
        enqueuedAt: new Date(w.enqueued_at),
      })),
    );
    for (const r of approved)
      await this.insert(
        knex,
        this.row(
          'requestApproved',
          'REQUESTER',
          {
            at: new Date(r.decided_at),
            actor: r.decision_by,
            queuePosition: positions.get(r.user_email),
          },
          Number(r.id),
          { recipient: r.user_email },
        ),
      );
  }

  /**
   * The requests a job ended as FAILED get their notices here, read from the database: a job ended it when it had
   * waited (waiting list or buffer) or was approved; a user who submits their own request reads the failure on screen.
   */
  private async recordFailures() {
    const { knex } = this.options;
    const failed = await knex('license_requests as r')
      .where('r.status', 'FAILED')
      .where('r.completed_at', '>=', this.since())
      .where(q =>
        q
          .whereNotNull('r.queued_at')
          .orWhereNotNull('r.buffered_at')
          .orWhere('r.decision', 'APPROVED'),
      )
      .whereNotExists(
        knex('notification_outbox as o')
          .where('o.event_type', 'requestFailed')
          .whereRaw('o.request_id = r.id'),
      )
      .orderBy('r.id')
      .limit(ROWS_PER_PASS)
      .select('r.id', 'r.user_email', 'r.created_at', 'r.failure_reason');
    for (const r of failed) {
      const id = Number(r.id);
      const at = new Date(r.created_at);
      await knex.transaction(async trx => {
        await this.insert(
          trx,
          this.row('requestFailed', 'REQUESTER', { at }, id, {
            recipient: r.user_email,
          }),
        );
        if (!this.options.events.requestFailed) return;
        await this.insert(
          trx,
          this.row(
            'requestFailed',
            'ADMINS',
            {
              at,
              requester: r.user_email,
              requestId: id,
              stage: /^(CREDENTIALS|LICENSE):/.exec(
                r.failure_reason ?? '',
              )?.[1],
            },
            id,
          ),
        );
      });
    }
  }

  private due(audiences: Array<Row['audience']>): Promise<Row[]> {
    return this.options
      .knex('notification_outbox')
      .whereIn('audience', audiences)
      .whereNull('done_at')
      .where('next_attempt_at', '<=', now())
      .where('created_at', '>=', this.since())
      .orderBy('id')
      .limit(ROWS_PER_PASS);
  }

  /** Takes the row for this attempt and dates the next one; false when another pass has it. */
  private async claim(row: Row): Promise<boolean> {
    const delay = Math.min(
      FIRST_RETRY_MS * 2 ** row.attempts,
      LONGEST_RETRY_MS,
    );
    const n = await this.options
      .knex('notification_outbox')
      .where({ id: row.id })
      .whereNull('done_at')
      .where('next_attempt_at', '<=', now())
      .update({
        attempts: row.attempts + 1,
        next_attempt_at: new Date(Date.now() + delay),
      });
    return n === 1;
  }

  private done(row: Row) {
    return this.options
      .knex('notification_outbox')
      .where({ id: row.id })
      .update({ done_at: now() });
  }

  /**
   * A retry that has nothing left to say: the escalation was decided meanwhile, or the approved request is not
   * waiting any more.
   */
  private async stale(row: Row) {
    if (row.attempts === 0) return false;
    // An approved renewal is done at once: its e-mail stays to be sent.
    if (row.event_type === 'requestApproved' && row.vars_json.renewal)
      return false;
    const current: Partial<Record<GcaEvent, string[]>> = {
      adminNewEscalation: ['PENDING_ADMIN'],
      requestApproved: ['QUEUED', 'BUFFERED'],
    };
    const statuses = current[row.event_type];
    if (!statuses) return false;
    return !(await this.options
      .knex('license_requests')
      .whereIn('id', row.vars_json.requestIds ?? [Number(row.request_id)])
      .whereIn('status', statuses)
      .first('id'));
  }

  /** One row per administrator, each address once; kept until every group was read and someone was found. */
  private async expand(row: Row) {
    if (!(await this.claim(row))) return;
    if (await this.stale(row)) {
      await this.done(row);
      return;
    }
    const { knex, roster } = this.options;
    const { emails, complete } = await roster.read();
    const vars = row.vars_json;
    // An administrator who is the requester of the failed request has the requester's e-mail already.
    const others =
      row.event_type === 'requestFailed'
        ? emails.filter(e => e !== vars.requester)
        : emails;
    for (const recipient of others)
      await this.insert(knex, {
        ...this.row(row.event_type, 'ADMIN', vars, undefined, {
          parent_id: Number(row.id),
          recipient,
        }),
        request_id: row.request_id === null ? null : Number(row.request_id),
      });
    if (emails.length === 0) roster.noRecipient(complete);
    else if (complete) await this.done(row);
  }

  /** The e-mails of one address of a grouped event: one e-mail, or later when the hourly bound is reached. */
  private async deliverGrouped(rows: Row[]) {
    const ids = rows.map(r => r.id);
    if ((await this.sentWithinHour(rows[0])) >= ALERTS_PER_HOUR) {
      await this.options
        .knex('notification_outbox')
        .whereIn('id', ids)
        .update({ next_attempt_at: new Date(Date.now() + FIRST_RETRY_MS) });
      return;
    }
    const [first, ...others] = rows;
    if (others.length === 0) {
      await this.deliver(first);
      return;
    }
    const holders = rows.flatMap(
      r =>
        r.vars_json.holders ?? [
          r.vars_json.recordedAccess
            ? `${
                r.vars_json.requester
              } (license already given at Google, recorded without the group access; ${
                RECORDED_ACCESS[r.vars_json.recordedAccess]
              })`
            : r.vars_json.requester!,
        ],
    );
    const sent = await this.deliver({
      ...first,
      request_id: null,
      vars_json: { ...first.vars_json, holders },
    });
    if (sent) for (const row of others) await this.done(row);
  }

  private async sentWithinHour(row: Row): Promise<number> {
    const count = await this.options
      .knex('notifications')
      .where({
        recipient: row.recipient,
        event_type: row.event_type,
        status: 'SENT',
      })
      .where('created_at', '>', new Date(Date.now() - HOUR_MS))
      .count({ n: '*' })
      .first();
    return Number(count?.n ?? 0);
  }

  /** Whether the row is done: nothing is to be sent for it anymore. */
  private async deliver(row: Row): Promise<boolean> {
    try {
      if (!(await this.claim(row))) return false;
      if (await this.stale(row)) {
        await this.done(row);
        return true;
      }
      if (row.audience === 'ADMIN') {
        if (row.attempts > 0) {
          // Removed from the groups since: not tried again.
          const { emails, complete } = await this.options.roster.read({
            fresh: true,
          });
          if (complete && !emails.includes(row.recipient)) {
            await this.done(row);
            return true;
          }
        }
      }
      let done = false;
      const sending = this.send(row)
        .then(finished => {
          done = finished;
        })
        .catch(e =>
          this.options.logger.error(
            `${row.event_type}: not sent, ${logged(e)}`,
          ),
        );
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        sending,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, this.options.sendWaitMs ?? SEND_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      return done;
    } catch (e) {
      this.options.logger.error(`${row.event_type}: not sent, ${logged(e)}`);
      return false;
    }
  }

  private async send(row: Row): Promise<boolean> {
    const vars = row.vars_json;
    const admin = row.audience === 'ADMIN';
    const sent = admin ? await this.sentWithinHour(row) : 0;
    const status = await this.options.notifier.notify(
      row.event_type,
      {
        ...vars,
        at: new Date(vars.at),
        expiresAt: vars.expiresAt && new Date(vars.expiresAt),
        licenseEndedAt: vars.licenseEndedAt && new Date(vars.licenseEndedAt),
        decideBy: vars.decideBy && new Date(vars.decideBy),
        email: row.recipient,
        toAdmin: admin,
        lastAlert: admin && sent === ALERTS_PER_HOUR - 1,
      },
      row.request_id === null ? undefined : Number(row.request_id),
      sent >= ALERTS_PER_HOUR
        ? `${ALERTS_PER_HOUR} alerts of this kind already sent within an hour`
        : undefined,
    );
    if (admin && row.event_type === 'adminNewEscalation')
      await this.noteAlert(row, status, sent >= ALERTS_PER_HOUR);
    if (RETRIED.includes(status)) return false;
    await this.done(row);
    return true;
  }
}
