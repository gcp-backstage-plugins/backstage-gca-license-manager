### Fixed

- When a page cannot be read again after an action, it keeps what it showed, told as read earlier, with what was typed
  and what was said of the action; nothing is decided on it until it is read. When the answer of a decision is lost,
  the dialog stays with the reason, says that the outcome is not known, and reads again to find it out (#179).
- After a lost answer, the entry is read by its id to find out what was done and by whom; a later conflict reads as
  "already decided" (#179).

### Added

- `GET /v1/admin/queue/<id>` and `GET /v1/admin/buffer/<id>`, with `gca.admin.queue.manage` (#179).
