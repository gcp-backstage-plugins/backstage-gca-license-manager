export interface Config {
  /**
   * Configuration of the GCA license manager (docs/spec §10, templates/app-config.example.yaml). Read and validated
   * at start by `readGcaConfig` (-common): a wrong value is logged by its key and replaced by its default; a
   * placeholder link in production stops the start.
   */
  gcaLicenseManager?: {
    /**
     * Shadow mode (SUITE.md §5): every external write (license assign / unassign, group add / remove, e-mail) is
     * logged and audited as `shadow_skip` instead of being sent. Absent = true (fail safe); `true` or `false` only (also as strings), anything else stops the start. `false` with a simulated `gcp.mode` or `credentials.mode` stops the start.
     * @visibility backend
     */
    shadowMode?: boolean;
    /** @visibility backend */
    gcp?: {
      mode?: 'live' | 'simulated';
      billingAccountId?: string;
      quotaProject?: string;
      offerServices?: string[];
      orderMatchPattern?: string;
      orderIds?: string[];
      unitPricePerSeatMonthly?: number;
      currency?: string;
      /** Seats of the simulated order (`mode: simulated`). */
      simulatedSeats?: number;
    };
    /** Who adds the user to the IAM bundle groups (spec §7.3). @visibility backend */
    credentials?: {
      mode?: 'cloud-identity-groups' | 'none' | 'simulated';
      groups?: string[];
      reconcileMaxChangesPerRun?: number;
    };
    /** Directory source (spec §8.1). @visibility backend */
    directory?: {
      mode?: 'gcp-core' | 'simulated';
      timeoutMs?: number;
      fieldMapping?: {
        [field in
          | 'status'
          | 'eligibilityCode'
          | 'businessUnit'
          | 'division'
          | 'site'
          | 'country'
          | 'jobTitle'
          | 'managerName'
          | 'costCenter'
          | 'isExternal']?: string;
      };
      simulatedCode?: string;
    };
    /**
     * The administrators, told by e-mail about requests (super admins excluded). Each entry is a catalog group
     * reference (`group:default/name`, members read from the catalog) or a Cloud Identity group e-mail (members
     * read through the gcp-core groups client); nested groups are followed. @visibility backend
     */
    roles?: {
      adminGroups?: string[];
      superAdminGroups?: string[];
    };
    /** Each notification can be switched off (spec §10). @visibility backend */
    notifications?: {
      events?: { [event: string]: boolean };
    };
    /** @visibility backend */
    policy?: {
      durations?: Array<{ code: string; label: string; days: number }>;
      defaultDuration?: string;
      renewalWindowDays?: number;
      unusedDays?: number;
      /** Share (0 to 1) of the active licenses one purge run may reclaim for inactivity; default 0.25. */
      reclaimMaxShare?: number;
      idleWarningDays?: number;
      /**
       * Days before the planned end that send a reminder, each once; none for a window already open at assignment,
       * nor again after a renewal that keeps the license inside the window of the reminder already sent.
       */
      expiryReminderDays?: number[];
      escalationTimeoutDays?: number;
      bufferMaxAttempts?: number;
      /** External accounts, never approved automatically: one match is enough (HOW_TO_INTEGRATE.md). */
      accounts?: {
        /**
         * Suffix of the local part of an external address; empty = no suffix rule. One that can end no name (`*`,
         * `@`, quotes, spaces inside): the start stops.
         */
        externalEmailSuffix?: string;
        /**
         * Patterns on the whole address, any case: `*` any characters, all else literal; `...@*` keeps a pattern on
         * the local part. Regular expressions are not supported. Invalid: the start stops.
         */
        externalEmailPatterns?: string[];
        /**
         * Rules on the directory attributes, values trimmed and compared without case. With `internalValues`, a
         * value in neither list is not approved automatically. Invalid: the start stops.
         */
        externalDirectoryRules?: Array<{
          attribute: string;
          values: Array<string | number | boolean>;
          internalValues?: Array<string | number | boolean>;
        }>;
      };
      eligibility?: {
        codeLabel?: string;
        codePattern?: string;
        allowedAccountStatuses?: string[];
        allowedBusinessUnits?: string[];
        requireTrainingAttestation?: boolean;
      };
      directoryRecheck?: {
        enabled?: boolean;
        maxPerRun?: number;
        concurrency?: number;
        /** Read but has no effect yet: the re-check only flags, it never revokes (decision #44). */
        autoRevokeLeavers?: boolean;
      };
      questions?: Array<{
        id: string;
        label: string;
        type: 'select' | 'text' | 'textarea';
        required?: boolean;
        options?: string[];
        minLength?: number;
        maxLength?: number;
      }>;
    };
    /**
     * Scheduled jobs (spec §7.4). Each job is enabled by default on its built-in schedule; `cron` (5 or 6 fields)
     * replaces that schedule.
     */
    jobs?: {
      [name in
        | 'buffer-retry'
        | 'queue'
        | 'subscription-refresh'
        | 'purge'
        | 'directory-recheck'
        | 'housekeeping']?: { enabled?: boolean; cron?: string };
    };
    /** Days kept by the housekeeping job (defaults 10, 30, 90). */
    retention?: {
      apiCallsDays?: number;
      jobRunsDays?: number;
      /**
       * The journal also tells the purge which expiry reminder and which shadow-skipped removal were already sent:
       * keep it at least as long as the largest `policy.expiryReminderDays` (and as long as shadow mode lasts), else a
       * reminder or a removal notice is sent again once its row is deleted.
       */
      notificationsDays?: number;
    };
    /** Absolute https URLs; empty = hidden. @visibility backend */
    links?: {
      userGuide?: string;
      adminGuide?: string;
      training?: string;
      ideSetupGuide?: string;
      usagePolicy?: string;
      help?: string;
      support?: string;
    };
  };
}
