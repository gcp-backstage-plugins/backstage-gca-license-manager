/**
 * Reconciliation of the current pool with the database (spec §5.6, §7.3): deviations, last usage, and the target
 * credentials groups. Google is the source of truth for seats; the database never triggers a removal on its own.
 *
 * Behavioural oracle (ADR 0003) at 1cb8855: internal/service/subscription.go:327-406 (reconcile) and 423-501
 * (reconcileCredentials).
 */

export interface ReconcileInput {
  /** Users licensed in the current pool (enumerateLicensedUsers). */
  google: ReadonlyArray<{ email: string; recentUsageTime: Date | null }>;
  /** Active assignments of the current subscription. */
  active: ReadonlyArray<{
    id: number;
    userEmail: string;
    lastUsageAt: Date | null;
  }>;
  /** Users whose record is about to be written: seat reserved or buffered (never GOOGLE_ONLY). */
  inFlight: ReadonlySet<string>;
}

export interface ReconcilePlan {
  /** In Google, unknown to the database: an admin decides (back-port or remove). */
  googleOnly: string[];
  /** Active in the database, absent from Google. */
  dbOnly: string[];
  /** Assignments whose Google usage is newer than the stored one. */
  usage: Array<{ id: number; at: Date }>;
}

export function planReconcile(input: ReconcileInput): ReconcilePlan {
  const google = new Map(input.google.map(u => [u.email, u.recentUsageTime]));
  const db = new Set(input.active.map(a => a.userEmail));
  const googleOnly = [...google.keys()]
    .filter(e => !db.has(e) && !input.inFlight.has(e))
    .sort();
  const dbOnly: string[] = [];
  const usage: ReconcilePlan['usage'] = [];
  for (const a of input.active) {
    if (!google.has(a.userEmail)) {
      dbOnly.push(a.userEmail);
      continue;
    }
    const seen = google.get(a.userEmail);
    if (seen && (!a.lastUsageAt || seen.getTime() > a.lastUsageAt.getTime()))
      usage.push({ id: a.id, at: seen });
  }
  return { googleOnly, dbOnly: dbOnly.sort(), usage };
}

export interface CredentialsReconcileInput {
  /** Principals of the target groups with their strongest role. */
  principals: ReadonlyArray<{
    email: string;
    role: 'MEMBER' | 'MANAGER' | 'OWNER';
  }>;
  licensedInDb: ReadonlySet<string>;
  licensedInGoogle: ReadonlySet<string>;
  inFlight: ReadonlySet<string>;
  /** Principals who are not in every target group: a licensed one is granted the roles they miss. */
  partial?: ReadonlySet<string>;
  /** Holders never given the roles (`access_withheld`); what they have already is left to them. */
  withheld?: ReadonlySet<string>;
  /** `credentials.reconcileMaxChangesPerRun`: the rest is done by the next run. */
  maxChanges: number;
}

/**
 * A member with no license anywhere (database, Google, in flight) loses the roles; a user licensed both in the
 * database and in Google but missing from a group gets them back. A GOOGLE_ONLY user keeps them until an admin
 * decides; owners and managers are never touched (spec §7.3).
 */
export function planCredentialsReconcile(input: CredentialsReconcileInput): {
  revoke: string[];
  grant: string[];
} {
  const members = new Set(input.principals.map(p => p.email));
  const revoke = input.principals
    .filter(
      p =>
        p.role === 'MEMBER' &&
        !input.licensedInDb.has(p.email) &&
        !input.licensedInGoogle.has(p.email) &&
        !input.inFlight.has(p.email),
    )
    .map(p => p.email)
    .sort();
  const grant = [...input.licensedInDb]
    .filter(
      e =>
        input.licensedInGoogle.has(e) &&
        (!members.has(e) || input.partial?.has(e)) &&
        !input.withheld?.has(e),
    )
    .sort();
  const cap = Math.max(0, input.maxChanges);
  return { revoke: revoke.slice(0, cap), grant: grant.slice(0, cap) };
}
