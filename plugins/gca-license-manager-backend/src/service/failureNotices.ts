/**
 * Tells the requester and the administrators that a request a job ended as FAILED (issue #43,
 * docs/DECISIONS.md › notifications.request-failed; the oracle only logs: internal/service/jobs.go:69-104 at 1cb8855).
 *
 * Read from the database after the `queue` and `buffer-retry` jobs, so that a mail server down at that moment, or a
 * stop between the failure and the e-mail, loses nothing: the journal says who was told; a FAILED or UNREACHABLE
 * delivery is tried again for `FAILURE_NOTICE_DAYS`. A job ended it when it had waited (waiting list or buffer) or was
 * approved; a user who submits their own request reads the failure on screen.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import { withAdvisoryLock } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import { AdminAlerts, logged } from './adminAlerts';
import type { Notifier } from './notifier';

export const FAILURE_NOTICE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A delivery to try again; any other journal status is final. */
const RETRIED = ['FAILED', 'UNREACHABLE'];

export class FailureNotices {
  constructor(
    private readonly options: {
      knex: Knex;
      notifier: Pick<Notifier, 'notify'>;
      adminAlerts: Pick<AdminAlerts, 'alert' | 'recipients'>;
      /** `notifications.events.requestFailed`. */
      enabled: boolean;
      /** Days the journal is kept: nothing older is looked at, or it would be sent again once its rows are deleted. */
      retentionDays: number;
      logger: LoggerService;
      now?: () => Date;
    },
  ) {}

  /** Sends what is not sent yet; one process at a time. Never throws: a notice must not fail its job. */
  async send(): Promise<void> {
    const { knex, logger } = this.options;
    try {
      await withAdvisoryLock(knex, 'failure-notices', () => this.sendAll(), {
        pluginId: 'gca-license-manager',
      });
    } catch (e) {
      logger.error(`failed requests not notified: ${logged(e)}`);
    }
  }

  private async sendAll() {
    const { knex, retentionDays } = this.options;
    const now = this.options.now?.() ?? new Date();
    const days = Math.min(FAILURE_NOTICE_DAYS, retentionDays);
    const failed = await knex('license_requests')
      .where({ status: 'FAILED' })
      .where('completed_at', '>=', new Date(now.getTime() - days * DAY_MS))
      .where(q =>
        q
          .whereNotNull('queued_at')
          .orWhereNotNull('buffered_at')
          .orWhere({ decision: 'APPROVED' }),
      )
      .orderBy('id')
      .select('id', 'user_email', 'created_at', 'failure_reason');
    for (const r of failed) await this.sendOne(r);
  }

  private async sendOne(r: {
    id: string | number;
    user_email: string;
    created_at: Date;
    failure_reason: string | null;
  }) {
    const { knex, notifier, adminAlerts, enabled } = this.options;
    const id = Number(r.id);
    const rows: Array<{ recipient: string; status: string }> = await knex(
      'notifications',
    )
      .where({ event_type: 'requestFailed', request_id: id })
      .select('recipient', 'status');
    const told = new Set(
      rows.filter(n => !RETRIED.includes(n.status)).map(n => n.recipient),
    );
    const at = new Date(r.created_at);
    if (!told.has(r.user_email))
      await notifier.notify('requestFailed', { email: r.user_email, at }, id);
    if (!enabled) return;
    const vars = {
      at,
      requester: r.user_email,
      requestId: id,
      stage: /^(CREDENTIALS|LICENSE):/.exec(r.failure_reason ?? '')?.[1],
    };
    const tried = new Set(
      rows.map(n => n.recipient).filter(a => a !== r.user_email),
    );
    if (tried.size > 0) {
      const again = [...tried].filter(a => !told.has(a));
      if (again.length > 0)
        await adminAlerts.alert('requestFailed', vars, id, again);
      return;
    }
    // An administrator who is the requester has the requester's e-mail already.
    const admins = await adminAlerts.recipients();
    const others = admins.filter(a => a !== r.user_email);
    if (admins.length === 0 || others.length > 0)
      await adminAlerts.alert(
        'requestFailed',
        vars,
        id,
        others.length > 0 ? others : undefined,
      );
  }
}
