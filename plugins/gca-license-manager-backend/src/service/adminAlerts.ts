/**
 * E-mails to the administrators (issue #94). `alert` is the one way to tell them something; other parts of the plugin
 * call it with their own event.
 *
 * Recipients: the members of `roles.adminGroups` minus those of `roles.superAdminGroups` (ADR 0004 §10; oracle:
 * internal/service/notify.go:205-221 at 1cb8855). An entry is a catalog group reference or a Cloud Identity group
 * e-mail; nested groups are followed. The groups are read when an alert needs them, at most once per
 * `ROLES_CACHE_MS`, never for a page. A failed read is logged and never fails the caller.
 *
 * Bound: at most `ALERTS_PER_HOUR` e-mails of one event to one address within an hour, counted in the journal (the
 * last one says so). Alerts raised at the same instant may pass it by a few.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  GcaConfig,
  GcaEvent,
  isExternalEmail,
  NotificationVars,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { CloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { Knex } from 'knex';
import type { Notifier } from './notifier';

export const ROLES_CACHE_MS = 15 * 60 * 1000;
/** How long an incomplete read is kept: a failing groups API is not asked at every alert. */
export const ROLES_FAILURE_CACHE_MS = 60 * 1000;
export const ALERTS_PER_HOUR = 10;
const HOUR_MS = 60 * 60 * 1000;
const READ_TIMEOUT_MS = 10_000;
/** Nested groups followed below a configured group. */
const MAX_DEPTH = 5;
const SENDS_AT_ONCE = 5;

/** The fields of a catalog entity read here. */
interface RoleEntity {
  metadata: { name: string; namespace?: string };
  spec?: { profile?: unknown };
}

/** A group reference as the catalog's relations write it (`group:<namespace>/<name>`, lowercase). */
const groupRef = (name: string, namespace = 'default') =>
  `group:${namespace}/${name}`.toLowerCase();

/** The part of the catalog that reads the members of a group. */
export interface RoleCatalog {
  getEntities(request: {
    filter: Record<string, string>;
  }): Promise<{ items: RoleEntity[] }>;
}

export interface AdminAlertsOptions {
  knex: Knex;
  notifier: Pick<Notifier, 'notify'>;
  groups: Pick<CloudIdentityGroupsClient, 'listMembers'>;
  /** `gcpCore.clients.mode: simulated`: the groups client knows no real member. */
  groupsSimulated?: boolean;
  catalog?: RoleCatalog;
  roles: GcaConfig['roles'];
  events: Record<GcaEvent, boolean>;
  externalEmailSuffix: string;
  logger: LoggerService;
  now?: () => Date;
}

/** An error for the log: its class and code only, since a message may quote addresses. */
export const logged = (e: unknown) => {
  const { name, code } = (e ?? {}) as { name?: string; code?: unknown };
  return `${name ?? 'unknown error'}${code ? ` ${String(code)}` : ''}`;
};

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`no answer within ${READ_TIMEOUT_MS} ms`)),
          READ_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class AdminAlerts {
  private cache?: { until: number; emails: Promise<string[]> };

  constructor(private readonly options: AdminAlertsOptions) {}

  private time() {
    return this.options.now?.().getTime() ?? Date.now();
  }

  /** The administrators' e-mails, super admins excluded; empty when none can be read. */
  recipients(): Promise<string[]> {
    if (this.cache && this.time() < this.cache.until) return this.cache.emails;
    const cache = { until: Infinity, emails: Promise.resolve<string[]>([]) };
    cache.emails = this.read().then(({ emails, complete }) => {
      cache.until =
        this.time() + (complete ? ROLES_CACHE_MS : ROLES_FAILURE_CACHE_MS);
      return emails;
    });
    this.cache = cache;
    return cache.emails;
  }

  private async read() {
    let complete = true;
    const members = async (groups: string[]) => {
      const found = new Set<string>();
      for (const group of groups) {
        try {
          for (const email of await this.members(group)) found.add(email);
        } catch (e) {
          complete = false;
          this.options.logger.error(
            `administrator group not read: ${logged(e)}`,
          );
        }
      }
      return found;
    };
    const admins = await members(this.options.roles.adminGroups);
    const supers = await members(this.options.roles.superAdminGroups);
    return {
      emails: [...admins].filter(e => !supers.has(e)).sort(),
      complete,
    };
  }

  private async members(group: string): Promise<string[]> {
    const emails: string[] = [];
    const seen = new Set<string>();
    const catalog = /^group:/i.test(group);
    const [first, second] = group.slice(group.indexOf(':') + 1).split('/');
    let level = [group.toLowerCase()];
    if (catalog) level = [second ? groupRef(second, first) : groupRef(first)];
    for (let depth = 0; depth <= MAX_DEPTH && level.length > 0; depth++) {
      const next: string[] = [];
      for (const g of level) {
        if (seen.has(g)) continue;
        seen.add(g);
        const found = await bounded(
          catalog ? this.catalogMembers(g) : this.identityMembers(g),
        );
        emails.push(...found.emails.map(e => e.trim().toLowerCase()));
        next.push(...found.groups);
      }
      level = next;
    }
    return emails;
  }

  private async identityMembers(group: string) {
    const list = await this.options.groups.listMembers(group);
    return {
      emails: list.filter(m => m.type === 'USER').map(m => m.email),
      groups: list
        .filter(m => m.type === 'GROUP')
        .map(m => m.email.toLowerCase()),
    };
  }

  private async catalogMembers(ref: string) {
    const { catalog } = this.options;
    if (!catalog) throw new Error('no catalog to read a group reference');
    const users = await catalog.getEntities({
      filter: { kind: 'User', 'relations.memberof': ref },
    });
    const groups = await catalog.getEntities({
      filter: { kind: 'Group', 'relations.childof': ref },
    });
    return {
      emails: users.items
        .map(u => (u.spec?.profile as { email?: string } | undefined)?.email)
        .filter((e): e is string => !!e),
      groups: groups.items.map(g =>
        groupRef(g.metadata.name, g.metadata.namespace),
      ),
    };
  }

  private noRecipient(event: GcaEvent) {
    const { roles, groupsSimulated, logger } = this.options;
    let why = 'the configured groups have no member other than super admins';
    if (roles.adminGroups.length === 0)
      why = 'gcaLicenseManager.roles.adminGroups is empty';
    else if (groupsSimulated && roles.adminGroups.some(g => g.includes('@')))
      why =
        'the gcp-core groups client is simulated (gcpCore.clients.mode: google reads real groups)';
    logger.error(`${event}: no administrator to e-mail, ${why}`);
  }

  /**
   * E-mails the administrators, one message each. `requester`, when the alert is about someone. Returns whether there
   * was anyone to tell (or nothing to say: the event is off). Never throws.
   */
  async alert(
    event: GcaEvent,
    vars: Omit<NotificationVars, 'email' | 'toAdmin'>,
    requestId?: number,
    /** Only these, among the administrators or not (a retry). */
    only?: string[],
  ): Promise<boolean> {
    try {
      if (!this.options.events[event]) return true;
      const emails = only ?? (await this.recipients());
      if (emails.length === 0) {
        this.noRecipient(event);
        return false;
      }
      for (let i = 0; i < emails.length; i += SENDS_AT_ONCE) {
        await Promise.all(
          emails
            .slice(i, i + SENDS_AT_ONCE)
            .map(email =>
              this.send(event, { ...vars, email, toAdmin: true }, requestId),
            ),
        );
      }
      return true;
    } catch (e) {
      this.options.logger.error(`${event}: not sent, ${logged(e)}`);
      return false;
    }
  }

  private async send(
    event: GcaEvent,
    vars: NotificationVars,
    requestId?: number,
  ) {
    const row = await this.options
      .knex('notifications')
      .where({ recipient: vars.email, event_type: event, status: 'SENT' })
      .where('created_at', '>', new Date(this.time() - HOUR_MS))
      .count({ n: '*' })
      .first();
    const sent = Number(row?.n ?? 0);
    await this.options.notifier.notify(
      event,
      { ...vars, lastAlert: sent === ALERTS_PER_HOUR - 1 },
      requestId,
      sent >= ALERTS_PER_HOUR
        ? `${ALERTS_PER_HOUR} alerts of this kind already sent within an hour`
        : undefined,
    );
  }

  /** An escalated request waits for a decision (the fields of the oracle's e-mail). Never throws. */
  async newEscalation(requestId: number): Promise<void> {
    try {
      const r = await this.options
        .knex('license_requests')
        .where({ id: requestId })
        .first();
      if (!r) return;
      await this.alert(
        'adminNewEscalation',
        {
          at: new Date(this.time()),
          requester: r.user_email,
          external: isExternalEmail(
            r.user_email,
            this.options.externalEmailSuffix,
          ),
          checkReason: r.dir_reason ?? undefined,
          orgUnit: r.escalation_org_unit ?? undefined,
          project: r.escalation_project ?? undefined,
          reason: r.escalation_reason ?? undefined,
          comment: r.escalation_comment ?? undefined,
        },
        requestId,
      );
    } catch (e) {
      this.options.logger.error(`adminNewEscalation: not sent, ${logged(e)}`);
    }
  }
}
