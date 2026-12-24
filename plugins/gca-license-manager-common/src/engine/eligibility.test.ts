import {
  DirectoryAccount,
  EligibilityPolicy,
  evaluateEligibility,
  maskEligibilityCode,
} from './eligibility';

const policy: EligibilityPolicy = {
  externalEmailSuffix: '.ext',
  allowedAccountStatuses: ['OK'],
  codePattern: '^[0-9a-fA-F]{8}$',
  allowedBusinessUnits: ['412'],
  requireTrainingAttestation: true,
};

const account = (over: Partial<DirectoryAccount> = {}): DirectoryAccount => ({
  email: 'jane.doe@example.com',
  status: 'OK',
  businessUnit: '412',
  eligibilityCode: 'a3f09c1e',
  ...over,
});

const input = (
  over: Partial<Parameters<typeof evaluateEligibility>[1]> = {},
) => ({
  email: 'jane.doe@example.com',
  account: account(),
  codeAllowed: true,
  trainingCompleted: true,
  ...over,
});

describe('evaluateEligibility', () => {
  it('approves an account that passes every rule', () => {
    expect(evaluateEligibility(policy, input())).toEqual({ eligible: true });
  });

  // oracle: internal/policy/policy_test.go:80-92 (suffix on the local part, case-insensitive)
  it.each([
    ['jane.doe.ext@example.com', true],
    ['Jane.Doe.EXT@example.com', true],
    ['jane.doe@example.com', false],
    ['jane.ex@example.com', false],
    ['jane@ext.example.com', false],
  ])('treats %s as external: %s', (email, external) => {
    const d = evaluateEligibility(policy, input({ email }));
    expect(d.reasonCode === 'EXTERNAL_ACCOUNT').toBe(external);
  });

  // oracle: internal/service/request.go:172-175 (external first, before the directory rules)
  it('refuses external accounts first, with the oracle message', () => {
    const d = evaluateEligibility(
      policy,
      input({ email: 'x.ext@example.com', account: account({ status: 'KO' }) }),
    );
    expect(d).toEqual({
      eligible: false,
      reasonCode: 'EXTERNAL_ACCOUNT',
      message:
        'External accounts are never approved automatically. You can escalate your request to an administrator.',
      adminDetail: 'policy.accounts.externalEmailSuffix',
    });
  });

  it('honours the explicit external flag of the directory (spec §8.1 isExternal)', () => {
    expect(
      evaluateEligibility(
        policy,
        input({ account: account({ isExternal: true }) }),
      ).reasonCode,
    ).toBe('EXTERNAL_ACCOUNT');
  });

  it('ignores the suffix rule when no suffix is configured', () => {
    const d = evaluateEligibility(
      { ...policy, externalEmailSuffix: '' },
      input({ email: 'x.ext@example.com' }),
    );
    expect(d.eligible).toBe(true);
  });

  // oracle: internal/service/request.go:162 (not found is a functional KO)
  it('refuses an account the directory does not know', () => {
    expect(evaluateEligibility(policy, input({ account: null }))).toEqual({
      eligible: false,
      reasonCode: 'ACCOUNT_NOT_FOUND',
      message: 'Your account was not found in the enterprise directory.',
    });
  });

  // oracle: internal/policy/policy_test.go:59-70 and policy.go:275-290 (rule order and messages)
  it.each<[string, Partial<DirectoryAccount>, string, string]>([
    [
      'status KO',
      { status: 'KO' },
      'ACCOUNT_STATUS',
      'Your directory account status is "KO".',
    ],
    [
      'empty code',
      { eligibilityCode: '' },
      'CODE_MISSING',
      'No eligibility code is set on your directory profile.',
    ],
    [
      'blank code',
      { eligibilityCode: '  ' },
      'CODE_MISSING',
      'No eligibility code is set on your directory profile.',
    ],
    [
      'no code',
      { eligibilityCode: undefined },
      'CODE_MISSING',
      'No eligibility code is set on your directory profile.',
    ],
    [
      'bad format',
      { eligibilityCode: 'zz' },
      'CODE_FORMAT',
      'The eligibility code on your directory profile has an unexpected format.',
    ],
    [
      'business unit',
      { businessUnit: '999' },
      'BUSINESS_UNIT',
      'Your business unit is not eligible for automatic approval.',
    ],
  ])('refuses on %s', (_name, over, reasonCode, message) => {
    expect(
      evaluateEligibility(policy, input({ account: account(over) })),
    ).toEqual({
      eligible: false,
      reasonCode,
      message,
    });
  });

  it('checks the status before the code (oracle policy.go:276 then 279)', () => {
    const d = evaluateEligibility(
      policy,
      input({ account: account({ status: 'KO', eligibilityCode: '' }) }),
    );
    expect(d.reasonCode).toBe('ACCOUNT_STATUS');
  });

  // oracle: internal/policy/policy_test.go:74-77 (empty business unit list = any)
  it('accepts any business unit when the list is empty', () => {
    const d = evaluateEligibility(
      { ...policy, allowedBusinessUnits: [] },
      input({ account: account({ businessUnit: '123' }) }),
    );
    expect(d.eligible).toBe(true);
  });

  it('accepts any non-empty code when no pattern is configured', () => {
    const d = evaluateEligibility(
      { ...policy, codePattern: undefined },
      input({ account: account({ eligibilityCode: 'anything' }) }),
    );
    expect(d.eligible).toBe(true);
  });

  // oracle: internal/service/request.go:180-185 (allowlist after the policy rules, masked code)
  it('refuses a code outside the allowlist and masks it', () => {
    expect(evaluateEligibility(policy, input({ codeAllowed: false }))).toEqual({
      eligible: false,
      reasonCode: 'CODE_NOT_ALLOWED',
      message:
        'Your eligibility code (a3••••1e) is not in the list of codes authorized for automatic approval.',
    });
  });

  it('refuses when training is required and not attested (spec §5 step 2, §8.2)', () => {
    expect(
      evaluateEligibility(policy, input({ trainingCompleted: false })),
    ).toEqual({
      eligible: false,
      reasonCode: 'TRAINING_MISSING',
      message: 'The required training is not attested.',
    });
  });

  it('does not ask for training when the attestation is off', () => {
    const d = evaluateEligibility(
      { ...policy, requireTrainingAttestation: false },
      input({ trainingCompleted: false }),
    );
    expect(d.eligible).toBe(true);
  });
});

// oracle: internal/service/request.go:381-386
describe('maskEligibilityCode', () => {
  it.each([
    ['abc12', 'abc12'],
    ['a3f09c1e', 'a3••••1e'],
    ['abcdef', 'ab••ef'],
  ])('%s → %s', (code, masked) => {
    expect(maskEligibilityCode(code)).toBe(masked);
  });
});

describe('evaluateEligibility and external accounts (issue #117)', () => {
  const rules = {
    ...policy,
    externalDirectoryRules: [
      {
        attribute: 'employeeType',
        values: ['contractor'],
        internalValues: ['employee'],
      },
    ],
  };
  const of = (employeeType: string, over = {}) =>
    evaluateEligibility(
      rules,
      input({ account: account({ rawAttributes: { employeeType }, ...over }) }),
    );

  it('refuses an account a rule matches, with a plain message and the setting for administrators', () => {
    expect(of('Contractor')).toEqual({
      eligible: false,
      reasonCode: 'EXTERNAL_ACCOUNT',
      message:
        'External accounts are never approved automatically. You can escalate your request to an administrator.',
      adminDetail: 'policy.accounts.externalDirectoryRules[0] (employeeType)',
    });
  });

  it('does not approve an account that could not be confirmed as internal', () => {
    const d = of('apprentice');
    expect(d).toMatchObject({
      eligible: false,
      reasonCode: 'EXTERNAL_STATUS_UNKNOWN',
      adminDetail: 'policy.accounts.externalDirectoryRules[0] (employeeType)',
    });
    expect(JSON.stringify(d)).not.toContain('apprentice');
  });

  it('approves a declared internal account', () => {
    expect(of('employee')).toEqual({ eligible: true });
  });

  it('reports an inactive account before an unconfirmed one', () => {
    expect(of('apprentice', { status: 'KO' }).reasonCode).toBe(
      'ACCOUNT_STATUS',
    );
  });
});
