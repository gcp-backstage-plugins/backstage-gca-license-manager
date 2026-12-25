/**
 * Built-in credentials providers (spec §8.3): `cloud-identity-groups` (through the gcp-core groups client), `none`,
 * `simulated` (marker `.iamslow` on the local part times out, spec §11.2).
 */
import type { CloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { GcaCredentialsProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
import type { EntitlementLister } from './accessHealth';

/** A credentials failure; `retryable` sends the request to the recovery buffer. */
export class CredentialsError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = 'CredentialsError';
  }
}

type Role = 'MEMBER' | 'MANAGER' | 'OWNER';
const RANK: Record<Role, number> = { MEMBER: 0, MANAGER: 1, OWNER: 2 };
function strongest(roles: readonly string[]): Role {
  if (roles.includes('OWNER')) return 'OWNER';
  if (roles.includes('MANAGER')) return 'MANAGER';
  return 'MEMBER';
}

/** A provider whose access is made of several memberships, each of which can be missing on its own. */
export interface MembershipLister {
  /** Every group read once. */
  listMemberships(): Promise<{
    principals: Awaited<ReturnType<GcaCredentialsProvider['listPrincipals']>>;
    /** For each principal of some groups only: the write that adds them to the others, and to those alone. */
    partial: ReadonlyMap<string, () => Promise<void>>;
  }>;
  /** The target groups the person is not in; `undefined` when a look-up cannot say. */
  groupsWithout(email: string): Promise<string[] | undefined>;
  /** Removes them from these groups alone. */
  removeFrom(email: string, groups: string[]): Promise<void>;
}
/** In the list of groups given to someone: the provider cannot say which, the whole access was not held. */
export const WHOLE_ACCESS = '*';
/** In the same list: which groups were given could not be told, so none is taken back on that word. */
export const UNTOLD_ACCESS = '?';

/** Adds the user to every target group, removes from every one. */
export function createGroupsCredentials(
  client: CloudIdentityGroupsClient,
  groups: string[],
): GcaCredentialsProvider & EntitlementLister & MembershipLister {
  // The strongest role of each principal over the target groups: the reconciliation never removes an OWNER or a
  // MANAGER (spec §7.3). Roles from gcp-core `listMembers` (`memberships.list`, roles OWNER / MANAGER / MEMBER).
  async function listMemberships() {
    const roles = new Map<string, Role>();
    const members: Array<[string, Set<string>]> = [];
    for (const g of groups) {
      const inGroup = new Set<string>();
      for (const m of await client.listMembers(g)) {
        const email = m.email.toLowerCase();
        const role = strongest(m.roles);
        const prev = roles.get(email);
        if (!prev || RANK[role] > RANK[prev]) roles.set(email, role);
        inGroup.add(email);
      }
      members.push([g, inGroup]);
    }
    const partial = new Map<string, () => Promise<void>>();
    for (const email of roles.keys()) {
      const missing = members.filter(([, m]) => !m.has(email)).map(([g]) => g);
      if (missing.length > 0)
        partial.set(email, async () => {
          for (const g of missing) await client.addMember(g, email);
        });
    }
    return {
      principals: [...roles].map(([email, role]) => ({ email, role })),
      partial,
    };
  }
  return {
    id: 'cloud-identity-groups',
    // Who is in every target group: a member of only some of them lacks part of the access.
    async listEntitled() {
      let entitled: string[] | undefined;
      for (const g of groups) {
        const members = new Set(
          (await client.listMembers(g)).map(m => m.email.toLowerCase()),
        );
        entitled = entitled
          ? entitled.filter(e => members.has(e))
          : [...members];
      }
      return entitled ?? [];
    },
    async grantAccess(email) {
      for (const g of groups) await client.addMember(g, email);
    },
    async revokeAccess(email) {
      for (const g of groups) await client.removeMember(g, email);
    },
    listMemberships,
    async groupsWithout(email) {
      const without: string[] = [];
      for (const g of groups) {
        if (client.lookupMember) {
          const { status } = await client.lookupMember(g, email);
          if (status === 'unknown') return undefined;
          if (status === 'absent') without.push(g);
        } else {
          // A client of the adopter written before the look-up: the members are listed.
          const members = await client.listMembers(g);
          if (!members.some(m => m.email.toLowerCase() === email.toLowerCase()))
            without.push(g);
        }
      }
      return without;
    },
    async removeFrom(email, from) {
      // A group no longer configured is left as it is.
      for (const g of from)
        if (groups.includes(g)) await client.removeMember(g, email);
    },
    async listPrincipals() {
      return (await listMemberships()).principals;
    },
  };
}

/** The adopter grants the roles another way. */
export function createNoCredentials(): GcaCredentialsProvider {
  return {
    id: 'none',
    async grantAccess() {},
    async revokeAccess() {},
    async listPrincipals() {
      return [];
    },
  };
}

export function createSimulatedCredentials(): GcaCredentialsProvider & {
  members: Set<string>;
} {
  const members = new Set<string>();
  return {
    id: 'simulated',
    members,
    async grantAccess(email) {
      if (email.split('@')[0].endsWith('.iamslow'))
        throw new CredentialsError('simulated credentials timeout', true);
      members.add(email);
    },
    async revokeAccess(email) {
      members.delete(email);
    },
    async listPrincipals() {
      return [...members].map(email => ({ email, role: 'MEMBER' as const }));
    },
  };
}
