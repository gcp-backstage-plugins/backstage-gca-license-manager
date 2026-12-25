### Changed

- A `409` of `POST /v1/me/renew` names its case in `error.details.reason`; so does the approval of a renewal whose
  license ended, expired or was renewed since it was asked for (#140).

### Fixed

- A renewal, a request, an escalation or a withdrawal that finds the license pool busy answers `423 LOCKED`, not a
  server error (#140).
- A removal that an order switch overtakes releases the seat on the new order too before it ends the record (#140).
- The purge sends no expiry reminder with an end date that changed while it ran, and no idle warning for a license
  that ended meanwhile (#140).
- A stop of the plugin waits, ten seconds at most, for the queue run a freed seat started and for the e-mails being
  sent (#140).
