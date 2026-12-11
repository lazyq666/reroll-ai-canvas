import re
import unittest
from pathlib import Path

from tests.smart_canvas_test_support import read_smart_canvas_scripts


ROOT = Path(__file__).resolve().parents[1]


class Issue113PromptLibraryModalArchitectureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.page = (ROOT / "static/smart-canvas.html").read_text(encoding="utf-8")
        cls.style = (ROOT / "static/css/smart-canvas.css").read_text(encoding="utf-8")
        cls.host = read_smart_canvas_scripts(ROOT)
        cls.library = (
            ROOT / "static/js/infinite-canvas-ui/prompt-template-library.js"
        ).read_text(encoding="utf-8")

    def test_shared_dialog_is_the_only_modal_shell_and_lives_outside_canvas_shell(self):
        shell_start = self.page.index('<div id="shell"')
        shell_end = re.search(r'<ic-dialog\b[^>]*\bid="smartLogModal"', self.page).start()
        dialog_start = re.search(r'<ic-dialog\b[^>]*\bid="promptTemplateDialog"', self.page).start()
        self.assertGreater(dialog_start, shell_end)
        self.assertIn(
            '<ic-prompt-template-library id="promptTemplatePanel"',
            self.page,
        )
        self.assertIn('size="x-large" dismiss-policy="explicit"', self.page)
        self.assertNotIn('<dialog part="panel"', self.library)
        self.assertNotIn('dialog.showModal()', self.library)
        self.assertIn('<section part="workspace"', self.library)
        self.assertIn("const promptTemplateDialog = document.getElementById('promptTemplateDialog')", self.host)
        self.assertIn('await promptTemplateDialog.show()', self.host)
        self.assertIn(
            "await promptTemplateDialog.hide(event?.detail?.reason || 'programmatic')",
            self.host,
        )
        self.assertNotIn('shell.appendChild(promptTemplatePanel)', self.host)
        opening = re.search(r'<ic-dialog\b[^>]*\bid="promptTemplateDialog"[^>]*>', self.page)[0]
        self.assertIn('content="panel"', opening)
        owner = (ROOT / 'static/js/infinite-canvas-ui/dialog/styles.js').read_text()
        self.assertIn(':host([content="panel"]) [part~="body"] { min-height:0; padding:0; overflow:hidden; }', owner)
        dialog = (ROOT / 'static/js/infinite-canvas-ui/dialog/dialog.js').read_text()
        self.assertIn('DIALOG_STYLES', dialog)

    def test_common_categories_are_a_vertical_sidebar_using_the_public_tabs_contract(self):
        self.assertIn('part="library-layout"', self.library)
        self.assertIn('part="sidebar"', self.library)
        self.assertIn(
            'data-legal-combination="vertical-manual-label"',
            self.library,
        )
        self.assertIn('orientation="vertical"', self.library)
        self.assertIn('activation="manual"', self.library)
        self.assertNotIn('data-legal-combination="horizontal-automatic-label"', self.library)

    def test_category_assignment_moved_out_of_template_editor_and_into_card_drop(self):
        editor = self.library.split('return `<section class="task-surface" part="editor"', 1)[1].split(
            "</section>`;", 1
        )[0]
        self.assertNotIn('data-editor-category', editor)
        self.assertIn('draggable="true" data-template-drag', self.library)
        self.assertIn("this._draggedTemplateId", self.library)
        self.assertIn("this.emit('ic-template-move'", self.library)
        self.assertIn("'ic-template-move'", self.library)
        self.assertNotIn('data-template-move-action', self.library)
        self.assertNotIn('data-template-move-category', self.library)
        self.assertIn('part="template-drag-preview"', self.library)
        self.assertIn('async function movePromptTemplateToCategory(detail={})', self.host)
        self.assertIn("promptTemplatePanel?.addEventListener('ic-template-move'", self.host)

    def test_sidebar_items_reorder_in_place_instead_of_opening_a_second_manager_list(self):
        self.assertIn('data-category-item', self.library)
        self.assertIn('data-category-drag', self.library)
        self.assertIn("this.reorderCategories(sourceId, targetId)", self.library)
        self.assertNotIn('part="category-manager"', self.library)

    def test_classic_canvas_prompt_library_implementation_is_removed(self):
        self.assertFalse((ROOT / "static/js/canvas.js").exists())
        self.assertFalse((ROOT / "static/css/canvas.css").exists())


if __name__ == "__main__":
    unittest.main()
