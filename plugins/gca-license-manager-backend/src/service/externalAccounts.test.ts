import { ExternalValueWarnings } from './externalAccounts';

describe('ExternalValueWarnings', () => {
  it('warns again about a value a day after, not before', () => {
    let at = Date.UTC(2030, 0, 1);
    const warn = jest.fn();
    const warnings = new ExternalValueWarnings({ warn }, () => new Date(at));
    const report = () =>
      warnings.report({
        status: 'internal',
        matchedBy: [],
        unknownBy: [],
        saidInternal: false,
        unrecognised: [{ setting: 'a setting', value: 'x' }],
      });
    report();
    at += 24 * 60 * 60 * 1000 - 1;
    report();
    expect(warn).toHaveBeenCalledTimes(1);
    at += 1;
    report();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
