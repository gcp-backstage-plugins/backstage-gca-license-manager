### Fixed

- With several target groups, `subscription-refresh` puts a license holder back in the group they are missing from
  (#124).
- The reconciliation follows the last directory check: a holder the monthly re-check did not confirm is not put back
  in a group (#124).
- When a license found at Google is recorded without the access, a person in some of the groups only is said to hold
  part of it (#124).

### To do when you upgrade

- With several target groups, the first live runs may add memberships, at most
  `credentials.reconcileMaxChangesPerRun` people a run. A holder who is in a target group only through a nested group
  gets a direct membership too (#124).
