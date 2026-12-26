import {
  emailPatternProblem,
  matchesEmailPattern,
  recogniseExternal,
} from './external';

const FLAG = 'isExternal';
const account = (rawAttributes: Record<string, unknown>, extra = {}) => ({
  email: 'jane.doe@example.com',
  status: 'ACTIVE',
  rawAttributes,
  ...extra,
});

describe('e-mail patterns', () => {
  it.each<[string, string, boolean]>([
    // The whole address, case-insensitive, `*` any characters.
    ['*.ext*', 'john.ext@example.com', true],
    ['*.ext*', 'JOHN.EXT@Example.COM', true],
    ['*.ext*', 'john.extra@example.com', true],
    ['*.ext*', 'john@mail.external-company.example', true],
    ['*.ext*', 'john.text@example.com', false],
    ['*.external*', 'john.external@example.com', true],
    ['*.external*', 'john.ext@example.com', false],
    // `@*` keeps the pattern on the local part.
    ['*.ext@*', 'john.ext@example.com', true],
    ['*.ext@*', 'john.extra@example.com', false],
    ['*.ext@*', 'john@mail.external-company.example', false],
    ['*.ext*@*', 'john.extra@example.com', true],
    ['*.ext*@*', 'john@mail.ext.example.com', false],
    ['*.external*@*', 'jane.external2@example.com', true],
    ['*.external*@*', 'jane@mail.external.example.com', false],
    ['*.ext', 'john.ext@example.com', false],
    ['*.test', 'john@example.test', true],
    // `*@` on the domain.
    ['*@*.external.example.com', 'john@a.external.example.com', true],
    ['*@*.external.example.com', 'john@external.example.com', false],
    ['*@partner.example.com', 'john@partner.example.com', true],
    ['*@partner.example.com', 'john@partner.example.com.test', false],
    ['jane@example.com', 'jane@example.com', true],
    ['jane@example.com', 'xjane@example.com', false],
    // Everything but `*` is literal.
    ['*+ext@*', 'john+ext@example.com', true],
    ['*.ext@*', 'john_ext@example.com', false],
    // Composed and decomposed spellings of an accent are the same.
    ['*.intérim@*', 'jane.inte\u0301rim@example.com', true],
    ['*.inte\u0301rim@*', 'jane.intérim@example.com', true],
    // A tag after the suffix escapes a pattern that stops at `@`.
    ['*.ext@*', 'john.ext+x@example.com', false],
  ])('%s on %s: %s', (pattern, email, expected) => {
    expect(matchesEmailPattern(pattern, email)).toBe(expected);
  });

  it('answers at once on many wildcards', () => {
    const started = Date.now();
    expect(
      matchesEmailPattern(`${'*a'.repeat(30)}*b`, `${'a'.repeat(250)}@x`),
    ).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it.each(['', '   ', '.ext', 'john ext*', '*@*@*', `*${'a'.repeat(300)}`])(
    'refuses %j',
    pattern => {
      expect(emailPatternProblem(pattern)).toEqual(expect.any(String));
    },
  );

  it.each([
    'regex:.*\\.ext@.*',
    'REGEX:ext@*',
    '.*\\.ext@.*',
    '(*.ext|*.x)@*',
    '*.ext@*|*.x@*',
    '[^@]*.ext@*',
    '*.ext{2}@*',
    '*.ext@*,*.x@*',
    '^*.ext@*',
    '*.ext@*$',
    '.*@example.com',
    '.+ext@*',
    '/*ext*/',
  ])('refuses the regular expression %j and shows the wildcard form', p => {
    expect(emailPatternProblem(p)).toMatch(
      /regular expressions are not supported.*\*\.ext@\*/,
    );
    expect(matchesEmailPattern(p, 'john.ext@example.com')).toBe(false);
  });

  it.each(['*.ext*', '*.ext@*', 'jane@example.com', '*+ext@*', '*.ext.*@*'])(
    'accepts %j',
    pattern => {
      expect(emailPatternProblem(pattern)).toBeUndefined();
    },
  );
});

describe('recogniseExternal', () => {
  const rules = [
    { attribute: 'employeeType', values: ['Contractor', 'Y'] },
    { attribute: 'company', values: ['partner'] },
  ];

  it('is external as soon as one pattern matches', () => {
    expect(
      recogniseExternal(
        { externalEmailPatterns: ['*@partner.example.com', '*.ext@*'] },
        'john.ext@example.com',
      ),
    ).toMatchObject({
      status: 'external',
      matchedBy: ['policy.accounts.externalEmailPatterns[1]'],
    });
  });

  it('keeps the suffix of the local part', () => {
    expect(
      recogniseExternal(
        { externalEmailSuffix: '.ext' },
        'john.ext@example.com',
      ),
    ).toMatchObject({
      status: 'external',
      matchedBy: ['policy.accounts.externalEmailSuffix'],
    });
  });

  it('is external as soon as one rule matches, trimmed and whatever the case', () => {
    expect(
      recogniseExternal(
        { externalDirectoryRules: rules },
        'jane.doe@example.com',
        account({ employeeType: '  contractor ', company: 'Example' }),
      ),
    ).toMatchObject({
      status: 'external',
      matchedBy: ['policy.accounts.externalDirectoryRules[0] (employeeType)'],
    });
  });

  it('looks at every value of a multi-valued attribute', () => {
    expect(
      recogniseExternal(
        { externalDirectoryRules: rules },
        'jane.doe@example.com',
        account({ employeeType: ['staff', 'y'] }),
      ).status,
    ).toBe('external');
  });

  it('does not take an inherited property for an attribute', () => {
    expect(
      recogniseExternal(
        {
          externalDirectoryRules: [
            { attribute: 'toString', values: ['x'], internalValues: ['y'] },
          ],
        },
        'jane.doe@example.com',
        account({}),
      ).status,
    ).toBe('unknown');
  });

  it('without internal values: an undeclared or missing value blocks nothing and is reported', () => {
    const r = recogniseExternal(
      { externalDirectoryRules: rules },
      'jane.doe@example.com',
      account({ employeeType: 'Staff' }),
    );
    expect(r.status).toBe('internal');
    expect(r.saidInternal).toBe(false);
    expect(r.unrecognised).toEqual([
      {
        setting: 'policy.accounts.externalDirectoryRules[0] (employeeType)',
        value: 'staff',
      },
      {
        setting: 'policy.accounts.externalDirectoryRules[1] (company)',
        value: '',
      },
    ]);
  });

  it.each([
    ['a declared internal value', { employeeType: ' Employee ' }, 'internal'],
    ['another value', { employeeType: 'apprentice' }, 'unknown'],
    ['no value', {}, 'unknown'],
    ['an empty value', { employeeType: ' ' }, 'unknown'],
    [
      'one value of two undeclared',
      { employeeType: ['employee', 'z'] },
      'unknown',
    ],
    ['an external value', { employeeType: 'contractor' }, 'external'],
  ])('with internal values, %s is %s', (_n, attributes, status) => {
    const r = recogniseExternal(
      {
        externalDirectoryRules: [
          {
            attribute: 'employeeType',
            values: ['contractor'],
            internalValues: ['employee'],
          },
        ],
      },
      'jane.doe@example.com',
      account(attributes),
    );
    expect(r.status).toBe(status);
    expect(r.saidInternal).toBe(status === 'internal');
    expect(r.unknownBy).toEqual(
      status === 'unknown'
        ? ['policy.accounts.externalDirectoryRules[0] (employeeType)']
        : [],
    );
  });

  it('judges the rules of one attribute together', () => {
    const policy = {
      externalDirectoryRules: [
        { attribute: 't', values: ['c'], internalValues: ['e'] },
        { attribute: 't', values: ['x'] },
      ],
    };
    const of = (t: string) =>
      recogniseExternal(policy, 'a@example.com', account({ t }));
    expect(of('x').status).toBe('external');
    expect(of('e').status).toBe('internal');
    expect(of('e').unrecognised).toEqual([]);
  });

  it('cannot judge a directory rule without an account', () => {
    expect(
      recogniseExternal(
        {
          externalDirectoryRules: [
            { attribute: 't', values: ['c'], internalValues: ['e'] },
          ],
        },
        'jane.doe@example.com',
      ),
    ).toMatchObject({ status: 'internal', saidInternal: false });
  });

  it('reports no undeclared value of an account something else makes external', () => {
    const r = recogniseExternal(
      {
        externalEmailPatterns: ['*.ext@*'],
        externalDirectoryRules: rules,
        externalFlagAttribute: FLAG,
      },
      'john.ext@example.com',
      account({ employeeType: 'staff', [FLAG]: 'maybe' }),
    );
    expect(r).toMatchObject({ status: 'external', unrecognised: [] });
  });

  it('keeps the directory flag', () => {
    expect(
      recogniseExternal(
        { externalFlagAttribute: FLAG },
        'jane.doe@example.com',
        account({ [FLAG]: 'true' }, { isExternal: true }),
      ),
    ).toMatchObject({
      status: 'external',
      matchedBy: ['directory.fieldMapping.isExternal'],
    });
  });

  it.each([
    ['contractor', 1],
    ['Y', 1],
    ['false', 0],
    ['No', 0],
    ['0', 0],
    ['', 0],
  ])('reports a flag value %j it does not know', (value, reported) => {
    const r = recogniseExternal(
      { externalFlagAttribute: FLAG },
      'jane.doe@example.com',
      account({ [FLAG]: value }, { isExternal: false }),
    );
    expect(r.status).toBe('internal');
    expect(r.unrecognised).toHaveLength(reported);
  });

  it('lets a rule declare what the flag attribute means', () => {
    const r = recogniseExternal(
      {
        externalFlagAttribute: FLAG,
        externalDirectoryRules: [
          { attribute: FLAG, values: ['Y'], internalValues: ['N'] },
        ],
      },
      'jane.doe@example.com',
      account({ [FLAG]: 'n' }, { isExternal: false }),
    );
    expect(r).toMatchObject({ status: 'internal', unrecognised: [] });
  });
});

/** A real address: dot-atoms before the `@` (RFC 5322 §3.2.3), host labels after it. */
const ADDRESS =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~\u0080-\uffff-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~\u0080-\uffff-]+)*@[\p{L}\p{N}\p{M}_]([\p{L}\p{N}\p{M}_-]*[\p{L}\p{N}\p{M}_])?(\.[\p{L}\p{N}\p{M}_]([\p{L}\p{N}\p{M}_-]*[\p{L}\p{N}\p{M}_])?)*$/u;

describe('patterns and suffixes that can match nobody', () => {
  it.each([
    '@partner.example.com',
    '*.ext@',
    '*@.partner.example.com',
    '*@*.partner.example.com.',
    '*@partner..example.com',
    '*@-partner.example.com',
    '.ext@*',
    '*.ext.@*',
    '*..ext@*',
    '"*.ext@*"',
    "'*.ext@*'",
    '*.ext@*;',
    '*.ext@*;*.x@*',
    '<*.ext@*>',
    'mailto:*.ext@*',
    '*.ext;',
    '"*.ext*"',
    '*.ext.',
    '.ext*',
    '*.@*',
  ])('refuses %j, showing the right form', pattern => {
    expect(emailPatternProblem(pattern)).toMatch(
      /can match no address.*\*@partner\.example\.com/,
    );
  });

  // One real address for each accepted pattern.
  it.each<[string, string]>([
    ['*', 'john@example.com'],
    ['*.test', 'john@example.test'],
    ['*.ext*', 'john.ext@example.com'],
    ['*.ext@*', 'john.ext@example.com'],
    ['*@partner.example.com', 'john@partner.example.com'],
    ['*@*.partner.example.com', 'john@a.partner.example.com'],
    ['*@partner.*', 'john@partner.test'],
    ['*@*', 'john@example.com'],
    ['john*', 'john@example.com'],
    ["*o'brien@*", "o'brien@example.com"],
    ["'*@example.com", "'john@example.com"],
    ['*+ext@*', 'john+ext@example.com'],
    ['*-ext@*', 'john-ext@example.com'],
    ['*.intérim@*', 'jane.intérim@example.com'],
    ['*@société.example', 'jane@société.example'],
    ['*@*_ad.example.com', 'jane@corp_ad.example.com'],
    ['jane.*@*', 'jane.doe@example.com'],
    ['*.ext*@*.example.com', 'john.ext@a.example.com'],
  ])('%j against %j', (pattern, address) => {
    expect(emailPatternProblem(pattern)).toBeUndefined();
    expect(address).toMatch(ADDRESS);
    expect(matchesEmailPattern(pattern, address)).toBe(true);
  });

  it('refuses a short pattern exactly when no address matches it', () => {
    const words = (letters: string[], max: number) => {
      const out = [''];
      for (let from = 0, n = 0; n < max; n++) {
        const to = out.length;
        for (let i = from; i < to; i++)
          for (const l of letters) out.push(out[i] + l);
        from = to;
      }
      return out;
    };
    const letters = ['a', '.', '-', '@', ';', "'"];
    const addresses = words(letters, 7).filter(a => ADDRESS.test(a));
    const wrong = words([...letters, '*'], 4).filter(pattern => {
      const problem = emailPatternProblem(pattern);
      // Refused for another reason: neither * nor @.
      if (problem && !problem.startsWith('can match no address')) return false;
      // test: patterns are generated by the test
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
      const glob = new RegExp(
        `^${pattern.replace(/\./g, '\\.').replace(/\*/g, '.*')}$`,
      );
      return !!problem === addresses.some(a => glob.test(a));
    });
    expect(wrong).toEqual([]);
  });
});
