import { DAY_MS } from './domain';
import { isRecheckDue, recheckOutcome } from './recheck';

const utc = (s: string) => new Date(`${s}Z`);

// oracle: internal/store/role_code_notifications.go:48-62 and docs/wiki/Scheduled-Jobs.md:30-39
describe('isRecheckDue', () => {
  const tz = 'UTC';
  it('is due on the anniversary day of the assignment', () => {
    const lic = {
      assignedAt: utc('2026-01-15T10:00:00'),
      lastCheckedAt: utc('2026-11-15T02:30:00'),
    };
    expect(isRecheckDue(lic, utc('2026-12-15T02:30:00'), tz)).toBe(true);
    expect(isRecheckDue(lic, utc('2026-12-14T02:30:00'), tz)).toBe(false);
  });
  it('checks licenses of the 29th-31st on the last day of a shorter month', () => {
    const lic = {
      assignedAt: utc('2026-01-31T10:00:00'),
      lastCheckedAt: utc('2027-01-31T02:30:00'),
    };
    expect(isRecheckDue(lic, utc('2027-02-28T02:30:00'), tz)).toBe(true);
    expect(isRecheckDue(lic, utc('2027-02-27T02:30:00'), tz)).toBe(false);
  });
  it('catches up after 35 days without a successful check', () => {
    const lic = {
      assignedAt: utc('2026-01-15T10:00:00'),
      lastCheckedAt: utc('2026-11-15T02:30:00'),
    };
    const at = new Date(lic.lastCheckedAt.getTime() + 35 * DAY_MS + 1);
    expect(isRecheckDue(lic, at, tz)).toBe(true);
    expect(
      isRecheckDue(
        lic,
        new Date(lic.lastCheckedAt.getTime() + 35 * DAY_MS),
        tz,
      ),
    ).toBe(false);
  });
  it('catches up from the assignment date when never checked', () => {
    const lic = { assignedAt: utc('2026-10-01T10:00:00'), lastCheckedAt: null };
    expect(isRecheckDue(lic, utc('2026-11-10T02:30:00'), tz)).toBe(true);
  });
  it('never checks during the first 20 days of a license', () => {
    const lic = { assignedAt: utc('2026-12-01T10:00:00'), lastCheckedAt: null };
    expect(isRecheckDue(lic, utc('2026-12-21T09:59:59'), tz)).toBe(false);
  });
  it('never checks twice within 20 days', () => {
    // assigned the 31st: due on Feb 28, checked; Mar 3 would be within 20 days
    const lic = {
      assignedAt: utc('2026-01-31T10:00:00'),
      lastCheckedAt: utc('2026-12-20T02:30:00'),
    };
    expect(isRecheckDue(lic, utc('2026-12-31T02:30:00'), tz)).toBe(false);
  });
  it('reads the day of month in the configured time zone', () => {
    // 23:30 UTC on the 14th is the 15th in Paris
    const lic = {
      assignedAt: utc('2026-01-14T23:30:00'),
      lastCheckedAt: utc('2026-11-15T02:30:00'),
    };
    expect(isRecheckDue(lic, utc('2026-12-15T01:30:00'), 'Europe/Paris')).toBe(
      true,
    );
    expect(isRecheckDue(lic, utc('2026-12-15T01:30:00'), 'UTC')).toBe(false);
  });
});

// oracle: internal/service/recheck.go:80-126
describe('recheckOutcome', () => {
  const baseline = {
    site: 'S1',
    businessUnit: '412',
    eligibilityCode: 'a3f09c1e',
  };
  const current = {
    status: 'OK',
    site: 'S1',
    businessUnit: '412',
    eligibilityCode: 'a3f09c1e',
  };
  const eligible = { eligible: true };

  it('is OK when nothing changed and the user is still eligible', () => {
    expect(
      recheckOutcome({
        adminReserved: false,
        baseline,
        lookup: { found: current },
        eligibility: eligible,
      }),
    ).toEqual({
      result: 'OK',
      driftFields: [],
    });
  });
  it('is CHANGED with the drifted fields', () => {
    const out = recheckOutcome({
      adminReserved: false,
      baseline,
      lookup: {
        found: { ...current, site: 'S2', eligibilityCode: 'b3f09c1e' },
      },
      eligibility: eligible,
    });
    expect(out).toEqual({
      result: 'CHANGED',
      driftFields: ['site', 'eligibility_code'],
    });
  });
  it('has no drift on a missing baseline value (it adopts the current one)', () => {
    const out = recheckOutcome({
      adminReserved: false,
      baseline: { ...baseline, site: null },
      lookup: { found: { ...current, site: 'S9' } },
      eligibility: eligible,
    });
    expect(out.result).toBe('OK');
  });
  it('is INELIGIBLE before CHANGED, with the reason', () => {
    const out = recheckOutcome({
      adminReserved: false,
      baseline,
      lookup: { found: { ...current, site: 'S2' } },
      eligibility: {
        eligible: false,
        message: 'Your business unit is not eligible for automatic approval.',
      },
    });
    expect(out).toEqual({
      result: 'INELIGIBLE',
      driftFields: ['site'],
      ineligibleReason:
        'Your business unit is not eligible for automatic approval.',
    });
  });
  it('is INELIGIBLE when the account is not found', () => {
    expect(
      recheckOutcome({
        adminReserved: false,
        baseline,
        lookup: { notFound: true },
      }),
    ).toEqual({
      result: 'INELIGIBLE',
      driftFields: [],
      ineligibleReason: 'Account not found in the enterprise directory.',
    });
  });
  it('is ERROR when the directory fails, even for a reservation', () => {
    expect(
      recheckOutcome({
        adminReserved: true,
        baseline,
        lookup: { error: 'timeout' },
      }),
    ).toEqual({
      result: 'ERROR',
      driftFields: [],
      error: 'timeout',
    });
  });
  it('is always OK for an admin reservation, found or not', () => {
    const ineligible = { eligible: false, message: 'x' };
    expect(
      recheckOutcome({
        adminReserved: true,
        baseline,
        lookup: { found: { ...current, site: 'S2' } },
        eligibility: ineligible,
      }),
    ).toEqual({ result: 'OK', driftFields: [] });
    expect(
      recheckOutcome({
        adminReserved: true,
        baseline,
        lookup: { notFound: true },
      }),
    ).toEqual({
      result: 'OK',
      driftFields: [],
    });
  });
});

describe('recheckOutcome and the setting an administrator sees (issue #117)', () => {
  it('adds it to the reason', () => {
    expect(
      recheckOutcome({
        adminReserved: false,
        baseline: { site: null, businessUnit: null, eligibilityCode: null },
        lookup: { found: { status: 'ACTIVE' } },
        eligibility: {
          eligible: false,
          message: 'External.',
          adminDetail: 'policy.accounts.externalEmailPatterns[0]',
        },
      }).ineligibleReason,
    ).toBe('External. (policy.accounts.externalEmailPatterns[0])');
  });
});
