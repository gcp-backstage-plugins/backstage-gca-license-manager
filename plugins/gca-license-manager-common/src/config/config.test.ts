import { GCA_JOB_NAMES, readGcaConfig, validateLink } from './config';

// oracle: internal/policy/policy_test.go:103-136 (TestLinksValidation); placeholders refused in production only (#5)
describe('validateLink', () => {
  it.each([
    'https://docs.portal.test/guide',
    'https://docs.portal.test:8443/guide',
    'https://docs.portal.test:65535',
    'https://[2001:db8::1]:8443/guide',
  ])('accepts %s', url => {
    expect(validateLink('support', url, { production: true })).toEqual({
      value: url,
    });
  });
  it('trims and hides an empty link', () => {
    expect(validateLink('userGuide', '  ', { production: true })).toEqual({
      value: '',
    });
    expect(
      validateLink('userGuide', ' https://docs.portal.test/g ', {
        production: true,
      }),
    ).toEqual({
      value: 'https://docs.portal.test/g',
    });
  });
  it.each([
    ['training', 'http://learning.portal.test/gca', 'absolute https URL'],
    ['userGuide', '/guides/user', 'absolute https URL'],
    ['userGuide', 'docs.portal.test/guide', 'absolute https URL'],
    ['adminGuide', 'https:///guide', 'absolute https URL'],
    ['support', 'mailto:support@portal.test', 'absolute https URL'],
    ['support', 'https://support.portal.test:70000/x', 'absolute https URL'],
  ])('refuses %s = %s', (key, value, want) => {
    const r = validateLink(key, value, { production: false });
    expect(r.issue).toContain(`gcaLicenseManager.links.${key}`);
    expect(r.issue).toContain(want);
  });
  it.each([
    ['usagePolicy', 'https://example.com/policy'],
    ['training', 'https://learning.example.org/ai'],
    ['ideSetupGuide', 'https://Docs.Intranet.Example.NET:8443/x'],
    ['adminGuide', 'https://example.com./guide'],
  ])('refuses the placeholder %s = %s in production only', (key, value) => {
    expect(validateLink(key, value, { production: true }).issue).toContain(
      'placeholder domain',
    );
    expect(
      validateLink(key, value, { production: false }).issue,
    ).toBeUndefined();
  });
});

describe('readGcaConfig', () => {
  it('applies the defaults of an absent block: shadow mode on, simulated modes, empty links', () => {
    const { config, issues } = readGcaConfig(undefined, { production: false });
    expect(issues).toEqual([]);
    expect(config.shadowMode).toBe(true);
    expect(config.gcp).toMatchObject({
      mode: 'simulated',
      offerServices: [],
      orderIds: [],
    });
    expect(config.policy.unusedDays).toBe(7);
    expect(
      config.policy.durations.find(
        d => d.code === config.policy.defaultDuration,
      ),
    ).toBeDefined();
    expect(config.links.userGuide).toBe('');
  });
  it('names the key of a wrong value, never the value', () => {
    const { issues } = readGcaConfig(
      { policy: { unusedDays: -3 }, gcp: { mode: 'cloud' } },
      { production: false },
    );
    expect(issues.map(i => i.path).sort()).toEqual([
      'gcaLicenseManager.gcp.mode',
      'gcaLicenseManager.policy.unusedDays',
    ]);
    for (const i of issues) expect(i.message).not.toContain('cloud');
  });
  it('refuses a default duration outside the durations', () => {
    const { issues } = readGcaConfig(
      {
        policy: {
          durations: [{ code: '1M', label: '1 month', days: 30 }],
          defaultDuration: '3M',
        },
      },
      { production: false },
    );
    expect(issues).toEqual([
      expect.objectContaining({
        path: 'gcaLicenseManager.policy.defaultDuration',
      }),
    ]);
  });
  it('refuses an invalid regular expression', () => {
    const { issues } = readGcaConfig(
      {
        gcp: { orderMatchPattern: '(' },
        policy: { eligibility: { codePattern: '[' } },
      },
      { production: false },
    );
    expect(issues.map(i => i.path).sort()).toEqual([
      'gcaLicenseManager.gcp.orderMatchPattern',
      'gcaLicenseManager.policy.eligibility.codePattern',
    ]);
  });
  it('reports a placeholder link in production as fatal', () => {
    const r = readGcaConfig(
      { links: { help: 'https://docs.example.com/faq' } },
      { production: true },
    );
    expect(r.fatal).toBe(true);
    expect(r.issues).toEqual([
      expect.objectContaining({ path: 'gcaLicenseManager.links.help' }),
    ]);
    expect(r.config.links.help).toBe('');
  });
  it('keeps the valid values when one key is wrong', () => {
    const r = readGcaConfig(
      { shadowMode: true, policy: { unusedDays: 'x' } },
      { production: false },
    );
    expect(r.fatal).toBe(false);
    expect(r.config.shadowMode).toBe(true);
    expect(r.config.policy.unusedDays).toBe(7);
  });
  it('enables every job by default with no cron override (spec §7.4)', () => {
    const r = readGcaConfig(undefined, { production: false });
    expect(Object.keys(r.config.jobs).sort()).toEqual(
      [...GCA_JOB_NAMES].sort(),
    );
    expect(r.config.jobs.purge).toEqual({ enabled: true });
  });
  it('accepts a cron override and a disabled job, and drops a malformed cron', () => {
    const r = readGcaConfig(
      {
        jobs: {
          purge: { cron: '15 * * * *' },
          housekeeping: { enabled: false },
          queue: { cron: 'every minute' },
        },
      },
      { production: false },
    );
    expect(r.config.jobs.purge).toEqual({ enabled: true, cron: '15 * * * *' });
    expect(r.config.jobs.housekeeping.enabled).toBe(false);
    expect(r.config.jobs.queue).toEqual({ enabled: true });
    expect(r.issues).toEqual([
      expect.objectContaining({ path: 'gcaLicenseManager.jobs.queue.cron' }),
    ]);
  });
  it('reads the administrator groups, as catalog references or group e-mails (issue #94)', () => {
    expect(readGcaConfig({}, { production: false }).config.roles).toEqual({
      adminGroups: [],
      superAdminGroups: [],
    });
    const roles = {
      adminGroups: ['group:default/gca-admins', 'gca-admins@example.com'],
      superAdminGroups: ['group:default/gca-supers'],
    };
    expect(
      readGcaConfig({ roles }, { production: false }).config.roles,
    ).toEqual(roles);
    const wrong = readGcaConfig(
      { roles: { adminGroups: ['user:default/someone'] } },
      { production: false },
    );
    expect(wrong.issues.map(x => x.path)).toEqual([
      'gcaLicenseManager.roles.adminGroups',
    ]);
    expect(wrong.fatal).toBe(false);
  });

  it('keeps api_calls 10 days, job_runs 30 and notifications 90 by default (spec §7.4)', () => {
    const r = readGcaConfig(undefined, { production: false });
    expect(r.config.retention).toEqual({
      apiCallsDays: 10,
      jobRunsDays: 30,
      notificationsDays: 90,
    });
    const z = readGcaConfig(
      { retention: { jobRunsDays: 0 } },
      { production: false },
    );
    expect(z.config.retention.jobRunsDays).toBe(30);
    expect(z.issues[0].path).toBe('gcaLicenseManager.retention.jobRunsDays');
  });
});

// Review LOT-001 finding 1: a boolean written as a string (what `${ENV_VAR}` gives) must never fail open.
describe('readGcaConfig booleans and numbers from environment strings', () => {
  it.each([
    ['true', true],
    ['false', false],
    [false, false],
  ])('reads shadowMode %p as %p', (raw, want) => {
    // Real writers: shadowMode false with simulators is refused on its own (defect class 6).
    const r = readGcaConfig(
      {
        shadowMode: raw,
        gcp: { mode: 'live', billingAccountId: 'X' },
        credentials: { mode: 'none' },
      },
      { production: true },
    );
    expect(r.fatal).toBe(false);
    expect(r.config.shadowMode).toBe(want);
  });

  it.each(['yes', '1', 1, 0, '', 'on', '${GCA_SHADOW}'])(
    'refuses shadowMode %p: fatal, and shadow mode stays on',
    raw => {
      const r = readGcaConfig({ shadowMode: raw }, { production: false });
      expect(r.fatal).toBe(true);
      expect(r.issues.map(i => i.path)).toContain(
        'gcaLicenseManager.shadowMode',
      );
      expect(r.config.shadowMode).toBe(true);
    },
  );

  it('makes any malformed boolean fatal (no silent default for a switch)', () => {
    for (const raw of [
      { policy: { directoryRecheck: { autoRevokeLeavers: 'yes' } } },
      { policy: { eligibility: { requireTrainingAttestation: 1 } } },
      { jobs: { purge: { enabled: 'nope' } } },
    ]) {
      expect(readGcaConfig(raw, { production: false }).fatal).toBe(true);
    }
  });

  it('reads the strings true/false for every boolean key', () => {
    const r = readGcaConfig(
      {
        policy: {
          directoryRecheck: { autoRevokeLeavers: 'true', enabled: 'false' },
          eligibility: { requireTrainingAttestation: 'true' },
        },
        jobs: { purge: { enabled: 'false' } },
      },
      { production: false },
    );
    expect(r.issues).toEqual([]);
    expect(r.config.policy.directoryRecheck).toMatchObject({
      autoRevokeLeavers: true,
      enabled: false,
    });
    expect(r.config.policy.eligibility.requireTrainingAttestation).toBe(true);
    expect(r.config.jobs.purge.enabled).toBe(false);
  });

  it('reads numbers written as decimal strings and refuses the rest', () => {
    const r = readGcaConfig(
      { policy: { unusedDays: '14', expiryReminderDays: ['30', 7] } },
      { production: false },
    );
    expect(r.issues).toEqual([]);
    expect(r.config.policy.unusedDays).toBe(14);
    expect(r.config.policy.expiryReminderDays).toEqual([30, 7]);
    const bad = readGcaConfig(
      { policy: { unusedDays: '14 days' } },
      { production: false },
    );
    expect(bad.issues.map(i => i.path)).toContain(
      'gcaLicenseManager.policy.unusedDays',
    );
    expect(bad.config.policy.unusedDays).toBe(7);
  });
});

describe('readGcaConfig providers (spec §7.3, §8.1, §10)', () => {
  it('defaults to simulated credentials and directory, every event on', () => {
    const { config } = readGcaConfig(undefined, { production: false });
    expect(config.credentials).toEqual({
      mode: 'simulated',
      groups: [],
      reconcileMaxChangesPerRun: 200,
    });
    expect(config.directory.mode).toBe('simulated');
    expect(config.directory.fieldMapping.eligibilityCode).toBe(
      'eligibilityCode',
    );
    expect(config.notifications.events.licenseAssigned).toBe(true);
    expect(config.gcp.simulatedSeats).toBe(10);
  });
  it('reads the groups, a field mapping and a switched-off event', () => {
    const { config, issues } = readGcaConfig(
      {
        credentials: {
          mode: 'cloud-identity-groups',
          groups: ['gca-users@example.com'],
        },
        directory: {
          mode: 'gcp-core',
          fieldMapping: { eligibilityCode: 'jobCode' },
        },
        notifications: { events: { queued: 'false' } },
      },
      { production: false },
    );
    expect(issues).toEqual([]);
    expect(config.credentials.groups).toEqual(['gca-users@example.com']);
    expect(config.directory.fieldMapping).toMatchObject({
      eligibilityCode: 'jobCode',
      site: 'site',
    });
    expect(config.notifications.events.queued).toBe(false);
  });

  // Coordinator defect class 6: real writes with a simulated writer would report grants that never happened.
  it.each([
    [{ gcp: { mode: 'simulated' }, credentials: { mode: 'none' } }, 'gcp.mode'],
    [
      {
        gcp: { mode: 'live', billingAccountId: 'X' },
        credentials: { mode: 'simulated' },
      },
      'credentials.mode',
    ],
  ])(
    'refuses shadowMode false with a simulated writing provider (%p)',
    (raw, key) => {
      const r = readGcaConfig(
        { shadowMode: false, ...raw },
        { production: false },
      );
      expect(r.fatal).toBe(true);
      expect(r.issues.map(i => i.path)).toContain(`gcaLicenseManager.${key}`);
    },
  );
  it('accepts simulated writers in shadow mode, and real writers without it', () => {
    expect(
      readGcaConfig({ shadowMode: true }, { production: false }).fatal,
    ).toBe(false);
    expect(
      readGcaConfig(
        {
          shadowMode: false,
          gcp: { mode: 'live', billingAccountId: 'X' },
          credentials: {
            mode: 'cloud-identity-groups',
            groups: ['g@example.com'],
          },
        },
        { production: false },
      ).fatal,
    ).toBe(false);
  });
  it('bounds policy.reclaimMaxShare to [0, 1], default 0.25', () => {
    expect(
      readGcaConfig({}, { production: false }).config.policy.reclaimMaxShare,
    ).toBe(0.25);
    const r = readGcaConfig(
      { policy: { reclaimMaxShare: 1.5 } },
      { production: false },
    );
    expect(r.issues.map(i => i.path)).toContain(
      'gcaLicenseManager.policy.reclaimMaxShare',
    );
    expect(r.config.policy.reclaimMaxShare).toBe(0.25);
  });
});

describe('external accounts (issue #117)', () => {
  const read = (accounts: unknown) =>
    readGcaConfig({ policy: { accounts } }, { production: false });

  it('defaults to no pattern and no rule', () => {
    expect(read({}).config.policy.accounts).toEqual({
      externalEmailSuffix: '',
      externalEmailPatterns: [],
      externalDirectoryRules: [],
    });
  });

  it('reads patterns and rules, values given as numbers or booleans included', () => {
    const r = read({
      externalEmailPatterns: [' *.ext@* '],
      externalDirectoryRules: [
        { attribute: ' type ', values: ['Y', 1], internalValues: [false] },
      ],
    });
    expect(r.issues).toEqual([]);
    expect(r.config.policy.accounts).toMatchObject({
      externalEmailPatterns: ['*.ext@*'],
      externalDirectoryRules: [
        { attribute: 'type', values: ['Y', '1'], internalValues: ['false'] },
      ],
    });
  });

  it.each([' .ext ', '.ext', '-ext', '_x', "o'brien"])(
    'accepts the suffix %j, without its spaces',
    suffix => {
      const r = read({ externalEmailSuffix: suffix });
      expect(r.issues).toEqual([]);
      expect(r.config.policy.accounts.externalEmailSuffix).toBe(suffix.trim());
    },
  );

  it.each<[string, unknown, string]>([
    [
      'a pattern that matches no address',
      { externalEmailPatterns: ['*.ext@*', '.secretpattern'] },
      'externalEmailPatterns',
    ],
    [
      'a regular expression',
      { externalEmailPatterns: ['regex:secretpattern'] },
      'externalEmailPatterns',
    ],
    [
      'a list that is not one',
      { externalEmailPatterns: '*.ext@*' },
      'externalEmailPatterns',
    ],
    [
      'a rule without values',
      { externalDirectoryRules: [{ attribute: 'a', values: [] }] },
      'externalDirectoryRules',
    ],
    [
      'a rule without attribute',
      { externalDirectoryRules: [{ values: ['x'] }] },
      'externalDirectoryRules',
    ],
    [
      'a misspelt rule key',
      {
        externalDirectoryRules: [
          { attribute: 'a', values: ['x'], internalValue: ['y'] },
        ],
      },
      'externalDirectoryRules',
    ],
    [
      'a value both external and internal',
      {
        externalDirectoryRules: [
          {
            attribute: 'a',
            values: ['secretpattern'],
            internalValues: [' SecretPattern'],
          },
        ],
      },
      'externalDirectoryRules',
    ],
    ['accounts that is not an object', 'secretpattern', 'accounts'],
    [
      'a misspelt key of accounts',
      { externalEmailPattern: ['*.secretpattern@*'] },
      'accounts',
    ],
    [
      'a suffix that is not a text',
      { externalEmailSuffix: ['secretpattern'] },
      'externalEmailSuffix',
    ],
    [
      'a suffix that ends no name (1)',
      { externalEmailSuffix: '*.secretpattern' },
      'externalEmailSuffix',
    ],
    [
      'a suffix that ends no name (2)',
      { externalEmailSuffix: '.secretpattern@example.com' },
      'externalEmailSuffix',
    ],
    [
      'a suffix that ends no name (3)',
      { externalEmailSuffix: 'secret pattern' },
      'externalEmailSuffix',
    ],
    [
      'a suffix that ends no name (4)',
      { externalEmailSuffix: 'secretpattern.' },
      'externalEmailSuffix',
    ],
    [
      'a suffix that ends no name (5)',
      { externalEmailSuffix: '"secretpattern"' },
      'externalEmailSuffix',
    ],
    [
      'a suffix that ends no name (6)',
      { externalEmailSuffix: 'secretpattern;' },
      'externalEmailSuffix',
    ],
    [
      'a suffix that ends no name (7)',
      { externalEmailSuffix: '..secretpattern' },
      'externalEmailSuffix',
    ],
  ])('stops the start on %s, naming the key', (_name, accounts, key) => {
    const r = read(accounts);
    expect(r.fatal).toBe(true);
    expect(r.issues.map(i => i.path).join()).toContain(key);
    expect(JSON.stringify(r.issues)).not.toContain('secretpattern');
  });
});
