### Fixed

- With several target groups, `subscription-refresh` puts a license holder back in the group they are missing from
  (#124).

### To do when you upgrade

- With several target groups, the first live runs may add memberships, at most
  `credentials.reconcileMaxChangesPerRun` people a run. A holder who is in a target group only through a nested group
  gets a direct membership too (#124).
