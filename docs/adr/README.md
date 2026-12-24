# Architecture decisions (ADR)

One file per decision: `NNNN-short-title.md`, format of the harness template
([`.harness/docs/adr/TEMPLATE.md`](../../.harness/docs/adr/TEMPLATE.md)): Context → Options → Decision →
Consequences. Status: Proposed · Accepted · Superseded by NNNN. A decision that is not in an ADR is not a decision.
An accepted ADR is never rewritten: it is superseded, or amended with a dated note at the end of the file.

Every external fact cites an official source read on the date given in the ADR. What could not be verified is listed
under "Open questions" of the ADR, never stated as a fact. The product intent is the specification
([`docs/spec/gca-license-manager-spec.md`](../spec/gca-license-manager-spec.md)); the suite contract
([SUITE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/suite/SUITE.md)) wins over
local preferences. A deviation from either is an ADR plus a row in [`docs/DECISIONS.md`](../DECISIONS.md).

| ADR | Title | Status |
|---|---|---|
| [0001](0001-architecture-and-package-layout.md) | Architecture and package layout: four packages, New Backend System, gcp-core as a service | Accepted |
| [0002](0002-google-and-data-access.md) | Google and data access: Consumer Procurement client in the plugin, Cloud Identity through gcp-core, ADC only, PostgreSQL 16 with Knex | Accepted |
| [0003](0003-pure-engines-and-behavioural-oracle.md) | Pure engines in `-common`, ported from the behavioural oracle with file:line citations | Accepted |
| [0004](0004-fork-lessons.md) | Fork lessons (D1): database-first dates, external grants, re-date with projection, subscriptions history, runtime order detection, admin reservation, admin roster, shadow badge | Accepted |
| [0005](0005-spec-alignment-with-the-suite.md) | Alignment of the specification with the suite contract (REST `/v1`, `shadowMode`, `-node` package, audit table, providers from gcp-core) | Accepted |
| [0006](0006-project-access-step-label.md) | Step 7 is called *Project access*, not *Target Credentials* | Accepted |

The lot plan that implements these decisions is [`docs/LOTS.md`](../LOTS.md).
