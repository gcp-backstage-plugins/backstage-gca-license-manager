# Contributing

Humans and coding agents follow the same path. The agents' rules are in [AGENTS.md](AGENTS.md) and `CLAUDE.md`; this
file is the way in for everyone. The project is **pre-alpha**: the code is built in lots, see
[docs/LOTS.md](docs/LOTS.md). It is part of a suite whose shared contract is
[SUITE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/suite/SUITE.md).

## In short

1. **An issue first**: look for a duplicate, then describe the intent (user story, error behaviours, acceptance
   criteria, test plan (TDD), definition of done) with one of the forms (bug, feature, task, feedback, fork change). A
   small fix can do without one (`Direct-PR: <reason>` in the PR).
2. **Claim the issue**: a comment whose first line is `/claim <agent-id>` (a human: your handle), followed by a 3 to
   5 bullet plan. Do not take over an issue that is already claimed.
3. **A branch** `<type>/<short-name>` (`lot`, `fix`, `feat`, `chore`, `docs`) from the up-to-date `master`; atomic
   commits, one per issue. `master` is the only long-lived branch.
4. **Test first**: the test is written first and seen red for the right reason; business rules live in the pure
   engines of `plugins/gca-license-manager-common/src/engine` ([ADR 0003](docs/adr/0003-pure-engines-and-behavioural-oracle.md)).
   A rule ported from the behavioural oracle cites it (`oracle: <path>:<line>`).
5. **Local checks before pushing**:
   ```bash
   bash scripts/local-check.sh          # same steps as .github/workflows/ci.yml; INCOMPLETE means a tool is missing
   bash scripts/local-check.sh --quick  # only the steps whose paths changed
   ```
   The Node step needs Node `^24.15.0 || ^26.13.0` and runs, from the root:
   `yarn install --immutable && yarn tsc && yarn lint && yarn test --coverage && yarn build && yarn check:generated`.
   No `yarn` command on your machine? Run the committed release with Node in place of `yarn`:
   `node .yarn/releases/yarn-4.13.0.cjs install --immutable`.
   Database tests need a PostgreSQL 16 reachable through `GCA_TEST_DATABASE_URL` (CI starts a service container;
   locally, see [Database tests](#database-tests)); without the variable they are skipped and the run says so.
6. **A draft PR**, `Closes #n` per issue, what was verified, what was not. "Ready for review" when everything is done
   and reviewed: the CI does not run on a draft.
7. **Review**: a reviewer different from the author (a human, or another model for an agent). Answer every finding.

No Developer Certificate of Origin (DCO) sign-off is required. By contributing you agree that your contribution is
licensed under the [Apache License 2.0](LICENSE).

## Database tests

```bash
export PATH=/usr/lib/postgresql/16/bin:$PATH
initdb -D /tmp/gca-pg -U postgres --auth=trust
pg_ctl -D /tmp/gca-pg -o "-p 55432 -k /tmp" -l /tmp/gca-pg.log start
export GCA_TEST_DATABASE_URL=postgres://postgres@localhost:55432/postgres
yarn test
```

Never SQLite: partial unique indexes, advisory locks and `TIMESTAMPTZ` behave differently (SUITE.md §3).

## Labels and triage

Every issue carries a type, a priority, a difficulty and a status (`status: needs-triage` until the maintainer sets
the others; then `status: ready`, `status: claimed`, `status: blocked`, `status: needs-decision`). Project labels say
where the work is: `area: frontend`, `area: backend`, `area: common`, `area: templates`, `area: docs`, `area: ci`.
Reports from forks carry `fork-change`.

## Lots and architecture decisions

Work is planned in lots ([docs/LOTS.md](docs/LOTS.md)): one `type: epic` issue per lot, sub-issues for the tasks. A
decision that is hard to reverse (a table shape, an API contract, a deviation from the specification) is recorded as
an ADR ([docs/adr/README.md](docs/adr/README.md)) in the same PR, and a deviation also as a row of
[docs/DECISIONS.md](docs/DECISIONS.md) plus an issue `status: needs-decision`.

## What a PR must keep true

- The tests pass, and each new test fails without the change.
- `templates/`, `HOW_TO_INTEGRATE.md`, `docs/iam-permissions.md` and the REST API are a public contract: changes are
  backward compatible (new fields optional or with a default) and `HOW_TO_INTEGRATE.md` stays true.
- Migrations are additive; a released migration is never edited.
- A change an adopter would notice adds a file to [`changelog.d/`](changelog.d/README.md), upgrade notes included.
- Every external write goes through the shadow boundary (shadow mode is the default of the example configuration).
- The README stays up to date: badges, architecture diagram, progress table (`/readme-update`).
- No secret, no personal data, no company name, billing account, order id, group address, project id or internal URL
  in the code, the tests, the logs, the examples or the PR.
- Never invent a Google Cloud or Backstage API, field or permission: cite the official documentation.

## Genericity: nothing company-specific

The repository is used as is by every adopter (`docs/DECISIONS.md` › `repo.genericity`). Every company value is
configuration, and examples use placeholders: angle-bracket tokens (`<billing-account-id>`, `<gcp-project-id>`,
`<group-email>`, `<email>`, `<host>`), reserved domains (`example.com`, `example.org`, `example.net`, `*.test`,
`*.invalid`, RFC 2606 / RFC 6761). `scripts/genericity-check.py` enforces it in CI and in `scripts/local-check.sh`
(its own tests: `python3 -m unittest discover -s scripts/tests`). Only a legitimate exception (an official
documentation host, a Google API endpoint) goes in `scripts/genericity-allowlist.txt`, one line per exception, with
its reason:

```text
rule-id  path-glob  exact-text  # reason
```

## Working in a fork

Changed the plugin, a template or the playbook in your fork? Open a **Fork change** issue here with the intent, the
change and the failure it answers, even if you do not plan a PR (**upstream first**, SUITE.md §7). Coding agents in a
fork do it for you, with your OK: see [AGENTS.md](AGENTS.md) › Working in a fork.

## Reporting a flaw

Never in a public issue: use the repository's Security tab, "Report a vulnerability" ([SECURITY.md](SECURITY.md)).
