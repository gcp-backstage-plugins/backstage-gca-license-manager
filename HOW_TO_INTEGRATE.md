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

| Item                                            | How to find it                                                                                                                                                    | Stop and ask if                                                  |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Backstage release, backend and frontend systems | `backstage.json`, `packages/backend/src/index.ts` (`createBackend`), `packages/app` (`createApp` of `@backstage/frontend-defaults` or legacy)                     | the backend still uses the legacy system                         |
| Database                                        | `backend.database` in `app-config*.yaml`                                                                                                                          | not PostgreSQL                                                   |
| Directory source                                | an HTTP directory API, LDAP or Google Workspace; else the catalog `User` entities and their `metadata.labels` (degraded, [Directory sources](#directory-sources)) | eligibility attributes (status, code, business unit) are unknown |
| Billing account and GCA orders                  | `gcloud billing accounts list`; the operator                                                                                                                      | several billing accounts hold GCA orders                         |
| Target groups and projects                      | the IaC of the landing zone                                                                                                                                       | no group is bound to `roles/cloudaicompanion.user`               |
| Mail                                            | the company's SMTP relay or Backstage notifications                                                                                                               | none is allowed                                                  |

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

### Directory sources

Eligibility and the detection of departed people need the enterprise directory, read through gcp-core
(`gcpCore.directory.mode`). Each source must supply the eligibility code.

| Source             | Departed people                                     | Use it                              |
| ------------------ | --------------------------------------------------- | ----------------------------------- |
| `http`             | an inactive status, or an account not found         | your HR or IdP has an API           |
| `ldap`             | an inactive status, a departed branch, or not found | your directory speaks LDAP          |
| `google-workspace` | suspended, deleted, or not found                    | your accounts are Google Workspace  |
| `catalog`          | **none**: it never names an account inactive        | degraded, when nothing else is open |

**`catalog` is a degraded mode.** A user missing from the catalog is only "not found", which does not prove a departure.
The plugin only flags and an administrator decides: do not expect it to confirm departures or revoke licenses on its
own. A new request of an absent user is refused (the user can escalate it). A waiting or retried request that has to be
checked again and whose user is absent is **not** closed: it keeps its place without holding the others back, is checked
again at each run, and is flagged with the reason `ACCOUNT_NOT_FOUND` (a `queue` run also lists its number under
`checkFailed`). A kept request holds no seat (a retry takes one again; a buffered one first asks Google whether the
license was already assigned). Only a waiting request keeps a reserved seat, when Google already licenses the user or
cannot be asked. It is logged once, when first flagged. An administrator can
[remove such a waiting request](#the-waiting-list) or [abandon a delayed one](#delayed-requests); else, add the missing
`User` entity to the catalog, and a later run serves the request, if the code is allowed and a seat is free. A live plugin on it starts, with a warning. Automatic revocation of
leavers needs a real directory, and is not built yet (#44). A directory provider of your own module of the extension
point is also accepted.

### Setting up a directory source

Set `gcaLicenseManager.directory.mode: gcp-core`, then configure one source in the `gcpCore.directory` block.
gcp-core's own playbook has the details of each key
([HOW_TO_INTEGRATE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/HOW_TO_INTEGRATE.md)).
Whatever the source:

- **Eligibility code**: give the gcp-core attribute the name `eligibilityCode`, as in the examples below, or name yours
  in `gcaLicenseManager.directory.fieldMapping.eligibilityCode`. Without a code, every request ends in _Directory KO_.
- **Account status**: the plugin reads what the source says of the account, as `ACTIVE`, `INACTIVE` or unknown (keep
  `ACTIVE` in `policy.eligibility.allowedAccountStatuses`). An attribute named by `fieldMapping.status` (by default one
  called `status`) replaces `ACTIVE` and unknown, never `INACTIVE`: an account the source says has left stays inactive.
  Statuses are compared without case.
- **Departed or only not allowed**: a person is a departure only when a real directory does not find them or answers
  `INACTIVE` (the source's own `inactive`; a directory module of your own names it with the status `INACTIVE`). Any
  other status that `allowedAccountStatuses` does not list (`ON_LEAVE`) only refuses the automatic approval: the person
  can escalate and an administrator can approve. So list every departure in the source's `inactiveValues`: a status
  such as `TERMINATED` that the source does not turn into `inactive` can still be approved by an administrator.
- **One value per attribute**: an LDAP attribute that holds several values (`employeeType` may) reads as missing. With
  `http` and `google-workspace`, a list is not read, even a list of one item (a Workspace path may pick `primary`).
- **An account not found is a confirmed leaver** for `http`, `ldap` and `google-workspace`, so the account the backend
  reads with must see **every** person. Today such an account is refused at request and flagged by
  `directory-recheck`; automatic revocation is not built yet (#44).
- **An error is never a departure**: an outage, a refused permission or several entries for one address answer "try
  again" at request, `ERROR` at re-check, and keep a waiting request in the list.

#### LDAP

Obtain from the directory team:

- the server name, and **LDAPS** (port 636) or **StartTLS** (port 389); a plain connection is refused at start;
- the certificate of the private CA, if the server's certificate is not signed by a public one;
- a **read-only** bind account (DN and password) that can search the people, departed ones included. An entry hidden by
  access control, or a filter on an attribute the server does not know, reads as "not found", not as an error;
- the search base, the attribute holding the e-mail, and the attributes holding the eligibility code and the status;
  where departed accounts are moved, if they are.

```yaml
gcpCore:
  directory:
    mode: ldap
    ldap:
      url: ldaps://ldap.example.com:636
      # startTls: true # with an ldap:// URL
      # ca: { $file: ./ldap-ca.pem }
      bindDn: cn=backstage-reader,ou=services,dc=example,dc=com
      bindPassword: ${LDAP_BIND_PASSWORD}
      baseDn: ou=people,dc=example,dc=com
      filter: (mail={email}) # the default
      departed:
        baseDn: ou=departed,dc=example,dc=com
      fields:
        active: <status-attribute> # absent = every entry of baseDn is active
        activeValues: [active]
        inactiveValues: [terminated]
        attributes:
          eligibilityCode: <code-attribute>
          employeeType: employeeType # the kind of account, under its own name
```

#### Google Workspace

Obtain from a Workspace **super administrator**
([gcp-core's IAM table](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/iam-permissions.md)):

- a custom admin role with **Admin API privileges > Users > Read** only, assigned to the backend's **service account
  itself** on every organizational unit
  ([Assign specific admin roles](https://knowledge.workspace.google.com/admin/users/assign-specific-admin-roles)).
  No key file, no domain-wide delegation;
- the Admin SDK API enabled on the project;
- the customer id, and **every** domain and domain alias: an address elsewhere is an error, so such a user is never
  verified;
- the custom schema and field holding the eligibility code.

```yaml
gcpCore:
  directory:
    mode: google-workspace
    googleWorkspace:
      customerId: <workspace-customer-id>
      domains: [example.com]
      # serviceAccount: <service-account-email> # only if the runtime's own token cannot carry the directory scope
      archivedAs: unknown # what an archived, not suspended, user is: inactive | active | unknown
      fields:
        attributes:
          eligibilityCode: customSchemas.<schema-name>.<field-name>
          employeeType: customSchemas.<schema-name>.<type-field-name> # the kind of account, under its own name
```

A suspended user is inactive, and so is a user found only among the deleted ones. An address given again to a colleague
reads as that colleague.

#### HTTP API and catalog

```yaml
gcpCore:
  directory:
    mode: http
    http:
      url: https://directory.example.com/api/people/{email}
      authType: bearer
      token: ${DIRECTORY_TOKEN}
      fields:
        active: employment.status
        activeValues: [active]
        inactiveValues: [terminated]
        attributes:
          eligibilityCode: job.code
          employeeType: employment.type
```

With `mode: catalog`, the attributes are the `metadata.labels` of the `User` entity (label `eligibilityCode`).

#### Test a source before going live

Reading the directory is not a write: in shadow mode the plugin queries the real source.

1. Keep `shadowMode: true`, configure the source, and add your codes ([Eligibility codes](#eligibility-codes)).
2. With test accounts (or colleagues who agree), check on _My License_: an eligible person is validated and an unknown
   code is refused with its reason. A suspended or departed person can usually not sign in: check them on licenses they
   hold, with the `directory-recheck` job, which looks each license up once a month
   (`SELECT user_email, dir_check_result, ineligible_reason FROM license_assignments WHERE ended_at IS NULL;`).
3. Read what answered: `SELECT dir_provider, dir_outcome, dir_reason_code FROM license_requests;` shows
   `gcp-core:ldap`, `gcp-core:google-workspace`... `TECHNICAL_KO` means the source could not answer: the backend log
   line `enterprise directory unavailable: ...` (`directory re-check: ...` for the job) gives gcp-core's error, which
   names the configuration key or the failing step. For an error of another provider, it gives the error class only.
4. Check a known person of **every** branch, organizational unit or domain: one that the reading account cannot see
   reads as "not found".

## Phase 3. Grant least-privilege IAM

**Do**: copy [`templates/terraform/`](templates/terraform/) into the company's IaC, fill its variables, open the change
with the CI job of [`templates/ci/github/`](templates/ci/github/) or [`templates/ci/gitlab/`](templates/ci/gitlab/)
(validation on review, plan and apply from one protected branch, keyless; bind the identity to the workflow or
pipeline that applies, as each template's header says). What each permission is for:
[docs/iam-permissions.md](docs/iam-permissions.md). A directory source needs its own rights, granted outside Google
Cloud IAM ([Setting up a directory source](#setting-up-a-directory-source)).

**Stop and ask the operator if**: the backend identity would need more than the listed permissions, or the group
owners refuse a MANAGER membership for the backend identity.

## Phase 4. Wire the packages

**Do**: add `@gcp-backstage/backstage-plugin-gca-license-manager-backend` to `packages/backend` and wire it as in
[`templates/backend-wiring.ts`](templates/backend-wiring.ts); add `@gcp-backstage/backstage-plugin-gca-license-manager` to
`packages/app` as in [`templates/frontend-wiring.tsx`](templates/frontend-wiring.tsx): the _My License_ page is served
at `/gca-licenses` (another path through the page extension's `path` setting in the new frontend system, or the
route you choose in the legacy one). The same page holds the *Administration* (`?view=admin`): a user who holds the
permission of one of its views sees an *Administration* link there (today the authorised codes,
`gca.admin.allowlist.manage`, the escalated requests, `gca.admin.approvals.manage`, and the waiting list and delayed
requests, `gca.admin.queue.manage`), the others do not, and a direct visit tells them so. The page asks
`GET /v1/admin/capabilities` which permissions the signed-in user holds; every route still checks its own.
The pages are built with Backstage UI (`@backstage/ui`, the version of Backstage 1.57): `packages/app` must load its
style sheet once, `import '@backstage/ui/css/styles.css';` in `packages/app/src/index.tsx`, in both frontend systems.
Apps created by `create-app` on this release already do; without it the pages are not usable, not merely plain: their
fields, tables, lists and confirmation dialog have no layout.
Checked on Backstage 1.57.4 (new and legacy frontend systems): on an older release, check the links between the
views, which rely on the app's router being given to Backstage UI.
The packages come from GitHub ([Install from GitHub](#install-from-github)).
The backend needs PostgreSQL (it refuses SQLite at start) and runs its migrations on start. Each job
holds a session-level advisory lock on one pool connection for the whole run (no open transaction, so
`idle_in_transaction_session_timeout` does not end it): size the pool for it. If that connection is lost during a run
(killed backend, a proxy or firewall that closes idle connections), the job may run twice at once across replicas;
such a run is recorded `FAILED` ("job lock was lost") in the `job_runs` table.

### Permission policy

The backend checks a Backstage permission on every route; your
[permission policy](https://backstage.io/docs/permissions/getting-started/) decides who holds each one. All are basic
permissions (no resource type, no conditional rule), registered through the
[permissions registry](https://backstage.io/docs/backend-system/core-services/permissions-registry/).

| Permission | Action | Role | Opens today |
| --- | --- | --- | --- |
| `gca.license.self.read` | `read` | user | The _My License_ page: own status, license and history |
| `gca.license.self.request` | `update` | user | Request, escalate, submit, withdraw, renew, leave the waiting list |
| `gca.admin.approvals.manage` | `update` | license administrator | The _Escalated requests_ view of the administration: read, export, approve (which assigns or extends a license), reject; the _Shadow mode_ badge |
| `gca.admin.allowlist.manage` | `update` | license administrator | The _Approved codes_ view of the administration, its CSV export included |
| `gca.admin.queue.manage` | `update` | license administrator | The _Waiting list_ and _Delayed requests_ views of the administration: read, export, remove, abandon, and retry (which assigns a license) |
| `gca.admin.licenses.manage` | `update` | license administrator | Nothing yet (`🚧 Planned`) |
| `gca.admin.deviations.manage` | `update` | license administrator | Nothing yet (`🚧 Planned`) |
| `gca.admin.notifications.read` | `read` | license administrator | Nothing yet (`🚧 Planned`) |
| `gca.admin.audit.read` | `read` | license administrator | Nothing yet (`🚧 Planned`) |
| `gca.observability.read` | `read` | license administrator, FinOps reader | Nothing yet (`🚧 Planned`) |
| `gca.superadmin.jobs.trigger` | `update` | platform operator | _Run now_ of a job: `POST /v1/admin/jobs/:name/run` |
| `gca.superadmin.subscriptions.refresh` | `update` | platform operator | Nothing yet (`🚧 Planned`) |
| `gca.superadmin.links.manage` | `update` | platform operator | Nothing yet (`🚧 Planned`) |
| `gca.superadmin.import.execute` | `update` | platform operator | Nothing yet (`🚧 Planned`) |

A permission that opens nothing yet is listed so that the policy is complete: granting it now means that an upgrade can
open a new view or action to the people who hold it. Leave the line out if you prefer to grant it when it arrives.

**What each role sees.** A _user_ has the _My License_ page only. A _license administrator_ also has the
_Administration_ link on that page. A _FinOps reader_ is a read-only role made of one existing permission: no screen or
data is behind it yet, and it does not open _My License_: a person who also uses a license needs the user role too. A
_platform operator_ is also a license administrator, and
runs jobs through the REST API.

**Do** (only if your permission policy comes from the
[Backstage Community RBAC plugin](https://github.com/backstage/community-plugins/tree/main/workspaces/rbac/plugins/rbac-backend);
with another policy, grant the same names to the same people): install that plugin as its documentation says, copy
[`templates/rbac-policy.csv`](templates/rbac-policy.csv), replace its groups by yours, and point the plugin at the
file ([Configuring policies via file](https://github.com/backstage/community-plugins/tree/main/workspaces/rbac/plugins/rbac-backend#configuring-policies-via-file); checked with version 8.5.0):

```yaml
permission:
  enabled: true
  rbac:
    policies-csv-file: /path/to/rbac-policy.csv
    # Lists this plugin's permissions in the RBAC screens.
    pluginsWithPermission:
      - gca-license-manager
    # Keeps the policy editable by named administrators only.
    admin:
      users:
        - name: group:default/<rbac-administrators>
```

`group:default/gca-users` stands for the people who may ask for a license; administrators and operators must be in it
too. If that is everybody who signs in, give the two `gca.license.self.*` permissions through the plugin's
[default role](https://github.com/backstage/community-plugins/tree/main/workspaces/rbac/plugins/rbac-backend#configure-default-role)
instead. The policy also governs the rest of your Backstage: review what your other plugins need before you switch.

**Verify**, signed in as one person of each role:

- `GET /api/gca-license-manager/v1/me/status`: `200` with `gca.license.self.read`, `403` without.
- `GET /api/gca-license-manager/v1/admin/capabilities`: `permissions` lists the `gca.admin.*`, `gca.observability.*`
  and `gca.superadmin.*` names that person holds: none for a user, `gca.observability.read` alone for a FinOps reader.
- A user gets `403` from `GET /api/gca-license-manager/v1/admin/approvals`.

**Stop and ask the operator if**: nobody can say which groups hold the administrator and operator roles.

### Install from GitHub

The packages are not on npm yet: your application takes them from this repository, pinned to a commit (SUITE.md §2,
[how gcp-core does it](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/master/docs/adr/0004-distribution-as-git-dependency.md)).
Yarn clones the repository, installs it and builds each package, once per commit.

**Inputs**: an application on **Yarn 4** (what `@backstage/create-app` makes) and **Node `^24.15.0 || ^26.13.0`**;
`git`, and access to `github.com` from the machines that install; `<sha>`, the full commit of this repository you
install: the one of [README › Install](README.md#install), or the one of the pull request you were asked to try.

**Before you install**, in the adopter's application:

- **Backstage release.** `npx @backstage/create-app@0.9.5` (Backstage 1.58) makes an application that builds as it is.
  On Backstage 1.57, new (`create-app@0.9.4`) or existing, add one line to the root `resolutions`:

  ```json
      "@backstage/cli": "0.37.0",
  ```

  Without it, `yarn build:all` or `yarn start` can stop, with or without this plugin, with `TypeError: Cannot read
  properties of undefined (reading 'join')` at `cmd.path.join` in `CliInitializer`: the application resolved
  `@backstage/cli-module-*` releases that the 0.36 CLI cannot load. Remove the line when you move to 1.58.
- **`git`** is needed wherever `yarn install` runs, the image build included: in `packages/backend/Dockerfile` of a new
  application, add `git ca-certificates` to the `apt-get install` line, else the image build stops (`spawn git ENOENT`).
- **First install.** Yarn builds each package from its repository and prints nothing meanwhile: allow several minutes.
- **PostgreSQL** as the database (a new 1.57 application comes with SQLite, which the plugin does not support; a new
  1.58 one with `embedded-postgres`). In `app-config.yaml`, for your own server:

  ```yaml
  backend:
    database:
      client: pg
      connection:
        host: ${POSTGRES_HOST}
        port: ${POSTGRES_PORT}
        user: ${POSTGRES_USER}
        password: ${POSTGRES_PASSWORD}
  ```

1. In the **root** `package.json`, add these lines to `resolutions` (keep yours). The packages refer to each other by
   version numbers that no registry has; without these lines `yarn install` fails on the first missing one. The
   gcp-core commit must be the one of the root `package.json` of this repository at `<sha>`. With several plugins of
   the suite whose commits pin different gcp-core commits, use the newest of those gcp-core commits on every gcp-core
   line:

```json
  "resolutions": {
    "@gcp-backstage/backstage-plugin-gcp-core-common": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-common&commit=ccdc6f640dd9b2ff15aece14e8c699ec32305c62",
    "@gcp-backstage/backstage-plugin-gcp-core-node": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-node&commit=ccdc6f640dd9b2ff15aece14e8c699ec32305c62",
    "@gcp-backstage/backstage-plugin-gcp-core-react": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-react&commit=ccdc6f640dd9b2ff15aece14e8c699ec32305c62",
    "@gcp-backstage/backstage-plugin-gca-license-manager": "git+https://github.com/gcp-backstage-plugins/backstage-gca-license-manager.git#workspace=@gcp-backstage/backstage-plugin-gca-license-manager&commit=<sha>",
    "@gcp-backstage/backstage-plugin-gca-license-manager-backend": "git+https://github.com/gcp-backstage-plugins/backstage-gca-license-manager.git#workspace=@gcp-backstage/backstage-plugin-gca-license-manager-backend&commit=<sha>",
    "@gcp-backstage/backstage-plugin-gca-license-manager-common": "git+https://github.com/gcp-backstage-plugins/backstage-gca-license-manager.git#workspace=@gcp-backstage/backstage-plugin-gca-license-manager-common&commit=<sha>",
    "@gcp-backstage/backstage-plugin-gca-license-manager-node": "git+https://github.com/gcp-backstage-plugins/backstage-gca-license-manager.git#workspace=@gcp-backstage/backstage-plugin-gca-license-manager-node&commit=<sha>"
  }
```

2. In `packages/backend/package.json`, add to `dependencies`:

```json
    "@gcp-backstage/backstage-plugin-gca-license-manager-backend": "git+https://github.com/gcp-backstage-plugins/backstage-gca-license-manager.git#workspace=@gcp-backstage/backstage-plugin-gca-license-manager-backend&commit=<sha>"
```

3. In `packages/app/package.json`, add to `dependencies`:

```json
    "@gcp-backstage/backstage-plugin-gca-license-manager": "git+https://github.com/gcp-backstage-plugins/backstage-gca-license-manager.git#workspace=@gcp-backstage/backstage-plugin-gca-license-manager&commit=<sha>"
```

4. Wire them: add `backend.add(import('@gcp-backstage/backstage-plugin-gca-license-manager-backend'));` to
   `packages/backend/src/index.ts`. A dependency alone loads nothing in the backend (health then answers `404`). The
   frontend needs no code when `app.packages` is `all` or keeps this package (the page at `/gca-licenses` and its
   navigation entry _GCA licenses_ are discovered), else see [`templates/frontend-wiring.tsx`](templates/frontend-wiring.tsx).
5. From the root: `yarn install`, then `yarn tsc`, `yarn build:all` and `yarn start`. Commit `package.json` files and
   `yarn.lock`; a CI that runs `yarn install --immutable` then installs the same commit.

**To go back to an older commit**: a version older than the database does not start (`The migration directory is
corrupt`). Do this first, while the current version still runs:

- remove, in the same views, the **held** requests: an older version does not know they are held, and serves them.

  ```sql
  SELECT user_email, status FROM license_requests WHERE held_at IS NOT NULL AND status IN ('QUEUED', 'BUFFERED');
  ```

- remove, in the _Waiting list_ and _Delayed requests_ views, the requests of people who should not have the group
  access: this query gives them. Then leave the plugin running until their e-mails are sent.

  ```sql
  SELECT user_email, status FROM license_requests WHERE access_withheld AND status IN ('QUEUED', 'BUFFERED');
  ```

Then stop every replica and back up the database of this plugin (by default Backstage's
`backstage_plugin_gca-license-manager`). Run the query above again: a job may have held a request while you removed it.
If somebody who should not have the access is still there, start the current version again and remove the request,
then back up again: the backup taken before is out of date.
Before the blocks below, list the licenses held without the group access:

```sql
SELECT id, user_email FROM license_assignments WHERE access_withheld AND ended_at IS NULL;
```

The older version does not know that the access is withheld and gives it, and upgrading again does not restore the
withholding. For each of these people who should not have the access, remove the license now: unassign it in Google,
then end its record (`<id>` from the query above, `<your-email>` yours):

```sql
UPDATE license_assignments SET ended_at = now(), end_reason = 'ADMIN_REMOVAL', ended_by = '<your-email>'
  WHERE id = <id> AND access_withheld AND ended_at IS NULL;
```

It must answer `UPDATE 1`; `UPDATE 0` means a wrong `<id>`, and nothing changed. This step writes no row in the audit
log: keep your own note of it.

A version older than `7e1ef4c` does not follow the monthly re-check either: it gives the group access back to a holder
this version left out who is in none of the target groups. List them too before the blocks:

```sql
SELECT a.id, a.user_email, EXISTS (SELECT 1 FROM gca_audit_log l WHERE l.action = 'license.access.left_out'
    AND l.details_json->>'assignmentId' = a.id::text) AS refused
  FROM license_assignments a
  WHERE a.ended_at IS NULL AND NOT a.access_withheld
    AND (a.dir_check_result = 'INELIGIBLE' OR a.ineligible_reason IS NOT NULL);
```

`refused` is true for those the directory refused (the `license.access.left_out` rows of the audit log), false for
those it did not answer about or was not asked about; it can also be true from an earlier run. The list also shows
holders who still have the access, or were given it back: the database does not say who is in a group. For each who
should not have the access, unassign the license in
Google, then end its record, with the same answer expected and the same note to keep:

```sql
UPDATE license_assignments SET ended_at = now(), end_reason = 'ADMIN_REMOVAL', ended_by = '<your-email>'
  WHERE id = <id> AND ended_at IS NULL AND (dir_check_result = 'INELIGIBLE' OR ineligible_reason IS NOT NULL);
```

What is lost by going back:

- what the dropped columns held;
- a request that replaced a renewal whose license ended stays an ordinary escalation: it still needs an approval, and
  gets its place in the waiting list when approved, not as of the end of the license;
- an escalated renewal that waits becomes an ordinary request, which can only be rejected while the person holds a
  license;
- the cancellation e-mails still waiting: the older version does not send them;
- with a version older than `7e1ef4c`, what the monthly re-check keeps from the target groups (above);
- with a version older than `7e1ef4c`, the `adminAccessLeftOut` e-mails still waiting: it does not send them.
  Upgrading again sends one only within seven days of when it was written, and its holders are not announced a second
  time.

Run the block of each migration the older version does not have, newest first, with `psql -v ON_ERROR_STOP=1`. Each
block is one transaction: if a statement is refused (the role must own the tables), nothing of the block is done. Fix
the cause and run it again. If you cannot, restore the backup you just took: an older one also loses the licenses and
decisions recorded since, while Google keeps the licenses.

```sql
-- 20261231000000_lapsed_renewal (#95)
BEGIN;
ALTER TABLE license_requests DROP COLUMN license_ended_at;
DELETE FROM knex_migrations WHERE name = '20261231000000_lapsed_renewal.js';
COMMIT;
```

```sql
-- 20261230000000_held_requests (#168)
BEGIN;
ALTER TABLE license_requests DROP COLUMN held_at, DROP COLUMN access_added;
ALTER TABLE buffer_entries DROP COLUMN check_tried_at;
DELETE FROM knex_migrations WHERE name = '20261230000000_held_requests.js';
COMMIT;
```

```sql
-- 20261229000000_order_switch_state (#151)
BEGIN;
ALTER TABLE license_requests DROP COLUMN access_withheld;
DELETE FROM knex_migrations WHERE name = '20261229000000_order_switch_state.js';
COMMIT;
```

```sql
-- 20261228000000_access_asked_email_claim (#148)
BEGIN;
ALTER TABLE license_requests DROP COLUMN email_claimed_until;
ALTER TABLE license_assignments DROP COLUMN access_asked_at, DROP COLUMN access_unanswered;
DELETE FROM knex_migrations WHERE name = '20261228000000_access_asked_email_claim.js';
COMMIT;
```

```sql
-- 20261227100000_access_withheld (#142)
BEGIN;
ALTER TABLE license_assignments DROP COLUMN access_withheld;
DELETE FROM knex_migrations WHERE name = '20261227100000_access_withheld.js';
COMMIT;
```

```sql
-- 20261227000000_closed_by_admin (#142)
BEGIN;
ALTER TABLE license_requests DROP COLUMN closed_by, DROP COLUMN close_reason;
DELETE FROM knex_migrations WHERE name = '20261227000000_closed_by_admin.js';
COMMIT;
```

```sql
-- 20261226000000_renewal (#137)
BEGIN;
ALTER TABLE license_requests DROP COLUMN renewal_of, DROP COLUMN renewal_expires_at;
DELETE FROM knex_migrations WHERE name = '20261226000000_renewal.js';
COMMIT;
```

**To move to a newer commit**: replace `<sha>` in every line above, copy the gcp-core lines of this repository's
root `package.json` at the new commit, run `yarn install`; database migrations run when the backend starts. Read
_To do when you upgrade_ in [CHANGELOG.md](CHANGELOG.md) for every date you pass.

| What you see | What to do |
| --- | --- |
| `yarn install`: a `@gcp-backstage/…` package is not found on the registry (`404`) | A line of step 1 is missing: add the one for the package the message names |
| `yarn install`: `Packing … failed`, and in the log file Yarn names, `Node … does not satisfy …` | Install and build with a Node of the range above |
| `yarn install`: `Packing … failed`, and in that log, `prepack-git: the build of … failed` | The errors are above that line; check the commit you pinned passed CI |

**To try it without cloud access**: configure PostgreSQL (above) and copy the `gcaLicenseManager` block of Phase 2 as it is: everything is simulated,
in shadow mode, and no `gcpCore` block is needed. The _My license_ page answers once the signed-in user's `User`
entity has `spec.profile.email`; with guest sign-in, also set `auth.providers.guest.userEntityRef` to that entity
(the guest of a new application is `user:default/guest` in `examples/org.yaml`, with no e-mail).

**Outputs**: `yarn.lock` pins the commit. **Stop and ask the operator if**: the build machines cannot reach
`github.com`, or company policy forbids dependencies built at install time.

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

### The day you leave shadow mode

**Look first**, while still in shadow mode:

- *Escalated requests*: what waits there was announced to nobody. Decide what you can reject, and tell the
  administrators that the rest is coming.
- The open deviations. After a change of order seen in shadow mode, the records moved to the new order without being
  assigned there (the `subscription-refresh` summary counts them in `notAssigned`, and a warning is logged): whoever
  the previous tool did not move is a `DB_ONLY` deviation. Settle these before going live.
- The `purge` summary: `shadowSkipped` is what it would have removed.

**Switch gcp-core and the plugin in the same change**: `gcpCore.shadowMode: false` with `shadowMode: false`. A live
plugin on a gcp-core in shadow mode does not start (unless the group writes and the notifications are both modules of
your own).

**What is carried out, and what is not:**

| Left by shadow mode | Once live |
| --- | --- |
| Waiting and delayed requests | Served in turn, checked again in the directory first |
| Escalated requests | One alert for all of them at the first `buffer-retry` run; approve or reject as usual. None expires before an administrator was told, then each has the whole delay. With no administrator found, or notifications that send nothing (`log`), they wait until decided |
| Approvals | None to carry out: refused in shadow mode |
| Removals the `purge` job reported | Judged again from the data of the day; nothing is replayed |
| Idle warnings | Count for nothing: each holder is warned again, and an idle removal waits the whole delay of a warning (`unusedDays - idleWarningDays`) from the live one (`heldForWarning` in the `purge` summary) |
| Expiry reminders | Sent again when still due; an expired license is removed at its date |
| Other e-mails | Never sent afterwards |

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

When [Google refuses the plugin](#when-google-refuses-the-plugin), the administrators are e-mailed
(`adminAccessRefused`) with the refused call and the request it was noticed at.

Nobody waits for these e-mails, nor for those about a decision on an escalated request (`requestApproved`,
`requestRejected`, `requestExpired`): they are written in the database, then sent in the background. What cannot be sent is
tried again after 5 minutes, then twice as long each time (at most a day), for 7 days; retries start after a `queue` or
`buffer-retry` run, so keep one of them enabled.

### External accounts

An external account (contractor) is never approved automatically: its user can escalate to the administrators. **Stop
and ask the operator** how the organization marks external accounts, on the address, in the directory, or both. An
account is external as soon as **one** pattern or **one** rule matches. With nothing set, only a directory flag named
`isExternal` is read.

> **Before going live: your external people must be in the directory.** With `http`, `ldap`, `google-workspace` or a
> directory module of your own, external people are looked up like anybody else, at the request, at the escalation and
> at the approval: one the directory does not find, or names inactive, is **blocked** and no administrator can give
> them a license. If your contractors are not in the directory, add them there first (or they can get no license).
> gcp-core's `catalog` mode blocks nobody for being absent. An external person who is present and active is still never
> approved automatically.
>
> With `google-workspace`, an address outside `googleWorkspace.domains` is not "not found" but an error: such a person
> is told to try again in a few minutes, every time, and is never checked. List the domains of your external people too,
> if their accounts are in your Workspace.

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
          internalValues: [employee] # optional: any other value, or none, goes to an administrator
        - attribute: affiliation
          values: [partner]
```

A rule reads an attribute that the directory source **declares**: gcp-core returns only the attributes of its
`fields.attributes`, and a rule naming another one gets no value. With the rules above, keep in the block of your source
([Setting up a directory source](#setting-up-a-directory-source)):

```yaml
gcpCore:
  directory:
    mode: http
    http:
      url: https://directory.example.com/api/people/{email}
      authType: bearer
      token: ${DIRECTORY_TOKEN}
      fields:
        active: employment.status
        activeValues: [active]
        inactiveValues: [terminated]
        attributes:
          eligibilityCode: job.code
          employeeType: employment.type # the left-hand name is the rule's `attribute`
          affiliation: employment.affiliation
```

With `ldap` the right-hand side is the LDAP attribute (`employeeType: employeeType`), with `google-workspace` the path
in the user (`customSchemas.<schema-name>.<field-name>`), with `catalog` the labels of the `User` entity are the
attributes.

**One value per attribute.** gcp-core reads a single value: a **list** in the answer of the HTTP API or of Google
Workspace, even of one item, and an LDAP attribute with several values, are dropped, and the rule gets no value. Such
an account is read as internal with a warning, or goes to an administrator with `internalValues`. Have the source give
one value (the mapped `isExternal` flag is read the same way). A directory module of your own may give a list in
`rawAttributes`: every value is then looked at.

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

Only `*` is special. **Regular expressions are not supported**: a pattern written as one (`regex:`, `\`, `(`, `)`,
`[`, `]`, `{`, `}`, `|`, `,`, a leading `^`, `/`, `.*` or `.+`, a trailing `$` or `/`) stops the start with the
wildcard form to write instead. So does a pattern that could match no address: neither `*` nor `@`, nothing on one side
of the `@` (`@partner.example.com`: write `*@partner.example.com`), a domain or a name that starts or ends with a dot
(`*@.partner.example.com`: write `*@*.partner.example.com`), quotes or `;` around or between patterns. The suffix is
the same: the end of the part before the `@` only, without `*`, `@`, quotes or spaces inside. A tag in the
address escapes a pattern that ends on the suffix: `john.ext+x@example.com` does not match `*.ext@*`; add `*.ext+*@*`
if your mail system allows such tags. Accents match whatever their Unicode composition.

**Directory rules** read the attributes of the account as the directory source returns them (gcp-core's `attributes`;
a directory module of your own fills `rawAttributes`). The attribute name is exact; values are compared trimmed,
whatever the case. The mapped `directory.fieldMapping.isExternal` flag keeps working: `true`, `yes` or `1` mean
external.

**A value nobody declared** (or a missing attribute):

- the rules of an attribute without `internalValues` block nothing: the account is read as internal and the backend
  logs one warning per value and day (per replica), naming the setting and never the value;
- with `internalValues` (`docs/DECISIONS.md` › `accounts.internal-values`), the account is not
  approved automatically (`EXTERNAL_STATUS_UNKNOWN`) and goes to an administrator if its user escalates, with the same
  kind of warning. The simulated directory returns no attribute, so every simulated account is then unknown;
  To send an unknown value of the `isExternal` flag to an administrator, add a rule on that attribute with
  `values` and `internalValues`;
- a value of the `isExternal` flag other than `true`, `yes`, `1`, `false`, `no` or `0` is warned about the same way.

**What people see**: the requester reads a plain message. Administrators get the setting that matched
(`policy.accounts.externalDirectoryRules[0] (employeeType)`) in the escalation e-mail and in the reason of the monthly
directory re-check, never the directory value. The account type of an escalated request (shown and filtered by the
approvals API) is what its check found; a request that no check judged is read from its address, by the suffix and the patterns.

**After a change of these settings**, requests already waiting are served as they were checked, like a removed
eligibility code (only their account is looked up again, see [Checked again before serving](#checked-again-before-serving)). Current holders who now match are only flagged by the monthly re-check (`INELIGIBLE`): nothing is
removed, and reserved licenses are not re-checked. `subscription-refresh` asks the directory again before it puts a
holder flagged `INELIGIBLE` back in a target group (at most 20 people a run, not in shadow mode): see
[Access given back](#access-given-back). A request validated but not yet submitted, whose address a pattern
now covers, cannot be submitted: it has to be validated again. A request that no real directory had checked is checked
with the current settings.

An invalid pattern or rule, or a misspelt key under `accounts` or in a rule, stops the start and names the key.

### Eligibility codes

A request is approved automatically only if the directory gives its user a code of the plugin's list of authorised
codes. Administrators manage that list in the *Administration* of the plugin page (view *Approved codes*) or through
the REST API; both need the Backstage permission `gca.admin.allowlist.manage`.

**Do**: grant that permission in your permission policy to the group of the license administrators only, then add the
codes, signed in as one of them:

```bash
curl -X POST "$BACKEND_URL/api/gca-license-manager/v1/admin/allowlist" \
  -H "Authorization: Bearer $BACKSTAGE_USER_TOKEN" -H "Content-Type: application/json" \
  -d '{"codes": "<code> <code>", "description": "<what they stand for>"}'
```

- `codes` holds up to 200 codes of at most 128 characters, separated by spaces, commas, semicolons or new lines.
  `policy.eligibility.codePattern` applies to each code as typed; codes are stored in lower case and composed (Unicode
  NFC), and compared without case or composition with the directory's. A code holding a control or invisible character
  is refused. `description` (optional, 200 characters) is shared by the codes of the call.
- The answer lists the codes `added` and those `existing` already, which are left unchanged. One invalid code rejects
  the whole call (`400`, `error.details.invalid`).
- `GET` on the same path lists them (`limit`, 50 by default and at most 1000, and `offset`; any other parameter or
  value answers `400`), with the number of active licenses and of waiting requests of each. A code the simulator
  seeded that does not count is marked `ignored`: add it to make it
  yours.
- `POST` on `.../v1/admin/allowlist/remove` with `{"codes": ["<code>", "<code>"]}` (at most 200, compared without case)
  removes codes. The answer lists each as `removed` or `notFound`; an empty or over-long code rejects the whole call
  (`400`), and `codePattern` is not applied, so that a code of an earlier format can still be removed.
- A removal revokes nothing: holders keep their license, which still ends at its date or for inactivity, and the
  monthly directory re-check flags them `INELIGIBLE` (reserved licenses are not re-checked). Requests checked with the
  code are still served: waiting and delayed ones, and a validated one its user has not submitted yet. Those no real
  directory had checked are checked again. The answer counts, for each removed code and without naming anyone, the
  active licenses and the waiting and delayed requests (`activeLicenses`, `waitingRequests`); it does not count the
  validated ones.
- `GET .../v1/admin/allowlist.csv` (button *Export CSV* of the view) gives every code as a CSV file, separated by `,`
  or with `delimiter=;` (URL-encoded `%3B`); any other parameter or value answers `400`. Each export is audited
  (`allowlist.export`, with the number of rows) and the file holds the codes in full.
- Every change is recorded in the audit log (`gca_audit_log`: `allowlist.add` with its description,
  `allowlist.remove`), with the code in full. Whoever can read that table reads the codes: keep database access to the
  operators of the plugin. No route of the plugin shows it yet; the audit view to come needs `gca.admin.audit.read`,
  so grant that permission only to people who may read the codes. The logs never hold a code.

Adding a code does not evaluate again a request already refused or waiting: its user withdraws it and checks again.

A live plugin with no code that can approve anyone (an empty list, codes seeded by the simulator only, or none that
`codePattern` accepts in any casing) starts, logs a warning and answers `noUsableCode: true` on the list.

While a live plugin has no code to count, the `queue` and `buffer-retry` jobs keep the requests that need a new check
as they are (nobody refused, nobody told), report them as `keptNoEligibilityCode` and log a warning. A new request is
still answered as usual: _Directory KO_, with the escalation to the administrators; its user can check again once the
codes are there.

### Escalated requests

A person refused by the directory check can ask for an exception; the request then waits for an administrator. Those
with the permission `gca.admin.approvals.manage` decide on them in the *Administration* of the plugin page (view
*Escalated requests*, `?view=admin&section=requests`) or through the REST API below.

The view lists the waiting requests with a search by e-mail and filters (no address goes into a URL: a search travels
in the body of a `POST`), shows their number next to its name, opens one by its id, and offers *Approve* (with the duration asked or another one of `policy.durations`) and *Reject* (with a reason the
requester reads). In shadow mode it offers *Reject* only. The line about free seats comes from the administrator's own
`/v1/me/status`: without `gca.license.self.read`, or while Google cannot be read, it says they are not known.
While a search is set, the view offers no *Export CSV*: the address of the file would carry the search.
A renewal (below) is marked as one, and its page says the day its license runs out: approving it extends that license, so
no seat and no waiting list are mentioned. Once that license has ended, the view says that an approval gives a new one.

**A lost answer** (every change made from the pages): only an error envelope of the backend with a code answered before
any write (`INVALID_REQUEST`, `UNAUTHENTICATED`, `FORBIDDEN`, `PROJECT_OUT_OF_SCOPE`, `NOT_FOUND`, `CONFLICT`,
`LOCKED`, `UPSTREAM_UNAVAILABLE`) means that nothing was done. After anything else (a 5xx, a page of a proxy, a
timeout, a cut connection) the page says that it does not know, reads again and shows what is recorded. Keep your proxy
from replacing these envelopes.

**Who cannot ask**: a person a real directory (HTTP API, LDAP, Google Workspace, or a directory module of your own)
does not find or names inactive, external people included. The directory is asked again at the escalation:
`POST .../v1/me/requests/<id>/escalate` answers `409` for such a person, no administrator is told, and _My License_ asks
them to have their directory record corrected, then check again; it answers `503` while the directory cannot answer,
with nothing changed. Once live, a check the simulator made cannot be escalated either: the person checks again.
`GET .../v1/me/status` says it in `request.canEscalate`, and why in `request.escalationBlocked` (`record` or
`new-check`). Any other refusal can be escalated, a status that is not allowed (`ON_LEAVE`) included. In gcp-core's
`catalog` mode neither absence nor a status proves a departure. A directory that cannot answer is never read as absent
or inactive.

- `GET /api/gca-license-manager/v1/admin/approvals` lists the waiting requests, oldest escalation first. Paging:
  `limit` (50 by default, at most 200) and `offset`. Sort: `sort` = `escalatedAt`, `email` or `duration` (the order of
  `policy.durations`), `order` = `asc` or `desc`. Filters: `search` (part of the e-mail), `source` (`portal`,
  `imported`), `directoryOutcome` (`OK`, `FUNCTIONAL_KO`, `TECHNICAL_KO`, `NONE`), `accountType` (`internal`,
  `external`), `businessUnit`, `division`, `site`, `duration`, `from` and `to` (escalation date, `YYYY-MM-DD`, UTC). An
  unknown parameter or value answers `400` (`duration` aside, below).
- `POST .../v1/admin/approvals/search` gives the same list, under the same permission, with the search and the rest in
  the body: `{"search": "<part of the e-mail>", "limit": 50, "offset": 0}` and any filter or sort above. `search` is
  required. Use it rather than `?search=`, which leaves the address in the logs of whatever serves the request.
- `GET .../v1/admin/approvals.csv` takes the same filters and order (no `limit` or `offset`) and gives every matching
  row as a CSV file, separated by `,` or with `delimiter=;`; the view's *Export CSV* button uses the filters applied.
  Cells that a spreadsheet would run as a formula are prefixed with `'`. The file holds e-mail addresses and what the
  requesters wrote. Each export is audited (`request.export`: number of rows and filters, of a search only that there
  was one).
- `GET .../v1/admin/approvals/<id>` adds the earlier requests of the same user.
- Each request has `expiresAt`, from when the `buffer-retry` job closes it as expired; `null` when no date can be given
  (no expiry, shadow mode, the job has not run live yet, or the delay was shortened since its last run) and once
  decided. `GET .../v1/admin/capabilities` gives the `durations` an approval may use (`code` and `label`), and
  `rejectionEmail`: `false` when `notifications.events.requestRejected` is off, so that the page promises no e-mail.
- Both show what the directory answered when the request was checked; only the detail asks it again, to say whether
  the account became external. The account
  values date from `answeredAt`: after a check that finds no account they are empty; after a check that the directory
  could not answer, the last answer stays. A `null` field was not provided (`accountType` too, when the directory gives
  no external flag and the e-mail has no external suffix). Requests checked before this version have no division, no
  `answeredAt`, and no account type unless the e-mail has that suffix.
- A `duration` that is no longer configured is not refused: waiting requests may still hold it. It answers an empty list
  when none does.
- Pages are by offset: a request decided between two calls moves the following ones up, so one can be missed. Read
  again from the first page after deciding.

- `POST .../v1/admin/approvals/<id>/approve` approves a waiting request: `{}` keeps the duration asked,
  `{"duration": "<code>"}` gives another of `policy.durations` (an unknown one answers `400`, as does any key other than these and `acknowledgeExternal`, below).
  The answer is the request with `outcome`: `ASSIGNED`; `QUEUED` (no seat: waiting list, behind those already
  waiting); `BUFFERED` (Google did not answer: retried); `FAILED`; or `PROCESSING` (_Approved, being processed_: the
  decision is recorded and the next `buffer-retry` run grants the license, so keep that job enabled). The requester
  gets `licenseAssigned` when the license is active at once, else `requestApproved` then `licenseAssigned`. An approved
  request is not checked against the eligibility rules again, but its account is looked up again before a later run
  serves it ([Checked again before serving](#checked-again-before-serving)).
- The approval replaces the eligibility check, not the existence of the account: the directory is asked once, for
  external people too. It answers `409` for an account the directory does not know or names inactive (neither in
  gcp-core's `catalog` mode, where nothing proves a departure), and `503` while the directory is unavailable: the request
  keeps waiting, try again later. The audit entry records what was found in `directory`: `active`,
  `status-not-allowed`, `unknown` (no status) or `absent` (`catalog` only).
- An account that is external now, by the directory or by your address patterns, and was not when the request was made:
  each approval of it must say `"acknowledgeExternal": true`, else `409` (`error.details.reason:
external-since-request`); the audit entry records it. `GET .../v1/admin/approvals/<id>` says so beforehand in
  `externalSinceRequest` (`true`, `false`, or `null` when the directory cannot answer or the request is not waiting).
- While [Google refuses the plugin](#when-google-refuses-the-plugin), an approval is recorded and the request joins
  the waiting list; the answer says so (`refusedByGoogle: true`). `buffer-retry` takes up one unprocessed approval per run then, and is reported
  `FAILED`.
- Approving also answers `409` when the person already holds a license, and in shadow mode, where nothing can be
  approved: the request keeps waiting.
- `POST .../v1/admin/approvals/<id>/reject` with `{"reason": "..."}` (required, at most 1000 characters) rejects a
  waiting request. The requester reads the reason on _My License_ and in the `requestRejected` e-mail. `404` for an
  unknown request; `409` when it was decided meanwhile (the message names who) or is closed. Rejecting works in shadow
  mode, where no e-mail is sent.
- An administrator may decide on their own request: the audit entry (`request.approve`, `request.reject`) records it
  as such. One request gets one decision, whoever and whatever comes at the same time.
- A request nobody decides on for `policy.escalationTimeoutDays` (15; 0 = never) is closed as `EXPIRED` by the
  `buffer-retry` job: its user reads it on _My License_, gets a `requestExpired` e-mail and may ask again. Keep that
  job enabled. In shadow mode nothing expires. The days count from the escalation, and never from before the expiry
  started to run live: after going live, after upgrading to this version, or after setting the delay again from 0, every
  waiting request has the full delay. Shortening the delay also gives every waiting request the new delay in full,
  counted from the first run that reads it; lengthening it never shortens anybody's. While replicas with different
  delays run side by side (a rolling change), the count can restart several times: requests only expire later.
  Replicas that keep different delays for good would never expire anything: give them all the same. A request escalated in shadow mode was announced to nobody: the first live
  `buffer-retry` run sends one alert for all of those still waiting, and the days of each count from when an
  administrator was told ([The day you leave shadow mode](#the-day-you-leave-shadow-mode)).

### Renewals

`POST /api/gca-license-manager/v1/me/renew` (`gca.license.self.request`, inside `policy.renewalWindowDays`, any
duration of the form) applies the checks of a request: the directory is asked, then the eligibility rules, the
authorised code and the external-account settings included. Your own rules receive the answers stored with the request
of the license (the holder's last answers when that one has none: a license moved by an order switch or imported); the
training is not attested again.

- Accepted: the license is extended from its planned end (`outcome: RENEWED`, audit `license.renew`).
- A license past its planned end is not extended anymore, even before the `purge` job removed it: `409`, at a renewal
  as at an approval.
- Refused (`DIRECTORY_KO`): the license is unchanged until its planned end. The holder reads the reason on
  _My License_ and may escalate or withdraw, as for a request; a person the directory no longer has, or names inactive,
  cannot escalate. Somebody who got the license by exception is refused unless they became eligible since, and an
  external account is refused every time.
- The directory cannot answer, or gives no status (`DIRECTORY_UNAVAILABLE`): nothing changes, nothing is removed, try
  again later.
- While an escalated renewal waits, another renewal answers `409`. Approving it extends the current license by the
  duration approved, once: no new license, no seat taken, nothing written at Google, one `request.approve` audit entry
  (with `details.renewal`) and one `requestApproved` e-mail. Rejected or expired, the license is as it was. Shadow mode
  is as for any escalation.
- An approval answers `409`, and nothing is decided, when the license was renewed since the renewal was asked for (a
  replica of the previous version during an upgrade): reject the request.
- The license ends (planned end, inactivity) before an administrator answers: the renewal is closed as expired (audit
  `request.expire`) and one new request takes its place, with the same justification. Administrators have the whole
  `policy.escalationTimeoutDays` again to decide on it, from the moment it is created (at the upgrade included). It
  keeps a place at the end of the waiting list as of the day the license ended, and is never given a license without
  an approval, even when a seat is free; nobody waits behind it until then. Approved, it is served at that place;
  rejected or expired, nothing is left. It shows in the _Waiting list_ once approved. The holder reads it on
  _My License_ and gets one e-mail, a `removedExpired` (or `removedUnused`) one, instead of the usual removal e-mail,
  with the day before which an administrator has to agree. An alert to the administrators not sent yet is replaced by
  one about the new request; none is sent again.
- An administrator removes the license (`end_reason` `ADMIN_REMOVAL`) while the renewal waits: the renewal is closed
  (audit `request.close`), no request replaces it, and the holder gets one `removedAdmin` e-mail that says so.
- The end is read from the plugin's record of the license: while that record is there, whatever Google says, the
  renewal waits. It is closed by the `purge` run that removes the license, by an approval attempted on it (`409`,
  `details.reason: license-ended`), and at the latest by the `buffer-retry` job.
- When an order switch cannot seat the holder, the escalation is closed instead: the holder is already in the waiting
  list for a new license of a full period, and the e-mail that says so tells them their renewal request is closed.
- The lists and the detail of the administrators mark these requests: `renewal.licenseEndsAt` is until when the
  license runs (`null` once it ended and until the request is replaced), `renewal.renewedSince` is `true` while the request waits and the license was
  renewed since it was asked for (an approval is refused), and `renewal` is `null` for any other request. The request
  that replaced a renewal has `licenseEndedAt`, here and in `GET .../v1/me/status`. `GET .../v1/me/status` gives the
  holder's in `activeLicense.renewalRequest`, its state in `outcome` (`REFUSED`, `PENDING_ADMIN`, `APPROVED`,
  `REJECTED`, `EXPIRED`).

**Upgrading**: before this version a renewal was accepted without any check. From this one, holders who are not
eligible today, exceptions included, are refused at their next renewal and have to escalate: tell your
administrators. A migration adds two columns to `license_requests`; replicas of the previous version keep renewing
without checks until they are replaced.

### CSV separator

Every administration view with an *Export CSV* button has a *CSV separator* choice (comma or semicolon). The browser
remembers it, and the four views use the same one.

### Checked again before serving

A request accepted automatically or approved by an administrator can wait for days. Just before it is served, by the
`queue` or `buffer-retry` job, _Retry now_, or a run that resumes an approval, the directory is asked again, whatever
it answered earlier:

`real` is `http`, `ldap`, `google-workspace` or a directory module of your own; `catalog` is gcp-core's degraded mode.

| The directory now says | Accepted automatically, `real` | Accepted automatically, `catalog` | Approved by an administrator, `real` | Approved by an administrator, `catalog` |
|---|---|---|---|---|
| Eligible | served | served | served | served |
| Refused by an eligibility rule or code | served | served | served | served |
| Inactive | **held** | served | **held** | served |
| Not found | **held** | served | **held** | served |
| An account without a status | kept | kept | served | served |
| No answer | kept | kept | kept | kept |

_Kept_: the request keeps its place and is asked again at the next run. A code or a rule changed since the acceptance
does not undo it, and the catalog proves no departure.

A **held** request gets no license and keeps no seat. It stays in the waiting list (an approval not yet processed moves
there) or in the delayed requests, shown as _Held: the directory no longer confirms the account_ (`waitingFor:
account-gone`), and those behind it are served. The person reads on _My License_ that the request needs an
administrator, without the reason. The administrators are e-mailed once per request (`adminRequestHeld`, audit
`request.hold`); past ten e-mails an hour to an address, the others wait and leave together in one e-mail.

**The access given for it is taken back**: the groups the person was not in when the plugin added them for this
request (noted then, `license_requests.access_added`), unless a license or another request of theirs gives the access.
A removal that fails is tried again at each run until it goes through, and `subscription-refresh` no longer counts the
request as in flight: like anyone without a license, a plain member it finds in a target group is removed, whatever put
them there.

It is released:

- by the directory: once it confirms the account again (record corrected), a later run serves it in its place;
- by an administrator (`gca.admin.queue.manage`): _Remove_ in the waiting list, or _Abandon_ in the delayed requests;
- by the person: they leave the waiting list.

No administrator can give it a license while the directory refuses. When Google already licenses the person, the
license is recorded without the group access, and the access added for the request is taken back. The administrators
are e-mailed once, nothing is sent to the person; the e-mail says whether that access was taken back, could not be yet
(it is tried again at each run), or could not be told and is to be removed by hand.

The groups a person was not in are asked about one by one (`memberships.lookup`) before access is given. In a group of
more than 1,000 direct members the answer cannot be told: that is noted, and a hold then takes nothing back.
`subscription-refresh` still removes the access of whoever has no license; where a license was recorded without the
access, remove it by hand in the access groups.

**Order**: first in, first out among the requests that can be served. Those held, or not answered about, are asked again
first, the longest ago first, within half of the run at most; the other half serves the list.

**Cost and bounds of a run**: one directory lookup per request about to be served or retried, one read of Google's
licensed users for all those it holds, and no more lookups after two minutes. A `queue` run asks again about 200 held
or unchecked requests at most; a `buffer-retry` run makes 200 lookups at most, 100 of them on those held or not
answered about, and none after five in a row without an answer. In shadow mode nothing is served and nobody is asked.

A request submitted and served at once is not asked about again: its directory check can be up to an hour old.
An approval processed by the call that makes it asks the directory right there.

### The waiting list

The administration page has a _Waiting list_ view for `gca.admin.queue.manage`.

- `GET /api/gca-license-manager/v1/admin/queue` lists the waiting requests in the order they are served. `position` is
  the one the user reads; `servingPosition` counts only those that can be served now, `null` for a request passed over
  (and in shadow mode, where nobody is served). `waitingFor` says why: `seat`, `account-gone` (held), `check-failed`,
  `not-in-catalog`, `no-code`, `google-refused` (it keeps its turn) or `shadow-mode`. Paging: `limit` (50 by default, at most 200) and
  `offset`. Filters: `waitingFor`, `priorityClass` (`normal`, `delayed`, `rollover`, `admin-reservation`) and `source`
  (`portal`, `imported`, `admin`, `subscription-change`). There is no search by e-mail, which would put an address in a
  URL.
- `GET .../v1/admin/queue.csv` takes the same filters and gives every matching row, separated by `,` or with
  `delimiter=;`. Each export is audited (`queue.export`: number of rows, separator and filters).
- `GET .../v1/admin/queue/<id>` reads one entry as it is recorded, waiting or not: `state`, `requestStatus`,
  `closedBy` and `closeReason`. The page reads it when the answer of a removal is lost.
- `POST .../v1/admin/queue/<id>/remove` with `{"reason": "..."}` (required, at most 1000 characters) removes a request.
  The requester reads the reason on _My License_ and, unless `notifications.events.requestCancelled` is `false`, in an
  e-mail; they may ask again. A `queue` run passes over a request that such an action holds, and looks at it again at
  the next run. The seat it held is given back, and the group access of a plain member without a license
  is taken back. `404` for an unknown entry, `409` for one already served or gone, or being processed by a job or
  another administrator, `503` when Google cannot say whether it already gave the license, `423` when the license pool
  is busy.
- Every removal and abandon first asks Google whether it already licenses the person, also one added by hand there. If
  it does, nothing is closed: the license is recorded (`outcome: LICENSED`). The group access is given only if the
  directory, asked then, confirms the person (after an approved escalation: still knows them and does not name them
  inactive). Else the license is recorded without it: the answer and the audit row say so, and say whether the person
  already holds the access, in full or in part (`accessAlreadyHeld`: `yes`, `partial`, `no`, `unknown`, `unmanaged`),
  which they then keep (nothing takes it from a license holder: remove it by hand if needed).
  When the check **could not be made** (no answer from the directory, an eligibility rule that threw, no eligibility
  code allowed yet), `subscription-refresh` asks again (at most 20 people a run, the least recently
  asked first, none after five in a row without an answer) and gives the access once they are confirmed (audit
  `license.access.confirmed`). When the directory **answered** (unknown, inactive, no status, or refused by a check),
  the access stays withheld until a renewal of theirs is accepted or approved, or an administrator adds it to the group
  by hand.
  An order switch keeps the state of the record it replaces: the request it makes for a license that does not fit
  carries `access_withheld`, and the directory is asked again before the access is given. A replica of an earlier
  version does not read it in its `queue` and `buffer-retry` jobs either: stop the earlier replicas before an order
  changes.
  During a rolling upgrade, a replica of an earlier version can still give a withheld access at its own
  `subscription-refresh`, and this version then leaves it: once all replicas are upgraded, check the audit rows with
  `accessWithheld` and remove what should not be there. A record made by an earlier replica is not asked again. The
  record does not wait for the group access: when that cannot be given, the answer says so and the next `subscription-refresh` gives it. When the record
  itself cannot be written (for instance its duration was removed from `policy.durations`), the request is kept
  (`outcome: UNRECORDED`). A missing duration never ends such a request: the jobs and *Retry now* keep it while Google
  licenses the person or cannot say.
- A person who leaves the list themselves (`DELETE /v1/me/queue`) is looked up at Google in the same way: a license
  found is recorded and told, and while Google cannot answer nothing changes (`503`).
- Shadow mode: removals work, nothing is written at Google and nothing is e-mailed.

### Delayed requests

The administration page has a _Delayed requests_ view for `gca.admin.queue.manage`: the recovery buffer.

- `GET /api/gca-license-manager/v1/admin/buffer` lists the delayed requests in the order they are retried, then the
  abandoned ones, the latest first: `stage`, `attempts` and `maxAttempts` (`policy.bufferMaxAttempts`), `lastError`,
  dates, and `waitingFor` (`next-retry`, `account-gone`, `google-refused`, `not-in-catalog`, `no-code`, `shadow-mode`).
  Filters:
  `state` (`PENDING`, `ABANDONED`) and `stage` (`CREDENTIALS`, `LICENSE`). `GET .../v1/admin/buffer.csv` gives every
  matching row, separated by `,` or with `delimiter=;`; each export is audited (`buffer.export`).
- Both CSV files hold every matching row, without paging, and are built in memory. Abandoned requests stay in the list,
  so its file grows with time: filter on `state=PENDING` for the delayed ones only.
- `GET .../v1/admin/buffer/<id>` reads one delayed request the same way, with `attempts` and `lastAttemptAt`.
- `POST .../v1/admin/buffer/<id>/retry` does at once what a `buffer-retry` run does for this entry: a new check when
  one is needed (`outcome: REFUSED` closes the request, `ASSIGNED` when the check refuses a person Google already
  licenses, whose license is then recorded, `KEPT` tries nothing), then the fulfilment, which first asks
  Google whether the earlier call had succeeded. It counts as an attempt. Refused in shadow mode (`409`).
- `POST .../v1/admin/buffer/<id>/abandon` with `{"reason": "..."}` closes the request: the seat is given back, the
  group access of a plain member without a license is taken back, the requester reads the reason on _My License_ and in
  the `requestCancelled` e-mail. When Google already licenses the user, nothing is closed and the license is recorded
  (`outcome: LICENSED`). Works in shadow mode, where nothing is written at Google or e-mailed.
- Both answer `404` for an unknown entry, `409` for one closed or being processed, `503` or `423` when nothing could be
  done now.

### Start checks of a live plugin

With `gcaLicenseManager.shadowMode: false`, the backend refuses to start, naming every key to change and no configured
value, unless it has real access and real providers, on a gcp-core that sends its writes. It reads the effective
values, defaults included (also without a `gcpCore` block):

| Setup                                                                                                                       | Refused for                                                                                                       | Change                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Authentication is simulated (`gcpCore.clients.mode: simulated` without an authentication override, or a simulated override) | every setup: each call to Google would be refused                                                                 | `gcpCore.clients.mode: google` (Application Default Credentials) or a real authentication override; remove a simulated one |
| `gcpCore.clients.mode` is `simulated`                                                                                       | `credentials.mode: cloud-identity-groups`, even with a real authentication override: the user would get no access | `gcpCore.clients.mode: google`                                                                                             |
| `gcpCore.shadowMode` is `true` (its default)                                                                                | `credentials.mode: cloud-identity-groups`, and every setup without a notification module of your own              | every group write would be refused, every notification skipped                                                             |
| `gcaLicenseManager.directory.mode` is `simulated` (its default)                                                             | every setup without a directory module of your own                                                                | `gcaLicenseManager.directory.mode: gcp-core`                                                                               |
| gcp-core's directory is simulated (`gcpCore.directory.mode` absent or `simulated`, or a simulated override)                 | every setup without a directory module of your own                                                                | `gcpCore.directory.mode: http`, `ldap` or `google-workspace`; remove a simulated override                                  |
| gcp-core's notifications are simulated (`gcpCore.notifications.mode: simulated`, or a simulated override)                   | every setup without a notification module of your own                                                             | `gcpCore.notifications.mode: smtp`, `backstage-notifications` or `log`; remove a simulated override                        |

The eligibility codes added with the simulated directory (`added_by: system:simulator` in
`allowed_eligibility_codes`) count only with it, in shadow mode; a live plugin adds none.

#### Requests made before going live

Requests checked before going live are checked again. The directory that answered each check is recorded
(`license_requests.dir_provider`, added by a migration that runs at start; requests written before have none and are
checked again too). Unless an administrator approved the request:

- a draft is checked again when its user comes back to submit it;
- a waiting or buffered request is checked again by the `queue` or `buffer-retry` job before it is served. If the
  directory refuses it, Google is asked first: a license it already gave is recorded without the group access (audit
  `request.record`, or `buffer.retry` from _Retry now_) and nothing is closed; while Google cannot say, the request is
  kept and checked again; else it moves to the _Directory KO_ state with the reason, leaves the list and the user is
  told. If the directory does not answer, it keeps its place and is tried again. A request kept this way, or for want of a code, holds
  no reserved seat meanwhile (a retry takes one again); only a waiting one keeps it, when Google already licenses the
  user or cannot be asked.
  A delayed request that is kept because Google cannot say whether it already gave the license, or because that license
  cannot be recorded, keeps its reserved seat.

A waiting request that cannot be checked (the lookup of that account errors, it has no status, or an eligibility rule
throws), while the directory answers for someone else, keeps its place and no longer holds the others back, new
requests included. It is served once its check succeeds. The `queue` run lists these request ids under `checkFailed`
(`job_runs`), and the log says why. While the directory answers for nobody, the list is left as it is, and each run
asks about a few others in turn (five at most, license holders and waiting people), so that accounts that always fail
never hold the list for good (it can take several runs). A run retries the recorded ones, the least recently tried
first, 200 at most, and stops after five failures while nothing answers. After an outage they are served in their
order from the next `queue` run; a request submitted between the end of the outage and that run can still pass those
recorded.

With `gcp.mode: live`, an order left by the Google simulator is no longer current; the next `subscription-refresh`
(_Run now_, or within three hours) selects the order of the billing account.

A plugin in shadow mode always starts, fully simulated included (local demo).

What the check cannot see: gcp-core does not tell whether one of its clients is replaced, and a credentials module of
your own is checked for the authentication only. If you replace `clients.cloudIdentityGroups`, still set
`gcpCore.clients.mode: google` (your client keeps priority; the other gcp-core clients you did not replace then call
Google). In such a setup, a grant that gcp-core refuses at run time (for example `CONFIG_INVALID` from its shadow
boundary) keeps the request waiting, as any [refused access](#when-google-refuses-the-plugin).

### Access given back

`subscription-refresh` puts a license holder back in the target group they miss. For a holder the last monthly re-check
did not confirm (`INELIGIBLE`), it first judges them on the directory as it is now:

| The directory now says | Request or renewal accepted automatically | Approved by an administrator (exception, external account) |
|---|---|---|
| Eligible | put back | put back |
| Refused by an eligibility rule, a code not allowed, an external account | left out | put back |
| No eligibility code allowed yet | put back | put back |
| Inactive (`http`, `ldap`, `google-workspace`, your module) | left out | left out |
| Not found (the same sources) | left out | left out |
| `catalog`: not found | put back | put back |
| `catalog`: a label that says inactive | left out | put back |
| No answer, or not asked in this run | left out (the last re-check stands) | left out until it answers |

Access still held is never removed by this. The summary of each run counts the holders left out (`credentials.leftOut`).
Those the directory refuses are e-mailed to the administrators once per license (`adminAccessLeftOut`, audit
`license.access.left_out`). In shadow mode nobody is asked or told.

### When Google refuses the plugin

A role removed from the backend identity, an expired or missing credential or a disabled API must not cost anyone
their request. When the refusal is the plugin's own:

- the `queue` or `buffer-retry` run stops, is recorded `FAILED` with the refused call in `job_runs`, and leaves
  requests, places and attempts as they are, with no seat reserved;
- a request submitted meanwhile is answered "kept": it joins the waiting list;
- access already given to the group for those tried (more than one person, over several runs) is not taken back at
  once, since they may hold a license the plugin does not know. The next `subscription-refresh` (every three hours by
  default) removes the group access of anyone without a license, plain members only, `reconcileMaxChangesPerRun`
  changes at most; a request tried again meanwhile is given the access again until the refusal ends. It removes nothing while it finds no active
  order, nor in the `none` credentials mode;
- administrators are alerted once per refused call, by an e-mail (`adminAccessRefused`), an error log and an audit
  row `google.access.refused`, until both the group write and an assignment go through again. A request already
  reported for a call does not alert for that call again, unless the case is a certain one (below): one person Google
  refuses does not alert at every run.

Certain cases: no access token, HTTP 401, a refused read of the order or of its users, a refused group lookup, and
`CONFIG_INVALID` from gcp-core. A 403 or a 404, on the membership or on the assignment, can also be about one person,
for example a group policy that refuses that member. The run stops the first time. If the same request is refused
again at a later run, one other request is tried: only a group write and an assignment that both go through prove
that access works. The refused one ends `FAILED` when a still later run proves it again, so it stays while nobody
else is served. Any other refusal (for example HTTP 400 for an address Google does not accept) ends that request
only. An expired credential that gcp-core reports as "unavailable" on a group write alone cannot be told from an
outage: it goes to the recovery buffer, as before.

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
