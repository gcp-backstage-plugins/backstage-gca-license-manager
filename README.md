<p align="center">
  <img src="docs/assets/banner.png" width="100%" alt="GCA license manager, open-source plug-in for Backstage: self-service Gemini Code Assist licenses with a waiting list, admin reservations and reconciliation with Google, shadow mode first">
</p>

<h1 align="center">backstage-gca-license-manager</h1>

<p align="center">
  <strong>A Backstage plugin to manage Gemini Code Assist named-user licenses at scale</strong><br>
  <sub>self-service seats · waiting list · admin reservations · reconciliation with Google · idle-seat reclaim · audit and FinOps</sub>
</p>

<p align="center"><sub>license <a href="LICENSE">Apache-2.0</a></sub></p>

<p align="center">
  <a href="https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/actions/workflows/ci.yml/badge.svg"></a>
  <a href="backstage.json"><img alt="Backstage" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fgcp-backstage-plugins%2Fbackstage-gca-license-manager%2Fmaster%2Fbackstage.json&amp;query=%24.version&amp;label=Backstage&amp;color=9BF0E1&amp;logo=backstage&amp;logoColor=black"></a>
  <a href="tsconfig.json"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-plugin_code-3178C6?logo=typescript&amp;logoColor=white"></a>
  <a href="docs/iam-permissions.md"><img alt="Gemini Code Assist" src="https://img.shields.io/badge/Google_Cloud-Gemini_Code_Assist-A142F4?logo=googlecloud&amp;logoColor=white"></a>
  <a href=".github/workflows/ci.yml"><img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&amp;logoColor=white"></a>
  <a href="docs/LOTS.md"><img alt="Status" src="https://img.shields.io/badge/status-pre--alpha-orange"></a>
  <a href="AGENTS.md"><img alt="AGENTS.md" src="https://img.shields.io/badge/AGENTS.md-any_agent-111111"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="CONTRIBUTING.md"><img alt="Contributions welcome" src="https://img.shields.io/badge/contributions-welcome-brightgreen"></a>
  <a href="https://buymeacoffee.com/francoisgn"><img alt="Buy Me a Coffee" src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-francoisgn-FFDD00?logo=buymeacoffee&amp;logoColor=black"></a>
</p>

> [!IMPORTANT]
> Pre-alpha, not released: the domain core (LOT-001) is delivered, the self-service page with its jobs (LOT-002) is in progress, of the admin views the authorised codes, the escalated requests, the waiting list and the delayed requests are built. See [Progress](#progress).

**TL;DR**: with thousands of Gemini Code Assist seats, hard-coded order ids break at every renewal, a license without
the IAM roles is useless, pools saturate and nobody can say who holds a seat or why. This plugin answers inside
Backstage. **Built today**: a 9-step request wizard with directory eligibility, a waiting list and a recovery buffer,
and the jobs that follow a renewed order, reconcile the access groups, reclaim idle seats and record deviations.
Administrators have pages for the authorised codes, for the escalated requests (approve or reject), for the waiting
list (remove) and for the delayed requests (retry or abandon), each with a CSV export; running a job is a REST API.
**Planned, not built**: **Assign / reserve**, transfers, back-port and re-date (their rules
exist as tested engines that nothing calls yet), the other admin pages, the inventory, its CSV exports and KPIs. Google is the
source of truth for seats, PostgreSQL for intent, dates and history. Status: **pre-alpha, not released** (see
[Progress](#progress)).

## Install

**Needs** Backstage 1.58 (1.57 with one more line), PostgreSQL, Yarn 4 and Node `^24.15.0 || ^26.13.0`. The packages
come from GitHub (nothing is on npm yet), pinned to this commit, the one recommended today:

```text
7fae52da89236ed762568d9e4f76ca34921ba720
```

It is the `<sha>` of [Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github); the whole playbook is
[HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md). The plugin starts in **shadow mode**: it writes nothing to Google until you
switch it off.

The suite plugins and gcp-core move together: GCA license manager, Looker core admin and API allowlist at their
recommended commits pin gcp-core `dd90eec`, and an application holds one gcp-core.

## What's new

- **2026-12-25**: the plugins of the suite pin one gcp-core commit, and the _Shadow mode_ badge opens on a tap or a key
  press ([#166](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/pull/166)).
- **2026-12-25**: a holder missing from one of several target groups is put back, one the monthly re-check did not
  confirm only after a new directory answer, and administrators get a new e-mail about those left out: read before you
  upgrade ([#160](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/pull/160)).
- **2026-12-25**: search the escalated requests by e-mail, with a count of those waiting ([#161](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/pull/161)).
- **2026-12-25**: how to go back to an older commit ([#158](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/pull/158)).
- **2026-12-25**: a directory refusal no longer closes a waiting request before Google was asked about its license
  ([#148](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/pull/148), [#151](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/pull/151)).

All changes and what to do when you upgrade: [CHANGELOG.md](CHANGELOG.md).

## What it changes, concretely

Rows marked *planned* are not built yet.

| Without it | With it |
|---|---|
| A renewal creates a new order id and the scripts that hard-code it stop | Orders are **detected at runtime** from their offer; licenses **migrate** to the new pool, reservations first |
| A license is assigned but the user lacks the IAM roles on the target project | The user is added to the **target groups** bound to the roles, reconciled every 3 hours |
| The pool is full, requests pile up in tickets | A **waiting list** with a live position, a **recovery buffer** for Google timeouts that keeps the seat |
| Seats stay held by people who never use them | **Idle reclaim** after N days on database dates (admin reservations excepted), expiry reminders |
| Licenses assigned by another tool or in the console are invisible | **Deviations** (Google only / portal only) are recorded every 3 hours. *Planned*: a screen to read them, and **back-port** with the best known dates (`dates_source`) |
| Switching tools is a big bang | **Shadow mode**: the page and every job run, writes to Google are logged and skipped until you switch |
| Nobody can answer "who holds a seat, since when, why" | An append-only **audit log** is written today. *Planned*: reading it in Backstage, an inventory with safe bulk actions, CSV exports, business and technical KPIs |

## How it works

### The path of a request

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/functional-dark.svg">
  <img src="docs/diagrams/functional.svg" width="100%" alt="Path of a license request: the developer fills in the My License form, the directory check refuses or accepts, a seat is reserved or the request joins the waiting list, shadow mode (the default) closes the request without writing, live mode adds the user to the access groups then assigns the license, with a recovery buffer on timeouts; an hourly purge frees seats for the waiting list">
</picture>

| Step | What happens |
|---|---|
| Request | On *My License*, the developer attests the training, picks a duration and answers the questions |
| Directory check | Account status, format and authorisation of the eligibility code, business unit, then the adopter's own rules. A directory that does not answer is not a refusal: the developer tries again |
| Not eligible | The reason is shown. The developer may escalate or close the request. Administrators manage the authorised codes, and approve or reject escalations, on the administration pages; an escalation nobody decides on expires |
| Seat check | The developer submits the accepted request. It gets a seat when one is free in the Google pool and nobody is waiting; otherwise it joins the **waiting list**, which a job serves in order |
| Shadow mode check | **On by default**: nothing is written to Google, the request is closed and the developer is told; requests already waiting stay in the list |
| Two writes to Google | In live mode: the user joins the access groups, then the license is assigned. After a timeout, a 429 or a 5xx, the request goes to the **recovery buffer**, keeps its seat, and a job tries again |
| License active | *My License* shows the end date; renewal opens a configurable time before it, with the same checks as a request: refused, the license runs to its end and the holder may escalate |
| Hourly purge | In live mode, removes expired licenses and those without recent use (never an admin reservation for lack of use), then has the waiting list served at once |

### What it is made of

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/architecture-dark.svg">
  <img src="docs/diagrams/architecture.svg" width="100%" alt="Architecture (pre-alpha): the adopter's Backstage app adds the frontend and backend plugins; the frontend calls the backend over REST; both import the common package; the backend offers the extension points of the node package to the adopter's modules, stores its data in PostgreSQL, calls the Google Consumer Procurement API in live mode only, and reaches Cloud Identity groups, the user directory and e-mail through gcp-core">
</picture>

| Part | Role | Talks to |
|---|---|---|
| `plugins/gca-license-manager` | Frontend: the *My License* page, the administration pages and their REST client | The backend, as the signed-in user; imports `-common` |
| `plugins/gca-license-manager-backend` | REST API, scheduled jobs, Google client and its simulator, database migrations | PostgreSQL, Google, gcp-core; imports `-common`, offers the extension points of `-node` |
| `plugins/gca-license-manager-common` | Contracts, permissions, configuration reader, pure engines, e-mail texts | No service: a pure library |
| `plugins/gca-license-manager-node` | Extension points: directory, eligibility rules, access, usage, notifications, approval hooks, external grants (registered, not read yet) | Used by the adopter's modules |
| PostgreSQL | Requests, licenses, waiting list, buffer, audit log | |
| Google Consumer Procurement API | Orders and licenses, only with `gcp.mode: live`; the default is a simulator | |
| [gcp-core](https://github.com/gcp-backstage-plugins/backstage-gcp-core) | Sibling repository, pinned to a commit: authentication, shadow writes, UI kit | Cloud Identity groups, the user directory, e-mail (simulated or only logged by default) |
| `templates/` | Adopter kit: configuration, wiring, Terraform, CI jobs | |
| `.github/workflows/` | CI: repository checks, build and tests | |
| `.harness/` | Vendored Belayline: method and checks | |

<!-- Diagrams: edit docs/diagrams/gen.py, then follow docs/diagrams/README.md. Banner and social preview:
     docs/assets/*.html rendered to PNG with Playwright (1280×320 and 1280×640, SUITE.md §8). -->

## Progress

<!-- Kept up to date by `/readme-update` at the end of each lot: one line per lot, state re-read from the issues. -->
<!-- harness:begin progress -->
| Lot | State | Done | Issue / PR |
|---|---|---|---|
| LOT-001 — M1 Foundation & Domain Core | 🟢 shipped | 12/12 | [#1](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/issues/1) · [#42](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/pull/42) |
| LOT-002 — M2 End-User Self-Service UI & Lifecycle Jobs | ⚪ to do | 8/9 | [#2](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/issues/2) |
| LOT-003 — M3 Admin Operations UI | 🔴 blocked | 0/21 | [#3](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/issues/3) · [#100](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/pull/100) |
| LOT-004 — M4 Admin BI / KPI / Reporting & OSS Hardening | 🔴 blocked | 0/5 | [#4](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/issues/4) |
<!-- harness:end progress -->

States: ⚪ to do · 🔵 in progress · 🟠 in review · 🔴 blocked · 🟢 shipped.

## Configuration

Every key, annotated, with placeholders only: [`templates/app-config.example.yaml`](templates/app-config.example.yaml)
(root `gcaLicenseManager`, shadow mode on). IAM: [docs/iam-permissions.md](docs/iam-permissions.md). Who may
do what: [permission policy](HOW_TO_INTEGRATE.md#permission-policy), with a
[file to copy](templates/rbac-policy.csv) for the Backstage Community RBAC plugin.

## Source map

What is in the repository today (the plan is [docs/LOTS.md](docs/LOTS.md)).

<!-- readme:begin sitemap -->
```text
README.md           — this page
AGENTS.md           — rules for coding agents, including those integrating the plugin
HOW_TO_INTEGRATE.md — the adopter playbook, for humans and agents: inspect, configure, wire, verify, report upstream
CLAUDE.md           — entry point for Claude Code: imports AGENTS.md and the Belayline essentials
CONTRIBUTING.md     — how to contribute: issue, branch, checks, draft PR, review
CODE_OF_CONDUCT.md  — participation rules
SECURITY.md         — how to report a vulnerability privately
docs/               — specification and fork lessons, ADRs, operator decisions, lot plan, IAM permissions, diagrams
plugins/            — the four packages: gca-license-manager (frontend), -backend (REST, migrations, jobs), -common (contracts, pure engines), -node (extension points)
templates/          — adopter kit: app-config example, backend and frontend wiring, Terraform IAM, CI jobs
LICENSE             — Apache-2.0
NOTICE              — attribution notice
backstage.json      — the Backstage release the workspace is pinned to
package.json        — yarn workspace root and its scripts
tsconfig.json       — shared TypeScript configuration
yarn.lock           — pinned dependency tree
scripts/            — local-check.sh (the CI replay), genericity guard, generated-file and import-boundary checks
.github/            — CI and harness workflows, issue and PR templates, labels, repository settings
.harness/           — vendored Belayline harness (do not edit)
.claude/            — agents and skills of the harness for Claude Code
```
<!-- readme:end sitemap -->

## Part of the suite

This plugin belongs to the GCP plugin suite for Backstage; the shared conventions are in the suite contract
([SUITE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/suite/SUITE.md)).

| Repository | What it is |
|---|---|
| [backstage-gcp-core](https://github.com/gcp-backstage-plugins/backstage-gcp-core) | gcp-core: shared foundation (auth, directory, groups, notifications, shadow writes, UI kit) |
| [backstage-gca-license-manager](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager) | GCA license manager (this repository) |
| [backstage-looker-core-admin](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin) | Looker (Google Cloud core) admin |
| [backstage-gcp-spend-protection](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection) | Spend protection |
| [backstage-gcp-api-allowlist](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist) | API allowlist |
| [backstage-apigeeX-explorer](https://github.com/gcp-backstage-plugins/backstage-apigeeX-explorer) | Apigee X explorer |

## For coding agents

If you are an agent in **your company's** Backstage repository, read [AGENTS.md](AGENTS.md) and follow
[HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md). **Upstream first**: a problem or a missing hook found while integrating is
reported here before any local patch ([AGENTS.md](AGENTS.md) › Working in a fork). If you work **in this repository**,
[CONTRIBUTING.md](CONTRIBUTING.md) and [docs/LOTS.md](docs/LOTS.md) apply, with the
[Belayline](https://github.com/francoisgn/belayline-agentic-harness) method vendored in `.harness/`.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md): an issue first, a branch,
`bash scripts/local-check.sh`, a draft PR and a review by a model or person other than the author. Architecture
decisions are in [docs/adr/README.md](docs/adr/README.md). Security flaws go through [SECURITY.md](SECURITY.md), never a
public issue. Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE); see [NOTICE](NOTICE). The vendored harness in `.harness/` keeps its own MIT licence
([.harness/LICENSE](.harness/LICENSE)).
