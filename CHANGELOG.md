# Changelog

For adopters. There is no release yet: you install a commit of `master` (README › Install), so changes are listed by
the date they reached `master` (UTC). Pending entries are in [changelog.d/](changelog.d/README.md).

Database migrations are additive and run when the backend starts. A version older than the database does not start:
see [Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github) before you go back to an older commit.

## 2026-12-25

### Added

- Administration views _Waiting list_ and _Delayed requests_: filter, export, remove, abandon and retry (#142).
- CSV export of the approved codes and of the escalated requests (#149).
- On the four administration views, a comma or semicolon separator remembered by the browser; every export is
  audited (#149, #152).
- A reference permission policy, [`templates/rbac-policy.csv`](templates/rbac-policy.csv), and a table of what each
  `gca.*` permission opens (#139).
- A navigation entry _GCA licenses_ when the frontend plugin is discovered (#141).
- _Escalated requests_: a search by e-mail, sent in the body of the new route `POST /v1/admin/approvals/search`, and
  the number of waiting requests next to the name of the view (#161).
- The playbook says how to go back to an older commit
  ([Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github)) (#158).

### Changed

- A license found at Google for a person the directory does not confirm is recorded without the group access (#142).
  When the directory did not answer, `subscription-refresh` asks again (#148).
- A directory refusal of a waiting or delayed request asks Google first: a license it already gave is recorded, and
  while Google cannot say, the request is kept (#148).
- Shared foundation `gcp-core` moved to commit `7f3f283` (#144).
- A holder the last monthly re-check did not confirm (`INELIGIBLE`) and who misses a target group is put back only
  after the directory is asked again; who is put back and who is left out is the table of
  [Access given back](HOW_TO_INTEGRATE.md#access-given-back). Access still held is not removed by this (#160).
- The cards of _Escalated requests_ show less; the rest is on the page of the request (#161).
- A `409` of `POST /v1/me/renew`, and of the approval of a renewal whose license ended, expired or was renewed since,
  names its case in `error.details.reason` (#160).
- The _Shadow mode_ badge is a button: its explanation opens on a tap or a key press, not only on hover (#166).

### Fixed

- _Abandon_ and _Remove_ say whether the person already holds the group access (#148).
- A confirmation e-mail is sent by one worker at a time (#148).
- A `queue` run goes past a request held by another action (#148).
- An order switch keeps the state of the record it replaces (#151).
- `subscription-refresh` stores what the directory answered only once Google has been read: a run that cannot read
  Google stores nothing (#154).
- With several target groups, a holder missing from one of them is put back in it (#160).
- A license recorded without the access says when the person holds part of it (`accessAlreadyHeld: partial`) (#160).
- A busy license pool answers `423 LOCKED`, not a server error (#160).
- A removal overtaken by an order switch releases the seat on the new order too before the record ends (#160).
- No expiry reminder with an end date that changed during the purge, and no idle warning for an ended license (#160).
- A stop of the plugin waits, ten seconds at most, for the queue run and the e-mails in hand (#160).
- A renewal whose license was renewed since it was asked for promises no extension; _My License_ says to sign in
  again when the session has expired (#161).

### To do when you upgrade

- Move the `gcp-core` lines of your `resolutions` with the plugin's (#144).
- Migrations run for the closing of requests and the withheld access (#142, #148, #151).
- `gca.admin.queue.manage` now opens two views and their routes: check who holds it (#142).
- Stop the earlier replicas before an order changes. After a rolling update, check the audit rows with
  `accessWithheld` ([The waiting list](HOW_TO_INTEGRATE.md#the-waiting-list)) (#142, #148, #151).
- New e-mail to the administrators, `adminAccessLeftOut`, **on by default**, once per license of a holder the
  directory refuses (those it does not answer about are left out without an e-mail). To switch it off: `gcaLicenseManager.notifications.events.adminAccessLeftOut: false` (#160).
- With several target groups, the first live runs may add memberships, at most
  `credentials.reconcileMaxChangesPerRun` people a run; a holder in a group only through a nested group gets a direct
  membership too (#160).
- With `google-workspace`, list in `googleWorkspace.domains` the domains of your external people who have an account
  there: an address elsewhere is never checked (#160).
- API clients: search the escalated requests with `POST /v1/admin/approvals/search`. `GET /v1/admin/approvals?search=`
  still works and puts the address in the URL, so in the logs of whatever serves the request (#161).
- API clients: handle `423 LOCKED` on a renewal, a request, an escalation and a withdrawal (#160).
- No new migration since `c4b8648`.
- Move the plugins of the suite you installed together: they pin gcp-core `dd90eec`, on every `gcp-core` line (#166).

## 2026-12-24

### Added

- Install from GitHub, pinned to a commit (#128).
- LDAP and Google Workspace directory sources, beside the HTTP API and the catalog (#120).
- External accounts recognised by e-mail patterns or directory attributes: `policy.accounts.externalEmailPatterns`
  and `policy.accounts.externalDirectoryRules` (#119).
- An administration page with the _Approved codes_ view (#114) and the _Escalated requests_ view (#136).
- Administrators approve an escalated request; one that nobody decides on expires (#121).

### Changed

- A renewal applies the checks of a request, and can be escalated when refused (#137).
- External people are always looked up in the directory, at the request, the escalation and the approval (#121).
- _My License_ says when the portal does not manage the project access; its pages use Backstage UI (#114).

### To do when you upgrade

- Load `@backstage/ui/css/styles.css` once in `packages/app`, or the pages have no layout (#114).
- `policy.escalationTimeoutDays` (15 by default, 0 = never) now takes effect: keep the `buffer-retry` job enabled
  ([Phase 2](HOW_TO_INTEGRATE.md#phase-2-configure)) (#121).
- Before going live, make sure external people are in the directory: absent or inactive, they are blocked (except
  with the `catalog` directory, which proves no departure) (#121).
- Tell your administrators: holders who are not eligible today, exceptions included, are refused at their next
  renewal and have to escalate. Replicas of the previous version keep renewing without checks until replaced
  ([Renewals](HOW_TO_INTEGRATE.md#renewals)) (#137).
- `gca.admin.approvals.manage` now also approves, which assigns or extends a license (#121, #137).
- Migrations run for the escalation expiry and the renewals (#121, #137).
- `gcp-core` moved to `1c2392f`, which brings `ldapts`: a Yarn age gate may need it pre-approved
  ([Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github)) (#120).

## 2026-12-23

### Added

- Administration REST API: authorised eligibility codes (#107) and escalated requests, read and rejected (#110).
- E-mails to the administrators about escalations, failed requests and refused access to Google (#108, #111).

### Changed

- A live plugin refuses to start on simulated access, directory or notifications (#83, #86).
- When Google refuses the plugin itself, waiting requests are kept and the run stops (#111).

### Fixed

- Licenses stay on the current order across an order switch, and _My License_ reports the real state of the group
  access (#109).

### To do when you upgrade

- A live plugin needs real access to Google, and a directory and notifications that are not simulated
  ([Start checks](HOW_TO_INTEGRATE.md#start-checks-of-a-live-plugin)) (#83, #86).
- Add your real eligibility codes: those added with the simulated directory count only with it, in shadow mode (#86,
  #107). Requests checked before going live are checked again, unless an administrator approved them (#86).
- Set `roles.adminGroups` to receive the administrators' e-mails; members of `roles.superAdminGroups` are left out of
  them ([Who is told](HOW_TO_INTEGRATE.md#who-is-told-the-administrators)) (#108).
- `gca.admin.allowlist.manage` and `gca.admin.approvals.manage` now open administration routes: check who holds them
  (#107, #110).
- Migrations run for the check source, the reserved order, the access refusals and the e-mail outbox (#86, #108,
  #109, #111).

## 2026-12-22

### To do when you upgrade

- `gcp-core` 0.2.0: a live deployment with `credentials.mode: cloud-identity-groups` sets `gcpCore.shadowMode: false`
  together with `gcaLicenseManager.shadowMode: false`, else the backend refuses to start
  ([Upgrading to gcp-core 0.2.0](HOW_TO_INTEGRATE.md#upgrading-to-gcp-core-020)) (#75).

## 2026-12-11

### Fixed

- A user refused because of the format of their catalog e-mail now leaves a line in the backend log (#65).

## 2026-12-10

### Changed

- A live notice that nobody can receive is journalled `UNREACHABLE`, with an audit row and a warning in the log (#55).

### Fixed

- No second expiry reminder after a renewal made inside the reminder window (#59).
- _Run now_ works for an operator whose catalog user has no e-mail (#60).

### To do when you upgrade

- A migration adds the `UNREACHABLE` status (#55).

## 2026-12-09

### Added

- First version of the plugin: request wizard, waiting list and recovery buffer, lifecycle jobs, shadow mode (#42).
