### Fixed

- Requests escalated in shadow mode were never announced, then expired undecided once live. The first live run now
  sends one alert for those still waiting, and their delay to decide starts when an administrator was told.
- Live, an idle warning or expiry reminder that shadow mode skipped counted as told. It is sent again, and an idle
  removal waits the whole delay of a warning really sent.
- A change of order seen in shadow mode now says how many licenses were not assigned on the new order.

### To do when you upgrade

- A live plugin now refuses to start while `gcpCore.shadowMode` is `true` (its default) and the notifications go
  through gcp-core: set `gcpCore.shadowMode: false`.
- One migration (two columns on `license_requests`), applied at start.
- Read "The day you leave shadow mode" in HOW_TO_INTEGRATE.md before you switch.
