"""Retired tools cannot be opened or submitted through their former surfaces."""
import re
import unittest
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from tests.runtime_env import ensure_test_workspace

ensure_test_workspace()

import main
from infinite_canvas.frontend_assets import FrontendStaticFiles

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ("zimage", "enhance", "klein", "angle")


class LocalToolsRetirementTests(unittest.TestCase):
    def test_old_page_urls_redirect_without_serving_retired_code(self):
        app = FastAPI()
        app.mount("/static", FrontendStaticFiles(directory=ROOT / "static"))
        client = TestClient(app)
        for tool in TOOLS:
            with self.subTest(tool=tool):
                response = client.get(f"/static/{tool}.html?v=old", follow_redirects=False)
                self.assertEqual(307, response.status_code)
                self.assertEqual("/", response.headers["location"])
                self.assertEqual("no-cache", response.headers["cache-control"])
                for resource in (f"{tool}.html", f"js/{tool}.js", f"css/{tool}.css"):
                    self.assertFalse((ROOT / "static" / resource).exists())

    def test_navigation_advertises_canvas_online_and_lab_without_retired_tools(self):
        page = (ROOT / "static/index.html").read_text()
        self.assertEqual(["canvas", "online", "lab"], re.findall(r'<ic-nav-item data-page="([^"]+)"', page))
        self.assertNotIn("local-nav-disclosure", page)
        for tool in TOOLS:
            self.assertNotIn(f'frame-{tool}', page)

    def test_removed_http_routes_are_absent_but_shared_generation_remains(self):
        routes = {getattr(route, "path", "") for route in main.app.routes}
        self.assertTrue(
            {"/generate", "/api/generate", "/api/queue_status", "/api/angle/poll_status", "/api/angle/generate", "/api/ms/generate", "/api/canvas-comfy-tasks"}.isdisjoint(routes)
        )
        self.assertTrue({"/api/online-image", "/api/canvas-image-tasks", "/api/canvas-video-tasks"} <= routes)
