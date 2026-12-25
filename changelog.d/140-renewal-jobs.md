### Changed

- Every `409` of a renewal, and of the approval of one, names its case in `error.details.reason` (#140).

### Fixed

- A renewal that finds the license pool busy answers `423 LOCKED`, not a server error (#140).
- A removal that an order switch overtakes releases the seat on the new order too before it ends the record (#140).
- The purge sends no expiry reminder with an end date that changed while it ran (#140).
- A stop of the plugin waits, ten seconds at most, for the e-mails being sent (#140).
