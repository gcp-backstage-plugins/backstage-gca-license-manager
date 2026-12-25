### Added

- _Escalated requests_: a search by e-mail, sent in the body of the new route `POST /v1/admin/approvals/search`
  (permission `gca.admin.approvals.manage`), and the number of waiting requests next to the name of the view (#138).

### Changed

- The cards of _Escalated requests_ keep to the person, the reason, the check, the duration and the expiry; the rest is
  on the page of the request (#138).

### Fixed

- A renewal whose license was renewed since it was asked for promises no extension (#138).
- *My License* says to sign in again when the session has expired, and a cancelled decision that found the request
  changed shows it as it is (#138).
