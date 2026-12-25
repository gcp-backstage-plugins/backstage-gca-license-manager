### Changed

- A request accepted or approved earlier is checked in the directory again just before it is served. Whoever is gone
  gets no license: the request is held, shown as such in _Waiting list_ and _Delayed requests_, and the administrators
  are told once. While the directory is down the request keeps its place
  ([Checked again before serving](HOW_TO_INTEGRATE.md#checked-again-before-serving)) (#26).

### To do when you upgrade

- A migration adds `license_requests.held_at` and `buffer_entries.check_tried_at`. Stop the earlier replicas rather
  than roll: they read neither, and serve a held request (#26).
- New notification `adminRequestHeld`, on by default (`notifications.events`) (#26).
- A client of `GET /v1/admin/queue` or `/buffer` may now read `waitingFor: account-gone` (#26).
- Expect one directory lookup for each request about to be served, and one a run for each held request (#26).
