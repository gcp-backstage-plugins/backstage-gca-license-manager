/**
 * Notification engine (spec §8.5, issue #25): renders the templates of `-common`, sends through the adopter's provider
 * (extension point) or gcp-core's, and journals every attempt in `notifications` (SENT, FAILED, DISABLED,
 * SHADOW_SKIPPED, also for a gcp-core `skipped` answer, its reason in `error`). A delivery failure never rolls back the
 * business action (oracle: internal/service/notify.go:132-167 at 1cb8855). In shadow mode nothing is sent (spec §7.4:
 * no outbound e-mail) and the journal says so.
 *
 * UNREACHABLE (issue #51, docs/DECISIONS.md › notifications.unreachable-recipient): in live mode, gcp-core answered
 * `skipped` with reason `no-recipient` (no address passed its e-mail check, no catalog user). It is not counted as told
 * (the purge tries the notice again), and the administrators are alerted (audit row `notification.unreachable` and a
 * warning) once per streak of a recipient and event: the journal row says when the alert is stored, and the next
 * attempt alerts again while it is not (an audit failure never loses the alert). Any other reason, or none (an older
 * gcp-core), stays SHADOW_SKIPPED.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  GcaEvent,
  NotificationVars,
  renderNotification,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { GcaNotificationProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import type {
  AuditLog,
  NotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import { logged } from './logged';

export type NotificationStatus =
  | 'SENT'
  | 'FAILED'
  | 'DISABLED'
  | 'SHADOW_SKIPPED'
  | 'UNREACHABLE';

/** Suffix of the `error` of an UNREACHABLE row once the administrators were alerted for its streak. */
const ALERTED = '; administrators alerted';

/** Actor of the administrator alert for an unreachable recipient. */
export const NOTIFIER_ACTOR = 'system:notifier';

/**
 * Answer of a provider that sent nothing (gcp-core `skipped`): not a delivery, not a failure. `unreachable`: live,
 * but nobody could be reached (gcp-core reason `no-recipient`).
 */
export type SendSkipped = { skipped: string; unreachable?: boolean };

/**
 * A delivery failure: `failed` is the provider's text, for the journal only (it may quote the address, which that row
 * already holds); `kind` is what may be logged.
 */
export type SendFailed = { failed: string; kind: string };

/**
 * One send function for both provider shapes: resolves `undefined` when sent, `{ skipped }` when the provider sent
 * nothing on purpose (gcp-core shadow mode, log mode, no reachable recipient), else the failure.
 */
export type SendFn = (msg: {
  event: GcaEvent;
  to: string;
  subject: string;
  text: string;
}) => Promise<SendFailed | SendSkipped | undefined>;

const thrown = (e: unknown): SendFailed => ({
  failed: e instanceof Error ? e.message : String(e),
  kind: logged(e),
});

export function sendThroughExtension(p: GcaNotificationProvider): SendFn {
  return async m => {
    try {
      await p.send({
        event: m.event,
        to: [m.to],
        subject: m.subject,
        text: m.text,
      });
      return undefined;
    } catch (e) {
      return thrown(e);
    }
  };
}

export function sendThroughGcpCore(p: NotificationProvider): SendFn {
  return async m => {
    try {
      const r = await p.send({
        to: [m.to],
        subject: m.subject,
        text: m.text,
        topic: `gca.${m.event}`,
      });
      if (r.status === 'failed')
        return {
          failed: r.error ?? 'delivery failed',
          kind: `refused by the notification provider ${r.provider}`,
        };
      if (r.status === 'skipped' && r.reason === 'no-recipient')
        return {
          skipped: `no reachable recipient (notification provider ${r.provider})`,
          unreachable: true,
        };
      // `shadow`, `log-only`, an unknown reason or none (gcp-core before #44): sent nothing on purpose.
      if (r.status === 'skipped')
        return {
          skipped: `skipped by the notification provider ${r.provider}`,
        };
      return undefined;
    } catch (e) {
      return thrown(e);
    }
  };
}

const MAX_ERROR = 500;

export class Notifier {
  constructor(
    private readonly options: {
      knex: Knex;
      send: SendFn;
      logger: LoggerService;
      shadowMode: boolean;
      events: Record<GcaEvent, boolean>;
      links: { userGuide: string; adminGuide?: string };
      /** Clock of the journal rows (the purge reads them back to send each reminder once). */
      now?: () => Date;
      /** Where the administrator alert for an unreachable recipient goes; without it, only the warning. */
      audit?: Pick<AuditLog, 'append'>;
    },
  ) {}

  async notify(
    event: GcaEvent,
    vars: NotificationVars,
    requestId?: number,
    /** Why this notification is deliberately not sent (rate bound): journalled like any other skip. */
    held?: string,
  ): Promise<NotificationStatus> {
    const { knex, logger } = this.options;
    const { subject, text } = renderNotification(
      event,
      vars,
      this.options.links,
    );
    let status: NotificationStatus;
    let error: string | undefined;
    if (!this.options.events[event]) status = 'DISABLED';
    else if (this.options.shadowMode) status = 'SHADOW_SKIPPED';
    else if (held) {
      status = 'SHADOW_SKIPPED';
      error = `not sent: ${held}`;
      logger.warn(`notification ${event} ${error}`);
    } else {
      const r = await this.options.send({
        event,
        to: vars.email,
        subject,
        text,
      });
      if (r && 'skipped' in r && r.unreachable) {
        // Live, but nobody to tell: its own status, not counted as told (the purge tries again), admins alerted.
        status = 'UNREACHABLE';
        error = `not delivered: ${r.skipped}`;
        if (await this.alertUnreachable(event, vars.email, error))
          error += ALERTED;
      } else if (r && 'skipped' in r) {
        // Nothing left on purpose: journalled like shadow mode (told once, never retried), with the reason.
        status = 'SHADOW_SKIPPED';
        error = `not sent: ${r.skipped}`;
        logger.info(`notification ${event} ${error}`);
      } else {
        error = r?.failed;
        status = r ? 'FAILED' : 'SENT';
        if (r)
          logger.warn(
            `notification ${event} not delivered${
              requestId === undefined ? '' : ` (request ${requestId})`
            }: ${r.kind}`,
          );
      }
    }
    try {
      await knex('notifications').insert({
        ...(this.options.now ? { created_at: this.options.now() } : {}),
        event_type: event,
        recipient: vars.email,
        subject,
        body_text: status === 'DISABLED' ? '' : text,
        status,
        error: error?.slice(0, MAX_ERROR) ?? null,
        request_id: requestId ?? null,
      });
    } catch (e) {
      logger.error(`notification journal not written: ${logged(e)}`);
    }
    return status;
  }

  /**
   * Administrator alert (decision notifications.unreachable-recipient): once per streak. The last journal row of this
   * recipient and event says whether the streak was already alerted; if the audit row could not be stored, it was not,
   * and this attempt tries again. Returns whether the streak is alerted. Never throws: a notice must not fail its
   * business action.
   */
  private async alertUnreachable(
    event: GcaEvent,
    email: string,
    error: string,
  ): Promise<boolean> {
    const { knex, logger, audit } = this.options;
    try {
      const last = await knex('notifications')
        .where({ recipient: email, event_type: event })
        .orderBy('id', 'desc')
        .first('status', 'error');
      if (last?.status === 'UNREACHABLE' && last.error?.endsWith(ALERTED)) {
        logger.info(`notification ${event} ${error} (already reported)`);
        return true;
      }
      logger.warn(`notification ${event} ${error}`);
      await audit?.append({
        actor: NOTIFIER_ACTOR,
        action: 'notification.unreachable',
        target: email,
        dryRun: false,
        details: { event, error },
      });
      return true;
    } catch (e) {
      logger.error(
        `notification ${event}: unreachable recipient alert not audited: ${logged(
          e,
        )}`,
      );
      return false;
    }
  }
}
