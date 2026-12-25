import importlib.util
import pathlib
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "changelog-check.py"


def load():
    spec = importlib.util.spec_from_file_location("changelog_check", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ChangelogCheckTest(unittest.TestCase):
    def missing(self, changed):
        return load().missing_entry(changed)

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

    def test_other_changes_need_no_entry(self):
        self.assertEqual(self.missing(["README.md", "plugins/x-common/src/permissions.test.ts",
                                       "plugins/x-backend/src/plugin.ts"]), [])


if __name__ == "__main__":
    unittest.main()
