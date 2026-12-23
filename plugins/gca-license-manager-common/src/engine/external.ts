/**
 * How an account is recognised as external (contractor), issue #117. One function for every place it matters: an
 * external account is never approved automatically.
 */
import type { DirectoryAccount } from './eligibility';

/** A rule on one attribute of the directory answer. */
export interface ExternalDirectoryRule {
  attribute: string;
  /** Any of these values makes the account external. */
  values: string[];
  /** When given, a value that is in neither list is unknown: an administrator decides. */
  internalValues?: string[];
}

/** The `gcaLicenseManager.policy.accounts` settings, and the attribute mapped to the directory's external flag. */
export interface ExternalAccountPolicy {
  /** Suffix of the local part of an external account's e-mail; empty disables the rule. */
  externalEmailSuffix?: string;
  /** See `matchesEmailPattern`. */
  externalEmailPatterns?: string[];
  externalDirectoryRules?: ExternalDirectoryRule[];
  /** `directory.fieldMapping.isExternal`. */
  externalFlagAttribute?: string;
}

export interface ExternalRecognition {
  /** `unknown`: a rule with internal values got a value it does not declare. */
  status: 'external' | 'internal' | 'unknown';
  /** The settings that matched; they name keys and attributes, never a value. */
  matchedBy: string[];
  /** The settings whose value is not declared, when `status` is `unknown`. */
  unknownBy: string[];
  /** The directory gave a value declared as internal. */
  saidInternal: boolean;
  /**
   * Values no setting declares and that block nothing, for one warning each. The value is directory data: it must
   * not be logged or stored.
   */
  unrecognised: { setting: string; value: string }[];
}

/** Values of the mapped external flag that make an account external. */
export const EXTERNAL_FLAG_VALUES = ['true', 'yes', '1'];
export const INTERNAL_FLAG_VALUES = ['false', 'no', '0'];
const FLAG_SETTING = 'directory.fieldMapping.isExternal';

const REGEX_PREFIX = 'regex:';
const PATTERN_MAX = 254;

const normalize = (v: unknown) =>
  String(v).trim().toLowerCase().normalize('NFC');

const anchored = (source: string) => new RegExp(`^(?:${source})$`, 'i');

/** Why a pattern is refused, or `undefined`. The message never holds the pattern. */
export function emailPatternProblem(pattern: string): string | undefined {
  const p = pattern.trim();
  if (p === '') return 'empty pattern';
  if (p.length > PATTERN_MAX) return `longer than ${PATTERN_MAX} characters`;
  if (p.startsWith(REGEX_PREFIX)) {
    const source = p.slice(REGEX_PREFIX.length);
    if (source === '') return 'empty regular expression';
    try {
      // Alone first: `a)|(?:b` compiles only inside the anchoring group, which it would leave.
      RegExp(source);
      anchored(source);
    } catch {
      return 'not a valid regular expression';
    }
    return undefined;
  }
  if (/\s/.test(p)) return 'holds a space';
  if (p.split('@').length > 2) return 'holds more than one @';
  if (!p.includes('*') && !p.includes('@'))
    return 'can match no address: the pattern covers the whole address, add *';
  return undefined;
}

/** `*` is any run of characters; linear, whatever the number of `*`. */
function wildcardMatches(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (pattern[p] === '*') {
      star = p++;
      mark = t;
    } else if (pattern[p] === text[t]) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

/**
 * Whether a pattern covers the whole address, whatever the case: `*` any characters (`@` and `.` included), all else
 * literal; `regex:<expression>` for a regular expression, anchored on both ends. An address holds one `@`, so
 * `...@*` keeps a pattern on the local part and `*@...` on the domain.
 */
export function matchesEmailPattern(pattern: string, email: string): boolean {
  if (emailPatternProblem(pattern)) return false;
  const p = pattern.trim();
  const address = email.trim().toLowerCase();
  return p.startsWith(REGEX_PREFIX)
    ? anchored(p.slice(REGEX_PREFIX.length)).test(address)
    : wildcardMatches(p.toLowerCase(), address);
}

function matchedByEmail(
  policy: ExternalAccountPolicy,
  email: string,
): string[] {
  const out: string[] = [];
  const suffix = (policy.externalEmailSuffix ?? '').toLowerCase();
  const local = email.trim().toLowerCase().split('@')[0];
  // oracle: internal/policy/policy.go:158-162
  if (suffix !== '' && local.endsWith(suffix))
    out.push('policy.accounts.externalEmailSuffix');
  (policy.externalEmailPatterns ?? []).forEach((pattern, i) => {
    if (matchesEmailPattern(pattern, email))
      out.push(`policy.accounts.externalEmailPatterns[${i}]`);
  });
  return out;
}

/** The non-empty values of an attribute, normalised. */
function valuesOf(
  attributes: Record<string, unknown> | undefined,
  name: string,
): string[] {
  if (!attributes || !Object.prototype.hasOwnProperty.call(attributes, name))
    return [];
  const raw = attributes[name];
  return (Array.isArray(raw) ? raw : [raw])
    .filter(v => v !== undefined && v !== null)
    .map(normalize)
    .filter(v => v !== '');
}

/**
 * External as soon as one e-mail pattern, the suffix, the directory's flag or one directory rule matches. Without an
 * account (not looked up, or unknown to the directory) only the e-mail is judged. The rules of one attribute are
 * judged together: their external values and their internal values add up.
 */
export function recogniseExternal(
  policy: ExternalAccountPolicy,
  email: string,
  account?: DirectoryAccount | null,
): ExternalRecognition {
  const matchedBy = matchedByEmail(policy, email);
  const unknownBy: string[] = [];
  const unrecognised: ExternalRecognition['unrecognised'] = [];
  let saidInternal = false;
  if (account) {
    if (account.isExternal === true) matchedBy.push(FLAG_SETTING);
    const byAttribute = new Map<
      string,
      { setting: string; external: Set<string>; internal: Set<string> }[]
    >();
    (policy.externalDirectoryRules ?? []).forEach((rule, i) => {
      const rules = byAttribute.get(rule.attribute) ?? [];
      rules.push({
        setting: `policy.accounts.externalDirectoryRules[${i}] (${rule.attribute})`,
        external: new Set(rule.values.map(normalize)),
        internal: new Set((rule.internalValues ?? []).map(normalize)),
      });
      byAttribute.set(rule.attribute, rules);
    });
    const flag = policy.externalFlagAttribute;
    for (const [attribute, rules] of byAttribute) {
      const values = valuesOf(account.rawAttributes, attribute);
      const isFlag = attribute === flag;
      const external = (v: string) => rules.some(r => r.external.has(v));
      const internal = (v: string) =>
        rules.some(r => r.internal.has(v)) ||
        (isFlag && INTERNAL_FLAG_VALUES.includes(v));
      const matching = rules.filter(r => values.some(v => r.external.has(v)));
      if (matching.length > 0) {
        matchedBy.push(...matching.map(r => r.setting));
        continue;
      }
      const undeclared = values.filter(
        v =>
          !external(v) &&
          !internal(v) &&
          !(isFlag && EXTERNAL_FLAG_VALUES.includes(v)),
      );
      const strict = rules.filter(r => r.internal.size > 0);
      if (strict.length > 0) {
        if (values.length === 0 || undeclared.length > 0)
          unknownBy.push(...strict.map(r => r.setting));
        else saidInternal = true;
      } else if (values.length === 0) {
        unrecognised.push(
          ...rules.map(r => ({ setting: r.setting, value: '' })),
        );
      } else {
        unrecognised.push(
          ...undeclared.map(value => ({ setting: rules[0].setting, value })),
        );
      }
    }
    if (flag && !byAttribute.has(flag)) {
      for (const value of valuesOf(account.rawAttributes, flag)) {
        if (INTERNAL_FLAG_VALUES.includes(value)) saidInternal = true;
        else if (!EXTERNAL_FLAG_VALUES.includes(value))
          unrecognised.push({ setting: FLAG_SETTING, value });
      }
    }
  }
  let status: ExternalRecognition['status'] = 'internal';
  if (matchedBy.length > 0) status = 'external';
  else if (unknownBy.length > 0) status = 'unknown';
  return {
    status,
    matchedBy,
    unknownBy: status === 'unknown' ? unknownBy : [],
    saidInternal: status === 'internal' && saidInternal,
    unrecognised,
  };
}
