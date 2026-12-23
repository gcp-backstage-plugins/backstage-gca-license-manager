# How to integrate backstage-gca-license-manager into your Backstage

> **Status: skeleton, pre-alpha.** The structure and the checks below are stable; what depends on code not written
> yet is marked `🚧 Planned`. Nothing in this playbook may be filled in from memory: each lot
> ([docs/LOTS.md](docs/LOTS.md)) adds its part and cites its sources.

This is a playbook for a **human platform engineer** and for a **coding agent** working on their behalf, in the
repository of the company that owns the Backstage instance and the Gemini Code Assist (GCA) subscription. Follow the
phases in order. Each step has the same shape: **Inputs**, **Do**, **Outputs**, **Stop and ask the operator if**.

Rules for the agent, all phases:

- You are in the **adopter's** repository, not in this one. Write only files the step names, on a branch, in a draft PR.
- Never write a credential (key, token, client secret) in a file, a PR, a comment or a log. Google access uses the
  backend's attached identity (ADC / Workload Identity); other secrets come from the company's secret store as
  environment variables (`${VAR}` in `app-config.yaml`).
- Never guess a billing account, an order, a group, a project or a permission: read it from the infrastructure, or ask.
- **Shadow mode first**: the plugin starts with `gcaLicenseManager.shadowMode: true`; it reads Google and writes
  nothing to Google until the operator switches it off (Phase 6).
- **Upstream first** (SUITE.md §7): a problem, a missing hook or a hard-coded value is reported upstream (Phase 7)
  before any local patch; a local patch without an upstream issue is a defect of the integration.
- Keep a short log of what you found and decided; Phase 7 reports from it.

## Overview

| Phase | Goal                      | Main output                                                        |
| ----- | ------------------------- | ------------------------------------------------------------------ |
| 0     | Prerequisites are met     | A go / no-go from the operator                                     |
| 1     | Inspect                   | A written inventory (no files in the repository yet)               |
| 2     | Configure                 | `gcaLicenseManager` block in `app-config.yaml` (shadow mode on)    |
| 3     | Grant least-privilege IAM | Terraform from `templates/terraform/`, applied by the company's CI |
| 4     | Wire the packages         | Backend and frontend wired (new or legacy frontend system)         |
| 5     | Verify                    | A checklist, all green or explained                                |
| 6     | Leave shadow mode         | The plugin becomes the writer, on the operator's decision          |
| 7     | Report upstream           | An issue here, if anything general came up                         |

## Phase 0. Prerequisites

**Do**: confirm with the operator, in writing:

1. The Backstage instance runs the **New Backend System** on a release compatible with `backstage.json` of this
   repository, on **PostgreSQL** (SQLite is not supported).
2. Sign-in resolves users by **e-mail** (the lowercased e-mail is the license key), and the permission framework is
   enabled with a policy that can grant the `gca.*` permissions to groups.
3. Who owns the billing account of the GCA orders, the Cloud Identity groups, and the IAM changes.
4. Which tool assigns licenses today (it stays the only writer while the plugin runs in shadow mode).

**Stop and ask the operator if**: any answer is missing.

## Phase 1. Inspect

Read only. Record a source for each fact (file, command output, or "told by the operator on <date>").

| Item                                            | How to find it                                                                                                                                | Stop and ask if                                                  |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Backstage release, backend and frontend systems | `backstage.json`, `packages/backend/src/index.ts` (`createBackend`), `packages/app` (`createApp` of `@backstage/frontend-defaults` or legacy) | the backend still uses the legacy system                         |
| Database                                        | `backend.database` in `app-config*.yaml`                                                                                                      | not PostgreSQL                                                   |
| Directory source                                | the catalog `User` entities and their annotations, or an HTTP directory                                                                       | eligibility attributes (status, code, business unit) are unknown |
| Billing account and GCA orders                  | `gcloud billing accounts list`; the operator                                                                                                  | several billing accounts hold GCA orders                         |
| Target groups and projects                      | the IaC of the landing zone                                                                                                                   | no group is bound to `roles/cloudaicompanion.user`               |
| Mail                                            | the company's SMTP relay or Backstage notifications                                                                                           | none is allowed                                                  |

## Phase 2. Configure

**Do**: copy the `gcaLicenseManager` block of [`templates/app-config.example.yaml`](templates/app-config.example.yaml)
into the adopter's `app-config.yaml` (or a production overlay), keep `shadowMode: true`, set `gcp.mode: live` (with
`gcpCore.clients.mode: google`, else gcp-core's authentication stays simulated and Google refuses every call), the
billing account from an environment variable, the directory mode (`gcp-core` reads the directory configured in the
`gcpCore` block; `directory.fieldMapping` names its attributes) and the credentials mode with its `groups`, the administrator groups ([Who is told](#who-is-told-the-administrators)), the links (absolute `https`, empty
= hidden; placeholder domains refuse to start in production), the `retention` days of the operational tables, and the `jobs` schedules only where the built-in ones
do not suit (every job runs once at a time across replicas; _Run now_ needs `gca.superadmin.jobs.trigger`). Every key
is commented in the template.

**Stop and ask the operator if**: an eligibility rule, a duration list or a link is not known.

## Phase 3. Grant least-privilege IAM

**Do**: copy [`templates/terraform/`](templates/terraform/) into the company's IaC, fill its variables, open the change
with the CI job of [`templates/ci/github/`](templates/ci/github/) or [`templates/ci/gitlab/`](templates/ci/gitlab/)
(plan on review, apply from one protected branch, keyless). What each permission is for:
[docs/iam-permissions.md](docs/iam-permissions.md).

**Stop and ask the operator if**: the backend identity would need more than the listed permissions, or the group
owners refuse a MANAGER membership for the backend identity.

## Phase 4. Wire the packages

**Do**: add `@gcp-backstage/backstage-plugin-gca-license-manager-backend` to `packages/backend` and wire it as in
[`templates/backend-wiring.ts`](templates/backend-wiring.ts); add `@gcp-backstage/backstage-plugin-gca-license-manager` to
`packages/app` as in [`templates/frontend-wiring.tsx`](templates/frontend-wiring.tsx): the _My License_ page is served
at `/gca-licenses` (another path through the page extension's `path` setting in the new frontend system, or the
route you choose in the legacy one). Until npm publication the
packages are consumed from git (SUITE.md §2). They depend on `@gcp-backstage/backstage-plugin-gcp-core-common`,
`-node` (backend) and `-react` (frontend) pinned by commit: copy their three lines from the `resolutions` of this
repository's root `package.json` into the `resolutions` of your root `package.json`, so that Yarn resolves them to the
same commit. The backend needs PostgreSQL (it refuses SQLite at start) and runs its migrations on start. Each job
holds a session-level advisory lock on one pool connection for the whole run (no open transaction, so
`idle_in_transaction_session_timeout` does not end it): size the pool for it. If that connection is lost during a run
(killed backend, a proxy or firewall that closes idle connections), the job may run twice at once across replicas;
such a run is recorded `FAILED` ("job lock was lost") in the `job_runs` table.
`🚧 Planned`: the exact install commands land with the first release.

## Phase 5. Verify

- `GET /api/gca-license-manager/v1/health` answers `200` without credentials.
- A signed-in user (with `gca.license.self.read`) gets `200` from `GET /api/gca-license-manager/v1/me/status`;
  their catalog `User` entity needs `spec.profile.email` (the license key is that e-mail, lowercased).
- An admin sees the _Shadow mode_ badge on the _My license_ page while `shadowMode` is on (`GET /v1/me/status`
  reports it to administrators only, so other users never see it).
- The subscriptions history lists the GCA orders of the billing account, and only them (`🚧 Planned`, LOT-004).
- The deviations list matches what the current tool shows (`🚧 Planned`, LOT-003).

## Phase 6. Leave shadow mode

**Do, before going live: add your eligibility codes** ([Eligibility codes](#eligibility-codes)).

**Do**, only on the operator's written decision: stop the previous tool's writes, set `shadowMode: false` (an absent key
keeps shadow mode on; a value other than `true` / `false`, also as a string, stops the start; `false` with a simulated
`gcp.mode` or `credentials.mode` stops the start too). In the same change, set `gcpCore.clients.mode: google` (absent =
`simulated`) and `gcpCore.shadowMode: false`, and use a real directory
([Start checks of a live plugin](#start-checks-of-a-live-plugin)): the group
writes of `cloud-identity-groups` go through gcp-core, which has its own switch (`true` by default, even without a
`gcpCore` block; it also governs what gcp-core itself sends for every plugin of the suite, such as notifications).
Then watch the next `purge` summary (`reclaimAborted` means more
than `policy.reclaimMaxShare` of the licenses looked idle: check the usage source before raising it), the open
deviations and the buffer. From then on a notice that nobody can receive (gcp-core answers `skipped` with reason
`no-recipient`: no address passes its e-mail check, or, with `backstage-notifications`, no catalog user matches) is
journalled `UNREACHABLE`, not as a shadow-mode skip: the `purge` summary counts it in `unreachable`, a reminder or an
idle warning is tried again at the next run, a licence confirmation is not marked sent and is tried again at the
next `buffer-retry` pass (`emailsResent` counts it once it gets through), the licence removal keeps its schedule, and
the administrators are alerted by an audit row `notification.unreachable` (and a warning in the logs) once per
recipient and notice until one gets through (an alert whose audit row could not be stored is raised again at the next
attempt). Fix the user's e-mail or catalog entry. With a gcp-core older than that reason, such a notice stays
journalled `SHADOW_SKIPPED`.

### Who is told: the administrators

`gcaLicenseManager.roles.adminGroups` lists the groups whose members are e-mailed when a request waits for a decision
(`adminNewEscalation`); members of `roles.superAdminGroups` are left out. An entry is a catalog group reference
(`group:default/name`: the `spec.profile.email` of its members, read from the catalog) or a Cloud Identity group e-mail
(read through the gcp-core groups client, which needs `gcpCore.clients.mode: google`, also with `credentials.mode:
none`; the backend identity must be allowed to list its members). Nested groups are followed, the read is kept 15
minutes (1 minute after a failure), and each address gets its own e-mail. Whoever can write the catalog groups you name
chooses who receives these e-mails, which quote what requesters typed: name only groups whose definition you control.

A group that cannot be read hides nobody else: those read are told, the others once the read succeeds. When a super
administrator group cannot be read, its members last read stay excluded; if it was never read, nobody is excluded, so
that an escalation does not go unseen.

With no recipient (nothing configured, a simulated groups client, only super admins, or a failed read) the request
goes through all the same: an error is logged (once an hour), nothing is journalled as sent, and the alert waits. One address receives at most 10
alerts of one kind an hour; the tenth says so, the next ones are journalled `SHADOW_SKIPPED` with the reason. In shadow
mode they are journalled, not sent. E-mails are plain text and end with `links.adminGuide`.

A request that the `queue` or `buffer-retry` job ends as `FAILED` is e-mailed once to its requester and to the
administrators (`requestFailed`).

Nobody waits for these e-mails: they are written in the database, then sent in the background. What cannot be sent is
tried again after 5 minutes, then twice as long each time (at most a day), for 7 days; retries start after a `queue` or
`buffer-retry` run, so keep one of them enabled.

### External accounts

An external account (contractor) is never approved automatically: its user can escalate to the administrators. **Stop
and ask the operator** how the organization marks external accounts, on the address, in the directory, or both. An
account is external as soon as **one** pattern or **one** rule matches. With nothing set, only a directory flag named
`isExternal` is read.

```yaml
gcaLicenseManager:
  policy:
    accounts:
      externalEmailSuffix: '.ext' # optional: the local part ends with it (name.ext@example.com)
      externalEmailPatterns:
        - '*.external@*' # local part ending with .external
        - '*@*.external.example.com' # any subdomain of external.example.com
        - '*@partner.example.com' # one domain
      externalDirectoryRules:
        - attribute: employeeType
          values: [contractor, intern] # any of these: external
          internalValues: [employee] # optional, proposed: any other value goes to an administrator
        - attribute: affiliation
          values: [partner]
```

**Patterns** cover the **whole address**, whatever the case. `*` is any run of characters, `.` and `@` included; every
other character is itself. An address holds one `@`, so ending a pattern with `@*` keeps it on the local part, and
starting it with `*@` keeps it on the domain:

| Pattern                    | Matches                                                                                            | Does not match                   |
| -------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------- |
| `*.ext*`                   | `john.ext@example.com`, **also** `john.extra@example.com` and `john@mail.external-company.example` | `john.text@example.com`          |
| `*.ext@*`                  | `john.ext@example.com`                                                                             | `john.extra@example.com`         |
| `*.external*@*`            | `jane.external2@example.com`                                                                       | `jane@mail.external.example.com` |
| `*@*.external.example.com` | `jane@a.external.example.com`                                                                      | `jane@external.example.com`      |
| `*.ext`                    | an address whose **domain** ends with `.ext`                                                       | `john.ext@example.com`           |

A pattern with neither `*` nor `@` could match no address and stops the start. For what `*` cannot say, write
`regex:` then a JavaScript regular expression: it must match the whole address (no `^` or `$` needed) and ignores
case: `'regex:[^@]*\.ext[0-9]*@example\.com'` (in single quotes, YAML keeps each backslash as written). A regular expression runs on every request:
avoid nested repetitions such as `(a+)+`, which can freeze the backend.

**Directory rules** read the attributes of the account as the directory source returns them (gcp-core's `attributes`;
a directory module of your own fills `rawAttributes`). The attribute name is exact; values are compared trimmed,
whatever the case. The mapped `directory.fieldMapping.isExternal` flag keeps working: `true`, `yes` or `1` mean
external.

**A value nobody declared** (or a missing attribute):

- the rules of an attribute without `internalValues` block nothing: the account is read as internal and the backend
  logs one warning per value and day (per replica), naming the setting and never the value;
- with `internalValues` (proposed behaviour, `docs/DECISIONS.md` › `accounts.internal-values`), the account is not
  approved automatically (`EXTERNAL_STATUS_UNKNOWN`) and goes to an administrator if its user escalates, with the same
  kind of warning. The simulated directory returns no attribute, so every simulated account is then unknown;
- a value of the `isExternal` flag other than `true`, `yes`, `1`, `false`, `no` or `0` is warned about the same way.

**What people see**: the requester reads a plain message. Administrators get the setting that matched
(`policy.accounts.externalDirectoryRules[0] (employeeType)`) in the escalation e-mail and in the reason of the monthly
directory re-check, never the directory value.

**Current holders** who now match are only flagged by the monthly re-check (`INELIGIBLE`): nothing is removed, and
reserved licenses are not re-checked. A request validated before an address pattern covered its user cannot be submitted:
it has to be validated again. Otherwise a request already validated or waiting when you change these settings is checked
again only where the plugin already checks again (a check no real directory answered).

An invalid pattern or rule, or a misspelt key inside a rule, stops the start and names the key.

### Eligibility codes

A request is approved automatically only if the directory gives its user a code listed in
`allowed_eligibility_codes`. No screen or route manages that list yet (issue #87 will bring the admin API): until then
an operator adds the codes in the plugin's database, after a first start (in shadow mode) has created the table. Codes
are stored in lower case:

```sql
INSERT INTO allowed_eligibility_codes (code, description, added_by)
VALUES ('<code-in-lower-case>', '<what it stands for>', '<who adds it>')
ON CONFLICT (code) DO UPDATE SET description = excluded.description, added_by = excluded.added_by;
```

While a live plugin has no code to count, the `queue` and `buffer-retry` jobs keep the requests that need a new check
as they are (nobody refused, nobody told), report them as `keptNoEligibilityCode` and log a warning. A new request is
still answered as usual: _Directory KO_, with the escalation to the administrators; its user can check again once the
codes are there.

### Start checks of a live plugin

With `gcaLicenseManager.shadowMode: false`, the backend refuses to start, naming every key to change and no configured
value, unless it has real access and real providers, on a gcp-core that sends its writes. It reads the effective
values, defaults included (also without a `gcpCore` block):

| Setup                                                                                                                       | Refused for                                                                                                       | Change                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Authentication is simulated (`gcpCore.clients.mode: simulated` without an authentication override, or a simulated override) | every setup: each call to Google would be refused                                                                 | `gcpCore.clients.mode: google` (Application Default Credentials) or a real authentication override; remove a simulated one |
| `gcpCore.clients.mode` is `simulated`                                                                                       | `credentials.mode: cloud-identity-groups`, even with a real authentication override: the user would get no access | `gcpCore.clients.mode: google`                                                                                             |
| `gcpCore.shadowMode` is `true` (its default)                                                                                | `credentials.mode: cloud-identity-groups`: every group write would be refused                                     | `gcpCore.shadowMode: false`                                                                                                |
| `gcaLicenseManager.directory.mode` is `simulated` (its default)                                                             | every setup without a directory module of your own                                                                | `gcaLicenseManager.directory.mode: gcp-core`                                                                               |
| gcp-core's directory is simulated (`gcpCore.directory.mode` absent or `simulated`, or a simulated override)                 | every setup without a directory module of your own                                                                | `gcpCore.directory.mode: catalog` or `http`; remove a simulated override                                                   |
| gcp-core's notifications are simulated (`gcpCore.notifications.mode: simulated`, or a simulated override)                   | every setup without a notification module of your own                                                             | `gcpCore.notifications.mode: smtp`, `backstage-notifications` or `log`; remove a simulated override                        |

The eligibility codes added with the simulated directory (`added_by: system:simulator` in
`allowed_eligibility_codes`) count only with it, in shadow mode; a live plugin adds none.

#### Requests made before going live

Requests checked before going live are checked again. The directory that answered each check is recorded
(`license_requests.dir_provider`, added by a migration that runs at start; requests written before have none and are
checked again too). Unless an administrator approved the request:

- a draft is checked again when its user comes back to submit it;
- a waiting or buffered request is checked again by the `queue` or `buffer-retry` job before it is served. If the
  directory refuses it, it moves to the _Directory KO_ state with the reason, leaves the list and the user is told; if the
  directory does not answer, it keeps its place and is tried again.

A waiting request that cannot be checked (the lookup of that account errors, it has no status, or an eligibility rule
throws), while the directory answers for someone else, keeps its place and no longer holds the others back, new
requests included. It is served once its check succeeds. The `queue` run lists these request ids under `checkFailed`
(`job_runs`), and the log says why. While the directory answers for nobody, the list is left as it is. A run retries
five of the recorded ones at most, in turn.

With `gcp.mode: live`, an order left by the Google simulator is no longer current; the next `subscription-refresh`
(_Run now_, or within three hours) selects the order of the billing account.

A plugin in shadow mode always starts, fully simulated included (local demo).

What the check cannot see: gcp-core does not tell whether one of its clients is replaced, and a credentials module of
your own is checked for the authentication only. If you replace `clients.cloudIdentityGroups`, still set
`gcpCore.clients.mode: google` (your client keeps priority; the other gcp-core clients you did not replace then call
Google). In such a setup, a grant that gcp-core refuses at run time (for example `CONFIG_INVALID` from its shadow
boundary) ends the waiting request as `FAILED`.

### Upgrading to gcp-core 0.2.0

Move the three gcp-core lines of your `resolutions` to the commit pinned by this repository. From gcp-core 0.2.0 on,
`gcpCore.shadowMode` also holds back the group writes of `cloud-identity-groups` (`gcpCore.clients.mode` other than
`simulated`):

- A live deployment (`gcaLicenseManager.shadowMode: false`) must set `gcpCore.shadowMode: false` with the upgrade.
  Until it does, the backend refuses to start ([Start checks of a live plugin](#start-checks-of-a-live-plugin)).
- A deployment in shadow mode changes nothing.
- gcp-core also refuses ambiguous user resolution: an e-mail carried by more than one catalog `User` entity gets
  `UNAUTHENTICATED`.

## Phase 7. Report upstream

**Do**: anything general that was wrong, missing or ambiguous here (a playbook step, a template, a missing extension
point, a hard-coded value) is reported **before any local patch**: search the existing issues first, then open a bug,
a feature, or a **Fork change** issue ([AGENTS.md](AGENTS.md) › Working in a fork). Keep it public-safe: no company
name, billing account, order id, group address, hostname or secret.

**Outputs**: an issue link, or "nothing to report".
