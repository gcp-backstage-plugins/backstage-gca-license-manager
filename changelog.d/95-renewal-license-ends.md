### Changed

- When a license ends before an administrator has answered its escalated renewal, the renewal is closed and one new
  request takes its place: it keeps a place at the end of the waiting list as of that day, and is never served without
  an approval, with the whole escalation delay again. The holder gets one e-mail about it and reads it on
  _My License_ ([Renewals](../HOW_TO_INTEGRATE.md#renewals)) (#95).
- When an administrator removes a license while its renewal waits, the renewal is closed and the holder told (#95).

### To do when you upgrade

- A migration adds `license_requests.license_ended_at`. To go back, see
  [Install from GitHub](../HOW_TO_INTEGRATE.md#install-from-github) (#95).
- Renewals already waiting for a license that has ended are replaced the same way at the first `buffer-retry` run, and
  their holders e-mailed (#95).
- A replica of the previous version still assigns a new license when such a renewal is approved on it, and gives a
  replaced request its place at the approval only: stop the earlier replicas rather than roll (#95).
- A client of `GET /v1/admin/approvals` or `/me/status` may read `licenseEndedAt` (#95).
