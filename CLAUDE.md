# CLAUDE.md

Instructions for coding agents (Claude Code reads this file; other agents read `AGENTS.md`). Product details: [README.md](README.md).

<!-- harness:begin harness -->
## Shared harness: Belayline 0.10.1

This block is managed by `scripts/harness-sync.sh`, which lives in the [Belayline](https://github.com/francoisgn/belayline-agentic-harness) harness repository, not in this repository: do not edit it here (propose changes in the harness). To update: skill `/harness-update`, or, from the root of this repository, clone the harness at the wanted tag next to it (`git clone --depth 1 --branch vX.Y.Z https://github.com/francoisgn/belayline-agentic-harness.git ../belayline`) then run `../belayline/scripts/harness-sync.sh --target .` (`.harness/docs/ADOPTION.md` §Updates).

**Precedence**: the project rules win over the harness. The project records each deviation from the harness, with its reason, in the "Harness overrides" section of its `AGENTS.md`; its settings go in `.harness/config.json`; everything outside this block belongs to the project. Order on a conflict: "Harness overrides" section, then the rest of the project rules (`AGENTS.md`, `CLAUDE.md`), then `.harness/config.json`, then `.harness/docs/`. Report an unresolved conflict in an issue of the project.

@.harness/docs/ESSENTIALS.md

Read as the task requires (not loaded by default): method `.harness/docs/METHODOLOGY.md`, conventions `.harness/docs/CONVENTIONS.md`, lessons `.harness/docs/LESSONS.md` (self-review before every PR), reviews `.harness/docs/REVIEW-ROUNDS.md`, orchestration and model choice `.harness/docs/ORCHESTRATION.md`, branches and releases `.harness/docs/BRANCHING-RELEASE.md`, CI budget and security `.harness/docs/CI-BUDGET.md`, project README `.harness/docs/README-STANDARD.md`, Mac handoff `.harness/docs/MAC-HANDOFF.md`.
Skills: `/intent`, `/lot-start`, `/lot-finish`, `/local-check`, `/review-round`, `/feedback-triage`, `/lessons-check`, `/readme-update`, `/status-report`, `/compliance-review`, `/lesson-propose`, `/harness-update`.
<!-- harness:end harness -->

## The project
Apache-2.0 Backstage plugin that manages Gemini Code Assist named-user licenses (self-service, admin operations,
observability). Spec (intent): `docs/spec/gca-license-manager-spec.md`, plus the fork lessons of
`docs/spec/fork-lessons-*.md` (operator decision D1, ADR 0004). Suite contract:
[SUITE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/suite/SUITE.md). Four packages
(ADR 0001, yarn workspace `plugins/*`): `plugins/gca-license-manager` (frontend, new frontend system + legacy export),
`plugins/gca-license-manager-backend` (New Backend System: REST `/api/gca-license-manager/v1`, Knex migrations, jobs,
Consumer Procurement client + simulator), `plugins/gca-license-manager-common` (contracts, permissions, **pure
engines**) and `plugins/gca-license-manager-node` (extension points). Behavioural oracle: the Go portal
`gcp-gca-lic-mgmt` (ADR 0003). Public contract for adopters: `templates/`, `HOW_TO_INTEGRATE.md`,
`docs/iam-permissions.md`. Status: pre-alpha, built in lots (`docs/LOTS.md`).

## Build and tests
- `bash scripts/local-check.sh` (`--quick` for changed paths): replays `.github/workflows/ci.yml` (markdownlint,
  actionlint, JSON validity, README check, diagrams, genericity guard and its tests, harness docs checks, the Node
  step, `yarn npm audit`). A missing tool gives INCOMPLETE, never green.
- Node `^24.15.0 || ^26.13.0`; from the root:
  `yarn install --immutable && yarn tsc && yarn lint && yarn test --coverage && yarn build && yarn check:generated`.
  Yarn is the release committed in `.yarn/releases` (no Corepack needed; without a launcher run
  `node .yarn/releases/yarn-4.13.0.cjs`). `yarn test` runs every package's tests: check the count, 0 tests is not green.
- Database tests: PostgreSQL 16 through `GCA_TEST_DATABASE_URL` (CONTRIBUTING.md › Database tests); never SQLite.
- Linux container is enough; nothing here needs a Mac.

## Project conventions
- Genericity (`docs/DECISIONS.md` › `repo.genericity`): no company-specific value; everything is configuration.
- English everywhere. Zod on every API payload; permissions `gca.*` declared in `-common`; identity = lowercased
  e-mail from `coreServices.userInfo`.
- Every external write through the shadow boundary; `shadowMode: true` in the example configuration.
- Business rules: pure, test-first engines in `-common`, citing the oracle as `oracle: <path>:<line>`.
- Migrations additive; Google is the source of truth for seats, PostgreSQL for intent, dates and history.
- A change to a template or the playbook updates `HOW_TO_INTEGRATE.md` in the same PR.

## Branches and CI
Model B: a single integration and default branch, `master`, protected (also in `.harness/config.json`). Branches
`<type>/<short-name>` with type in lot, fix, feat, chore, docs. CI: `.github/workflows/ci.yml` (project checks, a
PostgreSQL 16 service for database tests, nothing on a draft) and `.github/workflows/harness.yml` (labels, hygiene,
settings, docs, security, flow dashboard).

## Project-specific labels
In `.github/labels.local.json`: `area: frontend`, `area: backend`, `area: common`, `area: templates`, `area: docs`,
`area: ci` (one per issue at triage, by the code touched) and `fork-change` (reports from forks, see AGENTS.md).
