/**
 * `purge` job (spec §7.4, hourly): removes the licenses whose duration elapsed (EXPIRED) and those without usage for
 * `policy.unusedDays` (UNUSED, never an admin reservation). The dates come from the database only; Google (and the
 * optional usage provider) only give the last usage. Freed seats serve the queue.
 *
 * Reading Google takes time: right before a removal the licenses are read again, under the pool lock, and only those
 * still due for the same reason go (a renewal, an approval, a reservation or an order switch may have happened).
 *
 * Behavioural oracle (ADR 0003): internal/service/purge.go:22-98 at 1cb8855.
 *
 * Notices (spec §7.4, issue #25; the oracle sends none): the removed users are told why, and the licenses kept get
 * the expiry reminders and the idle warning (engines `expiryReminderDue`, `idleWarningDue`). Each notice is sent
 * once: the last one comes from the notifications journal (SENT, SHADOW_SKIPPED or DISABLED; a FAILED delivery, or
 * an UNREACHABLE one in live mode with nobody to reach, is tried again at the next run; the removal keeps its schedule
 * either way, decision notifications.unreachable-recipient, and the run counts the notices left `unreachable`). That journal is purged after `retention.notificationsDays`: it must outlast the
 * largest reminder window, else a reminder is sent again (documented in config.d.ts and the example configuration).
 * A renewal that keeps the license inside the window of the reminder already sent does not repeat it (issue #49; the
 * renewals come from the `license.renew` audit rows, and from the `request.approve` ones of an approved renewal).
 *
 * Leaving shadow mode: a warning or reminder that shadow mode skipped does not count as told, and an idle removal
 * whose holder was only warned in shadow mode waits the whole delay of a warning sent live.
 *
 * Shadow mode: a removal stays due at every run; it is reported (notice journalled SHADOW_SKIPPED, `license.unassign`
 * audited dry-run) once per license and reason, then only counted in `shadowSkipped`.
 */
import {
  DAY_MS,
  expiryReminderDue,
  idleWarningDue,
  lastActivity,
  LicenseRenewal,
  PurgeLicense,
  purgeReason,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { GcaUsageProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import { Knex } from 'knex';
import type { ProcurementClient } from '../procurement/client';
import type { Notifier } from '../service/notifier';
import { inPool } from '../service/pool';
import type { LicenseRemoval, RemovableLicense } from '../service/removal';
import { AUDIT_TABLE } from '../service/writes';
import type { JobFn } from './runner';

export const PURGE_ACTOR = 'system:purge';

export interface PurgeNotices {
  notifier: Pick<Notifier, 'notify'>;
  /** `policy.idleWarningDays` (0 switches the warning off). */
  idleWarningDays: number;
  /** `policy.expiryReminderDays` (empty switches the reminders off). */
  expiryReminderDays: number[];
}

type NoticeEvent = 'expiryReminder' | 'idleWarning';

/**
 * A journal row written because the plugin was in shadow mode: nothing left, and nobody chose that (a provider that
 * sends nothing on purpose leaves its reason in `error`).
 */
const SKIPPED_BY_SHADOW = (r: { status: string; error: string | null }) =>
  r.status === 'SHADOW_SKIPPED' && r.error === null;

/**
 * Last notice of each kind journalled per recipient; a FAILED or UNREACHABLE notice does not count as told, nor, live,
 * one that shadow mode skipped.
 */
async function lastNotices(
  knex: Knex,
  shadowMode: boolean,
): Promise<Map<string, Partial<Record<NoticeEvent, Date>>>> {
  const rows: { recipient: string; event_type: NoticeEvent; last: Date }[] =
    await knex('notifications')
      .whereIn('event_type', ['expiryReminder', 'idleWarning'])
      .whereIn('status', ['SENT', 'SHADOW_SKIPPED', 'DISABLED'])
      .modify(q => {
        if (!shadowMode)
          q.whereNot(k =>
            k.where({ status: 'SHADOW_SKIPPED' }).whereNull('error'),
          );
      })
      .groupBy('recipient', 'event_type')
      .select('recipient', 'event_type', knex.raw('max(created_at) as last'));
  const out = new Map<string, Partial<Record<NoticeEvent, Date>>>();
  for (const r of rows) {
    out.set(r.recipient, {
      ...out.get(r.recipient),
      [r.event_type]: new Date(r.last),
    });
  }
  return out;
}

/**
 * Renewals of the given assignments made since `since` (issue #49), from the audit rows appended with an extension:
 * `license.renew` (`RequestService.renew`) and, for an approved renewal, the `renewal` of `request.approve`
 * (`ApprovalsService`). A renewal that keeps the license inside the window of the
 * reminder already sent does not open it again. Only the renewals after a reminder matter, so `since` is the oldest
 * last reminder of these licenses; it bounds the scan of the audit log (append-only, never purged) through its
 * `occurred_at` index.
 */
async function renewals(
  knex: Knex,
  assignmentIds: number[],
  since: Date,
): Promise<Map<number, LicenseRenewal[]>> {
  const out = new Map<number, LicenseRenewal[]>();
  if (assignmentIds.length === 0) return out;
  type Moved = { assignmentId?: unknown; from?: unknown; to?: unknown };
  const rows: {
    occurred_at: Date;
    details_json: Moved & { renewal?: Moved };
  }[] = await knex(AUDIT_TABLE)
    .whereIn('action', ['license.renew', 'request.approve'])
    .where({ dry_run: false })
    .where('occurred_at', '>', since)
    .whereRaw(
      `coalesce(details_json->'renewal', details_json)->>'assignmentId' = ANY(?)`,
      [assignmentIds.map(String)],
    )
    .select('occurred_at', 'details_json');
  for (const r of rows) {
    const { assignmentId, from, to } =
      r.details_json?.renewal ?? r.details_json ?? {};
    if (typeof from !== 'string' || typeof to !== 'string') continue;
    const id = Number(assignmentId);
    const renewal = {
      at: new Date(r.occurred_at),
      from: new Date(from),
      to: new Date(to),
    };
    if ([renewal.from, renewal.to].some(d => Number.isNaN(d.getTime())))
      continue;
    out.set(id, [...(out.get(id) ?? []), renewal]);
  }
  return out;
}

/** What the removal rules read of a license. */
const LICENSE_COLUMNS = [
  'id',
  'user_email',
  'subscription_id',
  'assigned_at',
  'expires_at',
  'migrated_at',
  'last_usage_at',
  'admin_reserved',
];

const REMOVAL_EVENTS = {
  EXPIRED: 'removedExpired',
  UNUSED: 'removedUnused',
} as const;

/** Last removal notice journalled per event and recipient (`<event> <email>` → epoch ms), whatever its status. */
async function lastRemovalNotices(
  knex: Knex,
  emails: string[],
): Promise<Map<string, number>> {
  if (emails.length === 0) return new Map();
  const rows: { recipient: string; event_type: string; last: Date }[] =
    await knex('notifications')
      .whereIn('event_type', Object.values(REMOVAL_EVENTS))
      .whereIn('recipient', emails)
      .groupBy('recipient', 'event_type')
      .select('recipient', 'event_type', knex.raw('max(created_at) as last'));
  return new Map(
    rows.map(r => [
      `${r.event_type} ${r.recipient}`,
      new Date(r.last).getTime(),
    ]),
  );
}

export function createPurgeJob(opts: {
  knex: Knex;
  procurement: ProcurementClient;
  removal: LicenseRemoval;
  /** Replaces the waiting renewals of the licenses just ended; says whose (decision renewal.ended-license). */
  replaceRenewals?: (emails: string[]) => Promise<Set<string>>;
  unusedDays: number;
  /** Share of the active licenses one run may reclaim for inactivity (`policy.reclaimMaxShare`). */
  reclaimMaxShare?: number;
  usageProvider?: GcaUsageProvider;
  now?: () => Date;
  onSeatsFreed?: () => void;
  /** Without it the job sends no notice. */
  notices?: PurgeNotices;
}): JobFn {
  const now = opts.now ?? (() => new Date());

  const running = (id: number) =>
    opts
      .knex('license_assignments')
      .where({ id })
      .whereNull('ended_at')
      .first('expires_at');
  async function stillEndsOn(id: number, expiresAt: Date): Promise<boolean> {
    const a = await running(id);
    return !!a && new Date(a.expires_at).getTime() === expiresAt.getTime();
  }

  /**
   * Live, the holders only "warned" of an idle removal in shadow mode, each with the first warning attempted live
   * since. Their removal waits the whole delay of a warning (`unusedDays - idleWarningDays`) from that one.
   */
  async function shadowWarned(
    licenses: { email: string; activity: Date }[],
  ): Promise<Map<string, Date | undefined>> {
    const out = new Map<string, Date | undefined>();
    const idleWarningDays = opts.notices?.idleWarningDays ?? 0;
    if (opts.removal.shadowMode || licenses.length === 0) return out;
    if (idleWarningDays <= 0 || idleWarningDays >= opts.unusedDays) return out;
    const rows: {
      recipient: string;
      event_type: string;
      status: string;
      error: string | null;
      created_at: Date;
    }[] = await opts
      .knex('notifications')
      .whereIn('event_type', ['idleWarning', 'removedUnused'])
      .whereIn(
        'recipient',
        licenses.map(l => l.email),
      )
      .orderBy('created_at')
      .select('recipient', 'event_type', 'status', 'error', 'created_at');
    for (const { email, activity } of licenses) {
      const mine = rows.filter(
        r => r.recipient === email && new Date(r.created_at) >= activity,
      );
      if (!mine.some(SKIPPED_BY_SHADOW)) continue;
      const live = mine.find(
        r => r.event_type === 'idleWarning' && !SKIPPED_BY_SHADOW(r),
      );
      out.set(email, live && new Date(live.created_at));
    }
    return out;
  }
  /** How long before a removal its warning leaves. */
  const warningDelay = (notices: PurgeNotices) =>
    (opts.unusedDays - notices.idleWarningDays) * DAY_MS;

  async function sendNotices(
    notices: PurgeNotices,
    kept: {
      id: number;
      email: string;
      license: PurgeLicense;
      activity: Date;
    }[],
    at: Date,
  ) {
    const last = await lastNotices(opts.knex, opts.removal.shadowMode);
    const inShadow = await shadowWarned(kept);
    let oldestReminder = Infinity;
    const reminded: number[] = [];
    for (const k of kept) {
      const sent = last.get(k.email)?.expiryReminder;
      if (!sent) continue;
      reminded.push(k.id);
      oldestReminder = Math.min(oldestReminder, sent.getTime());
    }
    const renewed =
      notices.expiryReminderDays.length > 0 && reminded.length > 0
        ? await renewals(opts.knex, reminded, new Date(oldestReminder))
        : new Map<number, LicenseRenewal[]>();
    let reminders = 0;
    let idleWarnings = 0;
    let unreachable = 0;
    for (const k of kept) {
      const reminder = expiryReminderDue(
        k.license.expiresAt,
        at,
        notices.expiryReminderDays,
        last.get(k.email)?.expiryReminder ?? null,
        k.license.assignedAt,
        renewed.get(k.id) ?? [],
      );
      // The licenses were read before Google was: a renewal or a removal made since leaves this reminder untrue. The
      // next run tells what is left to tell.
      if (reminder && (await stillEndsOn(k.id, k.license.expiresAt))) {
        const status = await notices.notifier.notify('expiryReminder', {
          email: k.email,
          at,
          expiresAt: k.license.expiresAt,
          daysLeft: reminder.daysLeft,
        });
        reminders++;
        if (status === 'UNREACHABLE') unreachable++;
      }
      const warning = idleWarningDue(
        {
          lastActivity: k.activity,
          idleWarningDays: notices.idleWarningDays,
          unusedDays: opts.unusedDays,
          adminReserved: k.license.adminReserved,
          lastWarnedAt: last.get(k.email)?.idleWarning ?? null,
        },
        at,
      );
      // Ended while Google was read: nothing left to warn about.
      if (warning && (await running(k.id))) {
        const status = await notices.notifier.notify('idleWarning', {
          email: k.email,
          at,
          // Only "warned" in shadow mode so far: the whole delay, from this warning.
          idleRemovalAt: inShadow.has(k.email)
            ? new Date(
                Math.max(
                  warning.removalAt.getTime(),
                  at.getTime() + warningDelay(notices),
                ),
              )
            : warning.removalAt,
        });
        idleWarnings++;
        if (status === 'UNREACHABLE') unreachable++;
      }
    }
    return { reminders, idleWarnings, unreachable };
  }

  return async () => {
    const { knex } = opts;
    const current = await knex('subscriptions')
      .where({ is_current: true })
      .first('id');
    if (!current) return { skipped: 'no current subscription' };
    const active = await knex('license_assignments')
      .whereNull('ended_at')
      .orderBy('id')
      .select(LICENSE_COLUMNS);
    // Usage counts on the current order and on the order of each record (a record can still be on the previous one,
    // issue #46). An order other than the current one that cannot be read proves no inactivity.
    const usage = new Map<string, Date>();
    const unread = new Set<string>();
    const orders = new Set<string>([
      current.id,
      ...active.map(a => a.subscription_id),
    ]);
    for (const order of orders) {
      try {
        for (const u of await opts.procurement.enumerateLicensedUsers(
          order,
          'JOB',
        ))
          if (
            u.recentUsageTime &&
            u.recentUsageTime > (usage.get(u.email) ?? new Date(0))
          )
            usage.set(u.email, u.recentUsageTime);
      } catch (e) {
        if (order === current.id) throw e;
        unread.add(order);
      }
    }
    const providerUsage = opts.usageProvider
      ? await opts.usageProvider.getLastUsageByUser(
          active.map(a => a.user_email),
        )
      : new Map<string, Date>();
    const at = now();
    const due: Record<'EXPIRED' | 'UNUSED', RemovableLicense[]> = {
      EXPIRED: [],
      UNUSED: [],
    };
    const kept: {
      id: number;
      email: string;
      license: PurgeLicense;
      activity: Date;
    }[] = [];
    /** The rules applied to one row of the database, with the usage read above. */
    const judge = (a: any) => {
      const license: PurgeLicense = {
        assignedAt: new Date(a.assigned_at),
        expiresAt: new Date(a.expires_at),
        migratedAt: a.migrated_at ? new Date(a.migrated_at) : null,
        lastUsageAt: a.last_usage_at ? new Date(a.last_usage_at) : null,
        adminReserved: a.admin_reserved,
      };
      const reason = purgeReason(
        license,
        usage.get(a.user_email),
        at,
        opts.unusedDays * DAY_MS,
        providerUsage.get(a.user_email),
      );
      // Inactivity cannot be told on an order that was not read.
      const unknown = reason === 'UNUSED' && unread.has(a.subscription_id);
      return { license, reason: unknown ? null : reason, unknown };
    };
    const judged = new Map<number, PurgeLicense>();
    for (const a of active) {
      const { license, reason, unknown } = judge(a);
      judged.set(Number(a.id), license);
      if (unknown) continue;
      if (!reason) {
        kept.push({
          id: Number(a.id),
          email: a.user_email,
          license,
          activity: lastActivity(
            license,
            usage.get(a.user_email),
            providerUsage.get(a.user_email),
          ),
        });
      } else {
        due[reason].push({
          id: Number(a.id),
          userEmail: a.user_email,
          subscriptionId: a.subscription_id,
        });
      }
    }
    const warned = await shadowWarned(
      due.UNUSED.map(l => ({
        email: l.userEmail,
        activity: lastActivity(
          judged.get(l.id)!,
          usage.get(l.userEmail),
          providerUsage.get(l.userEmail),
        ),
      })),
    );
    const waits = new Set<string>();
    for (const [email, since] of warned) {
      const notices = opts.notices!;
      const delay = warningDelay(notices);
      if (since && at.getTime() - since.getTime() >= delay) continue;
      waits.add(email);
      if (!since)
        await notices.notifier.notify('idleWarning', {
          email,
          at,
          idleRemovalAt: new Date(at.getTime() + delay),
        });
    }
    due.UNUSED = due.UNUSED.filter(l => !waits.has(l.userEmail));
    // Defect class 1: mass inactivity is more likely an outage than a fact; above the ceiling nothing is reclaimed.
    const ceiling = Math.max(
      1,
      Math.ceil((opts.reclaimMaxShare ?? 0.25) * active.length),
    );
    let reclaimAborted: { due: number; ceiling: number } | undefined;
    if (due.UNUSED.length > ceiling) {
      reclaimAborted = { due: due.UNUSED.length, ceiling };
      due.UNUSED = [];
    }
    let failed = 0;
    let shadowSkipped = 0;
    // Review LOT-002 finding 5: in shadow mode a removal stays due at every run; it is reported (notice, audit row)
    // once per license and reason, then only counted. The journal of the removal notices is the record.
    if (opts.removal.shadowMode && opts.notices) {
      const assignedAt = new Map(
        active.map(a => [Number(a.id), new Date(a.assigned_at).getTime()]),
      );
      const reported = await lastRemovalNotices(
        knex,
        [...due.EXPIRED, ...due.UNUSED].map(l => l.userEmail),
      );
      for (const reason of ['EXPIRED', 'UNUSED'] as const) {
        const toReport: RemovableLicense[] = [];
        for (const l of due[reason]) {
          const last = reported.get(`${REMOVAL_EVENTS[reason]} ${l.userEmail}`);
          if (last !== undefined && last >= assignedAt.get(l.id)!)
            shadowSkipped++;
          else toReport.push(l);
        }
        due[reason] = toReport;
      }
    }
    const removed = { EXPIRED: 0, UNUSED: 0 };
    let unreachable = 0;
    for (const reason of ['EXPIRED', 'UNUSED'] as const) {
      if (due[reason].length === 0) continue;
      // Read again, under the pool lock so that a change in progress is committed first; released before Google.
      const fresh = await inPool(knex, async trx =>
        trx('license_assignments')
          .whereIn(
            'id',
            due[reason].map(l => l.id),
          )
          .whereNull('ended_at')
          .orderBy('id')
          .select(LICENSE_COLUMNS),
      );
      const still: RemovableLicense[] = fresh
        .filter(a => judge(a).reason === reason)
        .map(a => ({
          id: Number(a.id),
          userEmail: a.user_email,
          subscriptionId: a.subscription_id,
        }));
      if (still.length === 0) continue;
      const r = await opts.removal.remove(still, reason, PURGE_ACTOR, 'JOB');
      removed[reason] = r.removed.length;
      failed += r.failed.length;
      shadowSkipped += r.shadowSkipped.length;
      // A removal skipped by shadow mode is still told: the notifier journals it SHADOW_SKIPPED.
      const replaced =
        (await opts.replaceRenewals?.(r.removed.map(l => l.userEmail))) ??
        new Set<string>();
      for (const l of [...r.removed, ...r.shadowSkipped]) {
        // Told by the e-mail about their renewal, which says why it matters.
        if (replaced.has(l.userEmail)) continue;
        const status = await opts.notices?.notifier.notify(
          REMOVAL_EVENTS[reason],
          {
            email: l.userEmail,
            at,
            ...(reason === 'UNUSED' ? { unusedDays: opts.unusedDays } : {}),
          },
        );
        if (status === 'UNREACHABLE') unreachable++;
      }
    }
    if (removed.EXPIRED + removed.UNUSED > 0) opts.onSeatsFreed?.();
    const sent = opts.notices
      ? await sendNotices(opts.notices, kept, at)
      : { reminders: 0, idleWarnings: 0, unreachable: 0 };
    unreachable += sent.unreachable;
    return {
      expired: removed.EXPIRED,
      unused: removed.UNUSED,
      failed,
      ...(sent.reminders > 0 ? { reminders: sent.reminders } : {}),
      ...(sent.idleWarnings > 0 ? { idleWarnings: sent.idleWarnings } : {}),
      // Notices nobody could receive (live mode): not counted as told, tried again; administrators alerted.
      ...(unreachable > 0 ? { unreachable } : {}),
      // What the purge would have removed: the number to compare with the tool that still owns the removals.
      ...(opts.removal.shadowMode ? { shadowSkipped } : {}),
      // Idle, and "warned" in shadow mode only: each waits the delay of a warning really sent.
      ...(waits.size > 0 ? { heldForWarning: waits.size } : {}),
      ...(reclaimAborted ? { reclaimAborted } : {}),
    };
  };
}
