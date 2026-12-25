/**
 * Removal of licenses (Google unassign, credentials revocation, end of the database record), shared by the purge,
 * the admin removals and the directory recheck.
 *
 * Behavioural oracle (ADR 0003): internal/service/admin.go:346-418 at 1cb8855. Google is removed first, by order and
 * in chunks of 100; only the licenses Google released are ended in the database, so a refused or shadow-skipped
 * removal leaves the license active and the next run tries again. A license that an order switch moved meanwhile is
 * released on its new order too before its record ends. The credentials revocation is best effort.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { EndReason } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { GcaCredentialsProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import type { CallOrigin, ProcurementClient } from '../procurement/client';
import { lockPool } from './pool';
import { auditIn, guardedShadowWrite } from './writes';

// oracle: internal/service/admin.go:21
export const UNASSIGN_CHUNK = 100;
const ORDER_FOLLOWS = 3;
const MOVED = 'the license order changed while Google was asked';

export interface RemovableLicense {
  id: number;
  userEmail: string;
  subscriptionId: string;
}

export interface RemovalResult {
  removed: RemovableLicense[];
  failed: Array<{ license: RemovableLicense; error: string }>;
  shadowSkipped: RemovableLicense[];
}

export class LicenseRemoval {
  private readonly now: () => Date;

  constructor(
    private readonly options: {
      knex: Knex;
      procurement: ProcurementClient;
      credentials: GcaCredentialsProvider;
      audit: AuditLog;
      logger: LoggerService;
      shadowMode: boolean;
      now?: () => Date;
    },
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /** Whether removals are only audited (shadow mode): the purge reports from it, it has no setting of its own. */
  get shadowMode(): boolean {
    return this.options.shadowMode;
  }

  async remove(
    licenses: RemovableLicense[],
    reason: EndReason,
    actor: string,
    origin: CallOrigin,
  ): Promise<RemovalResult> {
    const { knex } = this.options;
    const result: RemovalResult = {
      removed: [],
      failed: [],
      shadowSkipped: [],
    };
    await this.unassign(licenses, result, reason, actor, origin);
    // An order switch may have moved a license while Google was asked (issue #140): its seat is now on the new order,
    // which is asked too. Bounded: an order does not change that often.
    for (let i = 0; i < ORDER_FOLLOWS; i++) {
      const moved = await this.movedSince(result.removed);
      if (moved.length === 0) break;
      const left = new Set(moved.map(l => l.id));
      result.removed = result.removed.filter(l => !left.has(l.id));
      await this.unassign(moved, result, reason, actor, origin);
    }
    if (result.removed.length > 0) {
      const endedAt = this.now();
      // The end of the assignments and their audit rows commit together (defect class 2).
      await knex.transaction(async trx => {
        await lockPool(trx);
        // Moved since the last look: kept, the next removal asks its order.
        const moved = new Set(
          (await this.movedSince(result.removed, trx)).map(l => l.id),
        );
        for (const license of result.removed)
          if (moved.has(license.id))
            result.failed.push({ license, error: MOVED });
        result.removed = result.removed.filter(l => !moved.has(l.id));
        await trx('license_assignments')
          .whereIn(
            'id',
            result.removed.map(l => l.id),
          )
          .whereNull('ended_at')
          .update({ ended_at: endedAt, end_reason: reason, ended_by: actor });
        const trxAudit = auditIn(trx);
        for (const l of result.removed) {
          await trxAudit.append({
            actor,
            action: 'license.remove',
            target: l.userEmail,
            reason,
            dryRun: false,
            details: { assignmentId: l.id, subscription: l.subscriptionId },
          });
        }
      });
      // After the record ended: a license kept by the check above keeps its access.
      for (const l of result.removed) {
        if (!(await this.holdsAgain(l.userEmail)))
          await this.revoke(l.userEmail, actor);
      }
    }
    return result;
  }

  /** Whether the person has a license again since theirs ended, or a fulfilment is about to give them one. */
  private async holdsAgain(email: string): Promise<boolean> {
    const { knex } = this.options;
    const license = await knex('license_assignments')
      .where({ user_email: email })
      .whereNull('ended_at')
      .first('id');
    if (license) return true;
    return !!(await knex('license_requests')
      .where({ user_email: email })
      .where('processing_until', '>', this.now())
      .first('id'));
  }

  /** The licenses still active on another order than the one given, with that order. */
  private async movedSince(
    licenses: RemovableLicense[],
    db: Knex = this.options.knex,
  ): Promise<RemovableLicense[]> {
    if (licenses.length === 0) return [];
    const rows: { id: string | number; subscription_id: string }[] = await db(
      'license_assignments',
    )
      .whereIn(
        'id',
        licenses.map(l => l.id),
      )
      .whereNull('ended_at')
      .select('id', 'subscription_id');
    const now = new Map(rows.map(r => [Number(r.id), r.subscription_id]));
    return licenses
      .filter(l => (now.get(l.id) ?? l.subscriptionId) !== l.subscriptionId)
      .map(l => ({ ...l, subscriptionId: now.get(l.id)! }));
  }

  /** Asks Google to release the seats, by order and in chunks, and records the answers in `result`. */
  private async unassign(
    licenses: RemovableLicense[],
    result: RemovalResult,
    reason: EndReason,
    actor: string,
    origin: CallOrigin,
  ) {
    const { procurement, logger, audit, shadowMode } = this.options;
    const bySubscription = new Map<string, RemovableLicense[]>();
    for (const l of licenses) {
      const list = bySubscription.get(l.subscriptionId) ?? [];
      list.push(l);
      bySubscription.set(l.subscriptionId, list);
    }
    for (const [subscription, list] of bySubscription) {
      for (let i = 0; i < list.length; i += UNASSIGN_CHUNK) {
        const chunk = list.slice(i, i + UNASSIGN_CHUNK);
        const emails = chunk.map(l => l.userEmail);
        try {
          const r = await guardedShadowWrite({
            shadowMode,
            logger,
            audit,
            action: 'license.unassign',
            target: subscription,
            actor,
            reason,
            details: { users: emails.length },
            write: () => procurement.unassign(subscription, emails, origin),
          });
          if (r.executed) result.removed.push(...chunk);
          else result.shadowSkipped.push(...chunk);
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          logger.warn(
            `license removal refused by Google for ${chunk.length} user(s): ${error}`,
          );
          for (const license of chunk) result.failed.push({ license, error });
        }
      }
    }
  }

  /** Best effort: a failure is logged (and visible in the credentials provider's telemetry), never fatal. */
  private async revoke(email: string, actor: string) {
    const { credentials, logger, audit, shadowMode } = this.options;
    try {
      await guardedShadowWrite({
        shadowMode,
        logger,
        audit,
        action: 'credentials.revoke',
        target: email,
        actor,
        write: () => credentials.revokeAccess(email),
      });
    } catch (e) {
      logger.warn(
        `credentials revocation failed for a removed license: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }
}
