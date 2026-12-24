# 0006 — Step 7 is called *Project access*

**Status:** Accepted — 2026-12-23 (operator, orchestrator relay; PR #114)

## Context

Specification §4.2 labelled step 7 of the progress tracker "Target Credentials". What the step does is add the user
to the configured groups that give access to the projects; "credentials" reads as a password or a key to the person
who requests a license.

## Options

1. **Keep "Target Credentials"**: matches the first specification; unclear to the user.
2. **"Project access"**: says what the person gets.

## Decision

The step is called **Project access**, on screen and in the e-mails. Specification §4.2 is updated.

## Consequences

Only the wording changes: the step id `credentials`, the buffer stage `CREDENTIALS`, the `gcaLicenseManager.credentials`
configuration and the `GcaCredentialsProvider` extension point keep their names.
