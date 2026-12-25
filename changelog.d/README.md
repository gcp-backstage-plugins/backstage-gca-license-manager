# Pending changelog entries

A pull request that changes what an adopter sees (a page, a route, a configuration key, a permission, a migration,
a template, a playbook step, a fix of a behaviour) adds **one file** here, `<issue>-<slug>.md`, so that parallel pull
requests do not conflict:

```markdown
### Added

- What an adopter gets, in their words (#123).

### To do when you upgrade

- The migration, permission, configuration key, behaviour change or rolling-update caution (#123).
```

Use the headings of [CHANGELOG.md](../CHANGELOG.md) that apply: **Added**, **Changed**, **Fixed**, **To do when you
upgrade**. A security fix is said in neutral words, never how to use the flaw.

A link in an entry is relative to this folder (`../HOW_TO_INTEGRATE.md#…`); drop the `../` when folding.

**Folding.** The pull request that moves the recommended commit (README › Install) moves these lines into
[CHANGELOG.md](../CHANGELOG.md) under the date, updates README › What's new, and deletes the files. Lines folded
there describe the code of the commit recommended.

`scripts/changelog-check.py` warns in CI when a pull request changes `templates/`, a `config.d.ts`, a migration, the
permissions or `docs/iam-permissions.md` without an entry.
