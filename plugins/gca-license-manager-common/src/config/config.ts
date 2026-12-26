/**
 * Reader of the `gcaLicenseManager` configuration (spec §10, templates/app-config.example.yaml).
 *
 * A wrong value is reported by its key, never by its value, and replaced by its default so that the rest of the
 * plugin still starts; a placeholder link in production is fatal (SUITE.md §5). Link rules ported from the oracle
 * (ADR 0003): internal/policy/policy.go:100-134 at 1cb8855.
 */
import {
  configBoolean,
  configNumber,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { z } from 'zod';
import { emailPatternProblem, emailSuffixProblem } from '../engine/external';
import { GCA_EVENTS, GcaEvent } from '../notifications/templates';

const ROOT = 'gcaLicenseManager';

/** Fields of a directory account (spec §8.1) read from gcp-core attributes. */
export const DIRECTORY_FIELDS = [
  'status',
  'eligibilityCode',
  'businessUnit',
  'division',
  'site',
  'country',
  'jobTitle',
  'managerName',
  'costCenter',
  'isExternal',
] as const;
export type DirectoryField = (typeof DIRECTORY_FIELDS)[number];
const PLACEHOLDER_DOMAINS = ['example.com', 'example.org', 'example.net'];

export const LINK_KEYS = [
  'userGuide',
  'adminGuide',
  'training',
  'ideSetupGuide',
  'usagePolicy',
  'help',
  'support',
] as const;
export type LinkKey = (typeof LINK_KEYS)[number];

/** Checks one link: empty (hidden) or an absolute https URL, outside the placeholder domains in production. */
export function validateLink(
  key: string,
  raw: string,
  opts: { production: boolean },
): { value: string; issue?: string } {
  const value = raw.trim();
  if (value === '') return { value };
  const path = `${ROOT}.links.${key}`;
  let url: URL | undefined;
  try {
    url = /^https:\/\/[^/?#]/i.test(value) ? new URL(value) : undefined;
  } catch {
    url = undefined;
  }
  const host = url?.hostname.toLowerCase().replace(/\.$/, '') ?? '';
  if (!url || url.protocol !== 'https:' || host === '') {
    return { value: '', issue: `${path}: not an absolute https URL` };
  }
  const placeholder = PLACEHOLDER_DOMAINS.find(
    d => host === d || host.endsWith(`.${d}`),
  );
  if (placeholder && opts.production) {
    return {
      value: '',
      issue: `${path}: points to the placeholder domain ${placeholder}; set the real URL or leave the link empty`,
    };
  }
  return { value };
}

const regex = z.string().refine(
  s => {
    try {
      // operator-configured expression, only compiled to validate it
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
      return RegExp(s) instanceof RegExp;
    } catch {
      return false;
    }
  },
  { message: 'not a valid regular expression' },
);
// Strict booleans and numbers from gcp-core (a real value, or exactly "true"/"false" / a plain decimal string, as
// `${ENV_VAR}` gives; anything else is an issue). A malformed boolean is fatal (review LOT-001 finding 1: a switch
// such as `shadowMode` never falls back silently).
// Their input type is `unknown`, so a block default is written `{} as never` (`prefault` parses it).
const bool = configBoolean;
const days = (d: number) => configNumber(d, { min: 0, int: true });
const posInt = (d: number) => configNumber(d, { min: 1, int: true });

// External accounts (issue #117). No message holds a pattern or a value.
const emailPatternsSchema = z
  .array(z.string().trim())
  .superRefine((patterns, ctx) => {
    patterns.forEach((pattern, i) => {
      const problem = emailPatternProblem(pattern);
      if (problem)
        ctx.addIssue({ code: 'custom', message: `item ${i + 1}: ${problem}` });
    });
  });
const emailSuffixSchema = z
  .string()
  .trim()
  .superRefine((suffix, ctx) => {
    const problem = emailSuffixProblem(suffix);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });
const attributeValues = z
  .array(
    z
      .union([z.string(), z.number(), z.boolean()])
      .transform(v => String(v).trim())
      .pipe(z.string().min(1)),
  )
  .min(1);
// Strict: a misspelt `internalValues` must not be dropped in silence.
const externalRuleSchema = z
  .strictObject({
    attribute: z.string().trim().min(1),
    values: attributeValues,
    internalValues: attributeValues.optional(),
  })
  .refine(
    r => {
      const external = new Set(r.values.map(v => v.toLowerCase()));
      return !r.internalValues?.some(v => external.has(v.toLowerCase()));
    },
    { message: 'a value is both external and internal' },
  );

const durationSchema = z.object({
  code: z.string().min(1),
  label: z.string().min(1),
  days: posInt(0),
});
const questionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(['select', 'text', 'textarea']),
  required: bool(false),
  options: z.array(z.string()).optional(),
  minLength: days(0).optional(),
  maxLength: posInt(0).optional(),
});

/** Every key with its default (absent key = default; backward compatible). */
/** The scheduled jobs of spec §7.4; their default schedules live in the backend. */
export const GCA_JOB_NAMES = [
  'buffer-retry',
  'queue',
  'subscription-refresh',
  'purge',
  'directory-recheck',
  'housekeeping',
] as const;
export type GcaJobName = (typeof GCA_JOB_NAMES)[number];

// A crontab line of 5 fields (6 with seconds), as the Backstage scheduler takes it.
const jobSchema = z
  .object({
    enabled: bool(true),
    cron: z
      .string()
      .regex(/^\S+(\s+\S+){4,5}$/, 'not a cron expression of 5 or 6 fields')
      .optional(),
  })
  .prefault({} as never);

/** A catalog group (`group:namespace/name`) or a Cloud Identity group e-mail. */
const roleGroup = z
  .string()
  .regex(
    /^(group:\S+|[^\s@:]+@[^\s@]+)$/i,
    'not a catalog group reference (group:default/name) nor a group e-mail',
  );

const schema = z.object({
  shadowMode: bool(true),
  gcp: z
    .object({
      mode: z.enum(['live', 'simulated']).default('simulated'),
      billingAccountId: z.string().default(''),
      quotaProject: z.string().default(''),
      offerServices: z.array(z.string().min(1)).default([]),
      orderMatchPattern: regex.default('gemini.*code.*assist'),
      orderIds: z.array(z.string().min(1)).default([]),
      unitPricePerSeatMonthly: configNumber(0, { min: 0 }),
      currency: z.string().default('USD'),
      /** Seats of the simulated order (`gcp.mode: simulated`). */
      simulatedSeats: configNumber(10, { min: 0, int: true }),
    })
    .prefault({} as never),
  policy: z
    .object({
      durations: z
        .array(durationSchema)
        .min(1)
        .default([
          { code: '7d', label: '7 days', days: 7 },
          { code: '1M', label: '1 month', days: 30 },
          { code: '3M', label: '3 months', days: 90 },
          { code: '6M', label: '6 months', days: 180 },
          { code: '1Y', label: '1 year', days: 365 },
        ]),
      defaultDuration: z.string().default('3M'),
      renewalWindowDays: days(30),
      unusedDays: posInt(7),
      /**
       * Ceiling on the share of the active licenses one purge run may reclaim for inactivity (defect class 1): above
       * it the run reclaims none and reports it, since a usage or directory outage looks like mass inactivity.
       */
      reclaimMaxShare: configNumber(0.25, { min: 0, max: 1 }),
      idleWarningDays: days(5),
      expiryReminderDays: z.array(days(0)).default([30, 7]),
      escalationTimeoutDays: days(15),
      bufferMaxAttempts: posInt(30),
      // Strict: a misspelt key would leave contractors read as internal.
      accounts: z
        .strictObject({
          externalEmailSuffix: emailSuffixSchema.default(''),
          externalEmailPatterns: emailPatternsSchema.default([]),
          externalDirectoryRules: z.array(externalRuleSchema).default([]),
        })
        .prefault({} as never),
      eligibility: z
        .object({
          codeLabel: z.string().default('Eligibility code'),
          codePattern: regex.optional(),
          allowedAccountStatuses: z.array(z.string()).default(['ACTIVE']),
          allowedBusinessUnits: z.array(z.string()).default([]),
          requireTrainingAttestation: bool(false),
        })
        .prefault({} as never),
      directoryRecheck: z
        .object({
          enabled: bool(true),
          maxPerRun: posInt(2000),
          concurrency: posInt(4),
          autoRevokeLeavers: bool(false),
        })
        .prefault({} as never),
      questions: z.array(questionSchema).default([]),
    })
    .prefault({} as never),
  // spec §7.3, §8.3: who adds the user to the IAM bundle groups.
  credentials: z
    .object({
      mode: z
        .enum(['cloud-identity-groups', 'none', 'simulated'])
        .default('simulated'),
      groups: z.array(z.string().min(1)).default([]),
      reconcileMaxChangesPerRun: posInt(200),
    })
    .prefault({} as never),
  // spec §8.1: `gcp-core` reads gcp-core's directory provider (http, ldap, google-workspace, catalog per `gcpCore.directory.mode`).
  directory: z
    .object({
      mode: z.enum(['gcp-core', 'simulated']).default('simulated'),
      timeoutMs: posInt(5000),
      /** Attribute names of the gcp-core `DirectoryAccount.attributes` mapped to the spec §8.1 fields. */
      fieldMapping: z
        .object(
          Object.fromEntries(
            DIRECTORY_FIELDS.map(f => [f, z.string().min(1).default(f)]),
          ) as Record<DirectoryField, z.ZodDefault<z.ZodString>>,
        )
        .prefault({}),
      /** Eligibility code of the simulated accounts, added to the allowlist in simulated mode. */
      simulatedCode: z.string().min(1).default('SIM0001'),
    })
    .prefault({} as never),
  // Who is told about requests (issue #94): catalog group refs or Cloud Identity group e-mails.
  roles: z
    .object({
      adminGroups: z.array(roleGroup).default([]),
      superAdminGroups: z.array(roleGroup).default([]),
    })
    .prefault({} as never),
  // spec §10: each event can be switched off.
  notifications: z
    .object({
      events: z
        .object(
          Object.fromEntries(GCA_EVENTS.map(e => [e, bool(true)])) as Record<
            GcaEvent,
            ReturnType<typeof bool>
          >,
        )
        .prefault({} as never),
    })
    .prefault({} as never),
  jobs: z
    .object(
      Object.fromEntries(GCA_JOB_NAMES.map(n => [n, jobSchema])) as Record<
        GcaJobName,
        typeof jobSchema
      >,
    )
    .prefault({} as never),
  retention: z
    .object({
      apiCallsDays: posInt(10),
      jobRunsDays: posInt(30),
      notificationsDays: posInt(90),
    })
    .prefault({} as never),
  links: z
    .object(
      Object.fromEntries(
        LINK_KEYS.map(k => [k, z.string().default('')]),
      ) as Record<LinkKey, z.ZodDefault<z.ZodString>>,
    )
    .prefault({} as never),
});

export type GcaConfig = z.output<typeof schema>;

export interface ConfigIssue {
  /** Full key, e.g. `gcaLicenseManager.policy.unusedDays`. */
  path: string;
  message: string;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Removes the value at `path` so that the default applies. */
function drop(obj: unknown, path: PropertyKey[]): boolean {
  let cur: unknown = obj;
  for (const key of path.slice(0, -1)) {
    if (!isObject(cur) && !Array.isArray(cur)) return false;
    // follows the path of a validation issue of the operator's configuration, assigns nothing
    // nosemgrep: javascript.lang.security.audit.prototype-pollution.prototype-pollution-loop.prototype-pollution-loop
    cur = (cur as Record<PropertyKey, unknown>)[key];
  }
  const last = path[path.length - 1];
  if (Array.isArray(cur) || isObject(cur)) {
    if (typeof last === 'number' || !Array.isArray(cur)) {
      delete (cur as Record<PropertyKey, unknown>)[last];
      return true;
    }
  }
  return false;
}

/**
 * Reads the raw `gcaLicenseManager` block (`config.getOptional('gcaLicenseManager')`). Never throws: wrong values are
 * listed in `issues` and replaced by their default; `fatal` is set when the plugin must not start.
 */
export function readGcaConfig(
  raw: unknown,
  opts: { production: boolean },
): { config: GcaConfig; issues: ConfigIssue[]; fatal: boolean } {
  const input: unknown =
    raw === undefined || raw === null ? {} : structuredClone(raw);
  const issues: ConfigIssue[] = [];
  let malformedBoolean = false;
  let parsed = schema.safeParse(input);
  for (let round = 0; !parsed.success && round < 50; round++) {
    let progressed = false;
    for (const issue of parsed.error.issues) {
      // An issue on an array item drops the whole array: a partial list is never a correct default.
      const cut = issue.path.findIndex(p => typeof p === 'number');
      const path = cut >= 0 ? issue.path.slice(0, cut) : issue.path;
      const key = [ROOT, ...path.map(String)].join('.');
      if (!issues.some(i => i.path === key))
        issues.push({ path: key, message: issue.message });
      if (
        issue.code === 'invalid_type' &&
        (issue as { expected?: string }).expected === 'boolean'
      )
        malformedBoolean = true;
      progressed =
        path.length > 0 ? drop(input, path) || progressed : progressed;
    }
    if (!progressed) break;
    parsed = schema.safeParse(input);
  }
  const config = parsed.success ? parsed.data : schema.parse({});
  // Dropping a wrong list of external accounts would approve them: the start stops instead.
  let fatal =
    !parsed.success ||
    malformedBoolean ||
    issues.some(i => /\.policy\.accounts(\..*)?$/.test(i.path));

  if (
    !config.policy.durations.some(d => d.code === config.policy.defaultDuration)
  ) {
    issues.push({
      path: `${ROOT}.policy.defaultDuration`,
      message: 'not one of policy.durations',
    });
    config.policy.defaultDuration = config.policy.durations[0].code;
  }
  // Coordinator defect class 6: with shadow mode off, a simulated writer would report grants that never happened.
  if (!config.shadowMode) {
    if (config.gcp.mode === 'simulated') {
      issues.push({
        path: `${ROOT}.gcp.mode`,
        message:
          'simulated while shadowMode is false: use live, or turn shadowMode on',
      });
      fatal = true;
    }
    if (config.credentials.mode === 'simulated') {
      issues.push({
        path: `${ROOT}.credentials.mode`,
        message:
          'simulated while shadowMode is false: choose a real provider, or turn shadowMode on',
      });
      fatal = true;
    }
  }
  for (const key of LINK_KEYS) {
    const r = validateLink(key, config.links[key], opts);
    config.links[key] = r.value;
    if (r.issue) {
      issues.push({ path: `${ROOT}.links.${key}`, message: r.issue });
      if (opts.production) fatal = true;
    }
  }
  return { config, issues, fatal };
}
