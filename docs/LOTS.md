# Lot plan

The plan: scope, dependencies, model tier and priority of each lot. One lot = one milestone of the specification
(spec §11.4) = one epic issue (`type: epic`, title "LOT", its number, then the milestone), its tasks are sub-issues. This file
changes only when the plan changes, **never to record progress**: progress lives in the issues and in the README
progress block (`.harness/docs/METHODOLOGY.md` §5). Decisions behind the plan: [`docs/adr/`](adr/README.md).

**Reading the table.** Difficulty is the model tier of the author (`.harness/docs/ORCHESTRATION.md` §2):
`trivial` fast · `easy` solid · `medium` strong · `hard` frontier; the reviewer is always another model.
"Fork lesson" items come from operator decision D1 ([ADR 0004](adr/0004-fork-lessons.md)); each is listed in the lot
that delivers it so that none is lost.

## Milestones

| Lot | Milestone (spec §11.4) | Outcome | Depends on | Difficulty |
|---|---|---|---|---|
| LOT-001 | M1 — Foundation & Domain Core | Monorepo, configuration, permissions, extension points, pure engines, Knex migrations, Consumer Procurement client + simulator, fulfilment pipeline and seat accounting tested on PostgreSQL 16 | — (engines); `gcp-core` M1 for the groups client and shadow boundary | hard |
| LOT-002 | M2 — End-User Self-Service UI & Lifecycle Jobs | 9-step wizard, 7 user states, renewal, waiting list, buffer, the 6 jobs, shadow mode, notifications | LOT-001, `gcp-core` M1 | hard |
| LOT-003 | M3 — Admin Operations UI | Approvals, queue and buffer views, Assign / reserve, transfer, allowlist, deviations and back-port, journal, links, audit, CSV, admin roster, re-date | LOT-002 | medium |
| LOT-004 | M4 — Admin BI / KPI / Reporting & OSS Hardening | Observability dashboard, inventory and safe bulk actions, technical KPIs, job runner, subscriptions history, bulk importer, BigQuery usage module, OpenAPI, E2E, docs | LOT-003 | medium |

## LOT-001 — M1 Foundation & Domain Core

- Scaffold (done in Phase A): yarn workspace, four packages, CI, harness, docs, templates.
- Configuration: `config.d.ts` and a Zod reader of `gcaLicenseManager` (spec §10), with **links validation**
  (HTTPS only, placeholder domains refused in production — fork lesson brief §6) and `shadowMode`.
- Permissions of spec §3.4 declared in `-common`, registered with `coreServices.permissionsRegistry`.
- Extension points in `-node` (spec §8) + **`gcaExternalGrantsSourceExtensionPoint`** (fork lesson brief §1).
- Pure engines in `-common`, test first, oracle-cited (ADR 0003): eligibility; seat accounting; queue ordering
  (priorities 15 / 10 / 5 / 0); **purge rule on database dates** with `migrated_at` as activity and admin
  reservations never unused (fork lesson brief §1, §3); rollover keep-order (reservations oldest first, then most
  recent usage); **back-port dates with `dates_source`** (`external` → `google` → `default`); **re-date plan and
  14-day purge projection** (fork lesson brief §10); **runtime GCA order detection from offer / product** and
  derived subscription state (fork lesson brief §2); directory re-check due date and outcome.
- Knex migrations for every table of spec §9.1, plus `external_grants` and the **subscriptions history** columns
  (`offer`, `seats_last_known`, `seats_known_at`, `cancelled`, `replaced_by`).
- Consumer Procurement client (ADR 0002) and its deterministic simulator with the e-mail markers of spec §11.2.
- Fulfilment pipeline and seat accounting with PostgreSQL integration tests (advisory lock, 15-minute stale
  reservation rule, buffered keeps its seat).

## LOT-002 — M2 Self-service UI & lifecycle jobs

- REST user endpoints (`/v1/me/status`, `/v1/requests/...`), mandatory escalation reason (fork lesson brief §4).
- 9-step wizard and the 7 center-frame states; renewal; leave the waiting list.
- Jobs: `buffer-retry`, `queue`, `subscription-refresh` (**stores every order seen: subscriptions history with
  successor**), `purge` (**database dates**), `directory-recheck`, `housekeeping`; advisory lock + `job_runs`.
- Shadow mode semantics of the oracle (skipped write records nothing) and the **shadow mode badge** for admins.
- Notifications through `gcp-core` (user guide link in every user e-mail footer, empty link hidden).
- Assigned-by recorded on every path (fork lesson brief §5).

## LOT-003 — M3 Admin operations

Order (`docs/DECISIONS.md` › `lot003.order`): the authorised eligibility codes first, then the approval of
escalations; the other items follow.

- Approvals queue with readable cards (fork lesson brief §4), waiting list, recovery buffer.
- **Assign / reserve** (admin reservation, never shortens, no Google call on a current holder), atomic transfer.
- Allowlist CRUD, deviations and **back-port with `dates_source`**, close record / re-assign / remove from Google.
- **Re-date action** (super admin): dry run with counts and 14-day projection, confirmed apply, audit.
- **Admin roster**: configured admins and super admins with live directory health.
- Notifications journal, link registry, audit log, CSV exports.

## LOT-004 — M4 BI, reporting & hardening

- Business KPIs, consumption, inventory with safe bulk actions (*Reserved by admin* chip; unused filters exclude
  reservations), technical KPIs, scheduled jobs panel with *Run now*.
- **Subscriptions history view** (state, seats with last known count, successor) and *Reserved by admin* tile.
- Generic bulk importer (also fills `external_grants`), optional BigQuery usage module, OpenAPI 3.1, E2E suite,
  documentation and Apache-2.0 compliance review.
