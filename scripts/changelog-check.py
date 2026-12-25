#!/usr/bin/env python3
"""Warns when a branch changes what an adopter relies on and adds no changelog entry (changelog.d/README.md).

Usage: changelog-check.py [--base <ref>]   (default origin/master; compares the merge base with HEAD)
A warning only: it exits 0, also when the branch cannot be compared.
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


def missing_entry(changes):
    """The contract files of `changes`, (git status, path) pairs, when none of them is a changelog entry."""
    if any(status != "D" and is_entry(path) for status, path in changes):
        return []
    return [path for _, path in changes if any(fnmatch.fnmatch(path, glob) for glob in CONTRACT)]


def warning(message):
    """One GitHub workflow command: a file name cannot end it or start another."""
    for char, code in (("%", "%25"), ("\r", "%0D"), ("\n", "%0A")):
        message = message.replace(char, code)
    print(f"::warning::{message}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default="origin/master")
    base = parser.parse_args(argv).base
    diff = subprocess.run(["git", "diff", "--name-status", "--no-renames", "-z", f"{base}...HEAD"],
                          capture_output=True)
    if diff.returncode != 0:
        reason = diff.stderr.decode(errors="replace").strip()
        warning(f"changelog-check: cannot compare with {base}, nothing checked: {reason}")
        return 0
    # -z: status, NUL, path, NUL. A name that is not UTF-8 is shown with replacement characters.
    fields = diff.stdout.decode(errors="replace").split("\0")[:-1]
    files = missing_entry(list(zip(fields[::2], fields[1::2])))
    if files:
        warning("The adopter contract changed without a changelog entry: add a file to changelog.d/ "
                "(see changelog.d/README.md), or say in the PR why an adopter would not notice. Files: "
                + ", ".join(files))
    else:
        print("changelog-check: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
