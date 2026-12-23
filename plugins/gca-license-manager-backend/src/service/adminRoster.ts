/**
 * Who the administrators are (issue #94): the members of `roles.adminGroups` minus those of `roles.superAdminGroups`
 * (ADR 0004 §10; oracle: internal/service/notify.go:205-221 at 1cb8855). An entry is a catalog group reference or a
 * Cloud Identity group e-mail; nested groups are followed; addresses are compared in lower case.
 *
 * A group that cannot be read hides nobody else: what was read is used and the read is said incomplete. A super
 * administrator group that cannot be read keeps the members last read from it; never read, it excludes nobody, so that
 * an escalation does not go unseen.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { GcaConfig } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { CloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { logged } from './logged';

export const ROLES_CACHE_MS = 15 * 60 * 1000;
/** How long an incomplete read is kept, and the age from which a retry reads again. */
export const ROLES_FAILURE_CACHE_MS = 60 * 1000;
/** Without any administrator, the error is logged once per this period. */
export const NO_RECIPIENT_LOG_MS = 60 * 60 * 1000;
const READ_TIMEOUT_MS = 10_000;
/** Nested groups followed below a configured group. */
const MAX_DEPTH = 5;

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

export interface Roster {
  emails: string[];
  /** Every group was read. */
  complete: boolean;
}

export interface AdminRosterOptions {
  groups: Pick<CloudIdentityGroupsClient, 'listMembers'>;
  /** `gcpCore.clients.mode: simulated`: the groups client knows no real member. */
  groupsSimulated?: boolean;
  catalog?: RoleCatalog;
  roles: GcaConfig['roles'];
  logger: LoggerService;
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const late = new Error('no answer in time');
          late.name = 'TimeoutError';
          reject(late);
        }, READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class AdminRoster {
  private cache?: { at: number; roster: Promise<Roster> };
  private complete = true;
  private silentUntil = 0;
  /** The members last read from each super administrator group. */
  private readonly lastSupers = new Map<string, string[]>();

  constructor(private readonly options: AdminRosterOptions) {}

  /** Read at most once per period; `fresh` asks for a read no older than `ROLES_FAILURE_CACHE_MS`. */
  read(opts: { fresh?: boolean } = {}): Promise<Roster> {
    const maxAge =
      this.complete && !opts.fresh ? ROLES_CACHE_MS : ROLES_FAILURE_CACHE_MS;
    if (this.cache && Date.now() - this.cache.at < maxAge)
      return this.cache.roster;
    this.complete = true;
    const roster = this.readGroups().then(r => {
      this.complete = r.complete;
      return r;
    });
    this.cache = { at: Date.now(), roster };
    return roster;
  }

  private async readGroups(): Promise<Roster> {
    const { roles, logger } = this.options;
    let complete = true;
    const members = async (group: string, key: string) => {
      const read = await this.members(group);
      if (read.failure) {
        complete = false;
        logger.error(
          `administrator groups: an entry of gcaLicenseManager.roles.${key} was read incompletely (${read.failure})`,
        );
      }
      return read;
    };
    const admins = new Set<string>();
    for (const g of roles.adminGroups)
      for (const e of (await members(g, 'adminGroups')).emails) admins.add(e);
    const supers = new Set<string>();
    for (const g of roles.superAdminGroups) {
      const read = await members(g, 'superAdminGroups');
      if (!read.failure) this.lastSupers.set(g, read.emails);
      else for (const e of this.lastSupers.get(g) ?? []) supers.add(e);
      for (const e of read.emails) supers.add(e);
    }
    return {
      emails: [...admins].filter(e => !supers.has(e)).sort(),
      complete,
    };
  }

  /** The members of one configured group and the groups below it; a node that fails keeps the others. */
  private async members(group: string) {
    const emails: string[] = [];
    let failure: string | undefined;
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
        try {
          const found = await bounded(
            catalog ? this.catalogMembers(g) : this.identityMembers(g),
          );
          emails.push(...found.emails.map(e => e.trim().toLowerCase()));
          next.push(...found.groups);
        } catch (e) {
          failure = logged(e);
        }
      }
      level = next;
    }
    return { emails, failure };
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

  /** One error per period, whatever the number of notices that found nobody. */
  noRecipient(complete: boolean) {
    const { roles, groupsSimulated, logger } = this.options;
    if (Date.now() < this.silentUntil) return;
    this.silentUntil = Date.now() + NO_RECIPIENT_LOG_MS;
    let why = 'the configured groups have no member other than super admins';
    if (roles.adminGroups.length === 0)
      why = 'gcaLicenseManager.roles.adminGroups is empty';
    else if (!complete) why = 'the groups could not be read';
    else if (groupsSimulated && roles.adminGroups.some(g => g.includes('@')))
      why =
        'the gcp-core groups client is simulated (gcpCore.clients.mode: google reads real groups)';
    logger.error(`no administrator to e-mail, ${why}`);
  }
}
