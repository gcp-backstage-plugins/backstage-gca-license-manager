import { DAY_MS } from './domain';
import { planCredentialsReconcile, planReconcile } from './reconcile';

const now = new Date('2030-03-10T09:00:00Z');
const ago = (d: number) => new Date(now.getTime() - d * DAY_MS);

// oracle: internal/service/subscription.go:358-390 (reconcile) at 1cb8855
describe('planReconcile', () => {
  it('opens GOOGLE_ONLY for a Google user unknown to the database and DB_ONLY for a record absent from Google', () => {
    const plan = planReconcile({
      google: [
        { email: 'known.user@example.com', recentUsageTime: null },
        { email: 'console.only@example.com', recentUsageTime: null },
      ],
      active: [
        { id: 1, userEmail: 'known.user@example.com', lastUsageAt: null },
        { id: 2, userEmail: 'vanished.user@example.com', lastUsageAt: null },
      ],
      inFlight: new Set(),
    });
    expect(plan.googleOnly).toEqual(['console.only@example.com']);
    expect(plan.dbOnly).toEqual(['vanished.user@example.com']);
  });

  it('never reports a user in flight (seat reserved or buffered) as GOOGLE_ONLY', () => {
    const plan = planReconcile({
      google: [{ email: 'buffered.user@example.com', recentUsageTime: null }],
      active: [],
      inFlight: new Set(['buffered.user@example.com']),
    });
    expect(plan.googleOnly).toEqual([]);
  });

  it('records a newer Google usage only, never an older or a missing one', () => {
    const plan = planReconcile({
      google: [
        { email: 'a@example.com', recentUsageTime: ago(1) },
        { email: 'b@example.com', recentUsageTime: ago(5) },
        { email: 'c@example.com', recentUsageTime: null },
        { email: 'd@example.com', recentUsageTime: ago(2) },
      ],
      active: [
        { id: 1, userEmail: 'a@example.com', lastUsageAt: ago(3) },
        { id: 2, userEmail: 'b@example.com', lastUsageAt: ago(2) },
        { id: 3, userEmail: 'c@example.com', lastUsageAt: ago(2) },
        { id: 4, userEmail: 'd@example.com', lastUsageAt: null },
      ],
      inFlight: new Set(),
    });
    expect(plan.usage).toEqual([
      { id: 1, at: ago(1) },
      { id: 4, at: ago(2) },
    ]);
  });

  it('returns sorted lists, whatever the input order', () => {
    const plan = planReconcile({
      google: [
        { email: 'z@example.com', recentUsageTime: null },
        { email: 'a@example.com', recentUsageTime: null },
      ],
      active: [
        { id: 2, userEmail: 'y@example.com', lastUsageAt: null },
        { id: 1, userEmail: 'b@example.com', lastUsageAt: null },
      ],
      inFlight: new Set(),
    });
    expect(plan.googleOnly).toEqual(['a@example.com', 'z@example.com']);
    expect(plan.dbOnly).toEqual(['b@example.com', 'y@example.com']);
  });
});

// oracle: internal/service/subscription.go:440-466 (reconcileCredentials), features_test.go:229-275
describe('planCredentialsReconcile', () => {
  const base = {
    licensedInDb: new Set(['anna.kept@example.com', 'carl.db@example.com']),
    licensedInGoogle: new Set([
      'anna.kept@example.com',
      'console.user@example.com',
    ]),
    inFlight: new Set(['flight.user@example.com']),
    maxChanges: 200,
  };

  it('revokes a member with no license anywhere and grants a licensed user missing from the group', () => {
    const plan = planCredentialsReconcile({
      ...base,
      principals: [
        { email: 'stray.member@example.com', role: 'MEMBER' },
        { email: 'console.user@example.com', role: 'MEMBER' },
        { email: 'flight.user@example.com', role: 'MEMBER' },
        { email: 'carl.db@example.com', role: 'MEMBER' },
      ],
    });
    expect(plan.revoke).toEqual(['stray.member@example.com']);
    // anna is licensed in both and not a member; carl is DB only (Google decides), console is GOOGLE_ONLY (kept).
    expect(plan.grant).toEqual(['anna.kept@example.com']);
  });

  it('never revokes an owner or a manager of the group', () => {
    const plan = planCredentialsReconcile({
      ...base,
      principals: [
        { email: 'owner@example.com', role: 'OWNER' },
        { email: 'manager@example.com', role: 'MANAGER' },
        { email: 'anna.kept@example.com', role: 'MEMBER' },
      ],
    });
    expect(plan.revoke).toEqual([]);
    expect(plan.grant).toEqual([]);
  });

  it('caps each kind of change at maxChanges, in a stable order', () => {
    const plan = planCredentialsReconcile({
      ...base,
      licensedInDb: new Set([
        'g2@example.com',
        'g1@example.com',
        'g3@example.com',
      ]),
      licensedInGoogle: new Set([
        'g3@example.com',
        'g1@example.com',
        'g2@example.com',
      ]),
      principals: ['r3', 'r1', 'r2'].map(r => ({
        email: `${r}@example.com`,
        role: 'MEMBER' as const,
      })),
      maxChanges: 2,
    });
    expect(plan.revoke).toEqual(['r1@example.com', 'r2@example.com']);
    expect(plan.grant).toEqual(['g1@example.com', 'g2@example.com']);
  });

  it('grants a member of only some of the groups, within the same cap', () => {
    const principals = [
      { email: 'anna.kept@example.com', role: 'MEMBER' as const },
    ];
    expect(planCredentialsReconcile({ ...base, principals }).grant).toEqual([]);
    expect(
      planCredentialsReconcile({
        ...base,
        principals,
        partial: new Set(['anna.kept@example.com', 'stray.member@example.com']),
      }).grant,
    ).toEqual(['anna.kept@example.com']);
    expect(
      planCredentialsReconcile({
        ...base,
        principals,
        partial: new Set(['anna.kept@example.com']),
        maxChanges: 0,
      }).grant,
    ).toEqual([]);
  });

  it('never gives the roles to a holder whose access is withheld, nor counts them', () => {
    const plan = planCredentialsReconcile({
      principals: [],
      licensedInDb: new Set(['a@example.com', 'b@example.com']),
      licensedInGoogle: new Set(['a@example.com', 'b@example.com']),
      inFlight: new Set(),
      withheld: new Set(['a@example.com']),
      maxChanges: 1,
    });
    expect(plan.grant).toEqual(['b@example.com']);
  });
});
