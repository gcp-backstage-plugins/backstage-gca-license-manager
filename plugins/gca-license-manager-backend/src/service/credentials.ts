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

/** Adds the user to every target group, removes from every one. */
export function createGroupsCredentials(
  client: CloudIdentityGroupsClient,
  groups: string[],
): GcaCredentialsProvider & EntitlementLister {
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
    // The strongest role of each principal over the target groups: the reconciliation never removes an OWNER or a
    // MANAGER (spec §7.3). Roles from gcp-core `listMembers` (`memberships.list`, roles OWNER / MANAGER / MEMBER).
    async listPrincipals() {
      const out = new Map<string, Role>();
      for (const g of groups)
        for (const m of await client.listMembers(g)) {
          const email = m.email.toLowerCase();
          const role = strongest(m.roles);
          const prev = out.get(email);
          if (!prev || RANK[role] > RANK[prev]) out.set(email, role);
        }
      return [...out].map(([email, role]) => ({ email, role }));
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
