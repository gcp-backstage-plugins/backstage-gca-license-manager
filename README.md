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
> Pre-alpha, not released: the domain core and the self-service page with its jobs are in review, the admin pages are not built yet. See [Progress](#progress).

**TL;DR**: with thousands of Gemini Code Assist seats, hard-coded order ids break at every renewal, a license without
the IAM roles is useless, pools saturate and nobody can say who holds a seat or why. This plugin answers inside
Backstage: a 9-step request wizard with directory eligibility, a waiting list and a recovery buffer, admin operations
(approvals, **Assign / reserve**, transfers, deviations and back-port, re-date), and observability. Google is the
source of truth for seats, PostgreSQL for intent, dates and history. Status: **pre-alpha, not released**: the domain
core and the self-service page with its jobs are in review, the admin pages are not built yet (see [Progress](#progress)).

## What it changes, concretely

| Without it | With it |
|---|---|
| A renewal creates a new order id and the scripts that hard-code it stop | Orders are **detected at runtime** from their offer; licenses **migrate** to the new pool, reservations first |
| A license is assigned but the user lacks the IAM roles on the target project | The user is added to the **target groups** bound to the roles, reconciled every 3 hours |
| The pool is full, requests pile up in tickets | A **waiting list** with a live position, a **recovery buffer** for Google timeouts that keeps the seat |
| Seats stay held by people who never use them | **Idle reclaim** after N days on database dates (admin reservations excepted), expiry reminders |
| Licenses assigned by another tool or in the console are invisible | **Deviations** (Google only / portal only), **back-port** with the best known dates (`dates_source`) |
| Switching tools is a big bang | **Shadow mode**: every page and job runs, writes to Google are logged and skipped until you switch |
| Nobody can answer "who holds a seat, since when, why" | An append-only **audit log**, an inventory with safe bulk actions, CSV everywhere, business and technical KPIs |

## How it works

![Architecture (pre-alpha, not released): the frontend plugin calls the backend plugin over HTTPS; the backend stores intent, dates and history in PostgreSQL 16, runs the pure engines of the common package, exposes extension points through the node package, calls the Consumer Procurement API through a shadow boundary, and uses the gcp-core service for auth, directory lookups and Cloud Identity group changes](docs/diagrams/architecture.svg)

<!-- Source: docs/diagrams/architecture.json → `python3 .harness/scripts/diagrams-render.py` → .excalidraw (scene,
     editable on excalidraw.com) and .svg. Commit the three files together. Banner and social preview:
     docs/assets/*.html rendered to PNG with Playwright (1280×320 and 1280×640, SUITE.md §8). -->

## Progress

<!-- Kept up to date by `/readme-update` at the end of each lot: one line per lot, state re-read from the issues. -->
<!-- harness:begin progress -->
| Lot | Scope | State | Issue / PR |
|---|---|---|---|
| LOT-001 | M1 Foundation & domain core: configuration, permissions, extension points, pure engines, migrations, Procurement client + simulator, fulfilment | 🟠 in review | [#1](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/issues/1), PR [#42](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/pull/42) |
| LOT-002 | M2 Self-service UI & lifecycle jobs: wizard, 7 user states, 6 jobs, shadow mode and badge, notifications | 🟠 in review | [#2](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/issues/2), PR [#42](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/pull/42) |
| LOT-003 | M3 Admin operations: approvals, Assign / reserve, transfer, allowlist, deviations and back-port, re-date, admin roster, audit | ⚪ to do | [#3](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/issues/3) |
| LOT-004 | M4 BI, reporting & hardening: KPIs, inventory, subscriptions history, jobs panel, importer, BigQuery usage, OpenAPI | ⚪ to do | [#4](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager/issues/4) |
<!-- harness:end progress -->

States: ⚪ to do · 🔵 in progress · 🟠 in review · 🔴 blocked · 🟢 shipped.

## Quick start

**Not yet released.** There is nothing to install in a Backstage app yet: the code of LOT-001 and LOT-002 is in
review and nothing is published to npm. What you can do today (Node `^24.15.0 || ^26.13.0`; Yarn is the release committed in
`.yarn/releases`, so Corepack is not required):

```bash
git clone git@github.com:gcp-backstage-plugins/backstage-gca-license-manager.git
# or: git clone https://github.com/gcp-backstage-plugins/backstage-gca-license-manager.git
cd backstage-gca-license-manager
yarn install --immutable && yarn tsc && yarn lint && yarn test && yarn build
bash scripts/local-check.sh        # the repository checks, the same as CI
```

No `yarn` command on your machine? Run the committed release with Node in place of `yarn`:
`node .yarn/releases/yarn-4.13.0.cjs install --immutable`.

## Configuration

Every key, annotated, with placeholders only: [`templates/app-config.example.yaml`](templates/app-config.example.yaml)
(root `gcaLicenseManager`, shadow mode on). IAM: [docs/iam-permissions.md](docs/iam-permissions.md).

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
