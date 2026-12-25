#!/usr/bin/env python3
"""Warns when a branch changes what an adopter relies on and adds no changelog entry (changelog.d/README.md).

Usage: changelog-check.py [--base <ref>]   (default origin/master; compares the merge base with HEAD)
A warning only: exit 0. Exit 2 when the branch cannot be compared.
"""
import argparse
import fnmatch
import subprocess
import sys

CONTRACT = (
    "templates/*",
    "plugins/*/config.d.ts",
    "plugins/*/migrations/*",
    "plugins/*/src/permissions.ts",
    "docs/iam-permissions.md",
)


def is_entry(path):
    return path == "CHANGELOG.md" or (
        fnmatch.fnmatch(path, "changelog.d/*.md") and path != "changelog.d/README.md")


def missing_entry(changed):
    """The contract files among `changed` when nothing in it is a changelog entry, else nothing."""
    if any(is_entry(path) for path in changed):
        return []
    return [path for path in changed if any(fnmatch.fnmatch(path, glob) for glob in CONTRACT)]


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default="origin/master")
    base = parser.parse_args().base
    diff = subprocess.run(["git", "diff", "--name-only", "-z", f"{base}...HEAD"], capture_output=True, text=True)
    if diff.returncode != 0:
        print(f"changelog-check: cannot compare with {base}: {diff.stderr.strip()}", file=sys.stderr)
        return 2
    files = missing_entry([path for path in diff.stdout.split("\0") if path])
    if files:
        print("::warning::The adopter contract changed without a changelog entry: add a file to changelog.d/ "
              "(see changelog.d/README.md), or say in the PR why an adopter would not notice. Files: "
              + ", ".join(files))
    else:
        print("changelog-check: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
