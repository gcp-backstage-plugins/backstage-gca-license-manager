### Changed

- A request accepted or approved earlier is checked in the directory again just before it is served. Whoever is gone
  gets no license: the request is held, shown as such in _Waiting list_ and _Delayed requests_, and the administrators
  are told once, and the access given for it is taken back. While the directory is down, or gives no status, the
  request keeps its place
  ([Checked again before serving](../HOW_TO_INTEGRATE.md#checked-again-before-serving)) (#26).

### To do when you upgrade

- A migration adds `license_requests.held_at` and `access_added`, and `buffer_entries.check_tried_at`. Stop the
  earlier replicas rather than roll: they read none of them, and serve a held request. To go back, see
  [Install from GitHub](../HOW_TO_INTEGRATE.md#install-from-github) (#26).
- New notification `adminRequestHeld`, on by default (`notifications.events`) (#26).
- A client of `GET /v1/admin/queue` or `/buffer` may now read `waitingFor: account-gone` (#26).
- Expect one directory lookup for each request about to be served, one a run for each held request, one read of
  Google's licensed users in a run that holds requests, and one membership lookup per target group before access is
  given (#26).
