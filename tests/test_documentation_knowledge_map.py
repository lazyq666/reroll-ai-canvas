import importlib.util
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "lint_repo_contracts", ROOT / "scripts/lint_repo_contracts.py"
)
lint = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(lint)


class DocumentationKnowledgeMapTests(unittest.TestCase):
    def test_agents_instructions_exist_and_stay_concise(self):
        self.assertTrue((ROOT / "AGENTS.md").is_file())

    def test_redundant_document_surfaces_are_removed(self):
        for rel in lint.FORBIDDEN_LEGACY_DOC_SURFACES:
            with self.subTest(surface=rel):
                self.assertFalse((ROOT / rel).exists())

    def test_tracked_markdown_and_adrs_pass_contract_lint(self):
        self.assertEqual([], lint.check_adr_integrity(ROOT))
        self.assertEqual([], lint.check_markdown_links_and_surfaces(ROOT))

if __name__ == "__main__":
    unittest.main()
