### Fixed

- With several target groups, `subscription-refresh` puts a license holder back in the group they are missing from
  (#124).
- A holder the monthly re-check did not confirm is put back in a group only once the directory, asked again, confirms
  them; an administrator's approval still counts. The administrators are told once who is left out (#124).
- When a license found at Google is recorded without the access, a person in some of the groups only is said to hold
  part of it (#124).

### To do when you upgrade

- New notification `adminAccessLeftOut`, on by default: switch it off under `notifications.events` if you do not want
  it (#124).
- With several target groups, the first live runs may add memberships, at most
  `credentials.reconcileMaxChangesPerRun` people a run. A holder who is in a target group only through a nested group
  gets a direct membership too (#124).
