import contextlib
import importlib.util
import io
import os
import pathlib
import subprocess
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "changelog-check.py"


def load():
    spec = importlib.util.spec_from_file_location("changelog_check", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ChangelogCheckTest(unittest.TestCase):
    def missing(self, changed, deleted=()):
        return load().missing_entry([("M", p) for p in changed] + [("D", p) for p in deleted])

    def test_a_contract_change_without_an_entry_is_reported(self):
        for path in (
            "templates/app-config.example.yaml",
            "templates/terraform/main.tf",
            "plugins/x-backend/config.d.ts",
            "plugins/x-backend/migrations/20260101000000_x.js",
            "plugins/x-common/src/permissions.ts",
            "docs/iam-permissions.md",
        ):
            self.assertEqual(self.missing([path]), [path], path)

    def test_a_fragment_or_the_changelog_is_an_entry(self):
        for entry in ("changelog.d/12-x.md", "CHANGELOG.md"):
            self.assertEqual(self.missing(["templates/a.yaml", entry]), [], entry)

    def test_the_readme_of_the_fragments_is_not_an_entry(self):
        self.assertEqual(self.missing(["templates/a.yaml", "changelog.d/README.md"]), ["templates/a.yaml"])

    def test_a_deleted_entry_is_not_an_entry(self):
        for entry in ("changelog.d/12-x.md", "CHANGELOG.md"):
            self.assertEqual(self.missing(["templates/a.yaml"], [entry]), ["templates/a.yaml"], entry)

    def test_a_deleted_contract_file_is_reported(self):
        self.assertEqual(self.missing([], ["templates/a.yaml"]), ["templates/a.yaml"])

    def test_other_changes_need_no_entry(self):
        self.assertEqual(self.missing(["README.md", "plugins/x-common/src/permissions.test.ts",
                                       "plugins/x-backend/src/plugin.ts"]), [])


class ChangelogCheckRunTest(unittest.TestCase):
    """The script on a real repository: it warns and never fails."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = directory.name
        self.git("init", "-q", "-b", "base")
        self.commit(b"a.txt")
        self.git("checkout", "-q", "-b", "work")

    def git(self, *args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false",
                        *args], cwd=self.root, check=True)

    def commit(self, name):
        path = os.path.join(os.fsencode(self.root), name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb"):
            pass
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "x")

    def run_check(self, base="base"):
        out = io.StringIO()
        here = os.getcwd()
        os.chdir(self.root)
        try:
            with contextlib.redirect_stdout(out):
                code = load().main(["--base", base])
        finally:
            os.chdir(here)
        return code, out.getvalue()

    def test_a_file_name_cannot_add_a_line_to_the_log(self):
        self.commit(b"templates/50%\r\n::error::forged")
        code, out = self.run_check()
        self.assertEqual(code, 0)
        self.assertEqual(len(out.splitlines()), 1, out)
        self.assertIn("templates/50%25%0D%0A::error::forged", out)

    def test_a_file_name_that_is_not_utf8_does_not_fail(self):
        self.commit(b"templates/\xff.yaml")
        code, out = self.run_check()
        self.assertEqual(code, 0)
        self.assertTrue(out.startswith("::warning::"), out)

    def test_a_missing_base_is_a_warning(self):
        code, out = self.run_check("origin/nowhere")
        self.assertEqual(code, 0)
        self.assertEqual(len(out.splitlines()), 1, out)
        self.assertTrue(out.startswith("::warning::changelog-check: cannot compare"), out)


if __name__ == "__main__":
    unittest.main()
