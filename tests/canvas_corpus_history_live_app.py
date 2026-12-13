"""Local test application with two accessible Canvases and a private fixture."""

import io
import json
import os
import socket
import tempfile
from pathlib import Path

import uvicorn
from PIL import Image

from tests.runtime_env import configure_test_workspace
from tests.test_canvas_corpus import document, seed


BROWSER_PROMPT = "瓷灯笼边缘保留微光。\nUse soft side lighting and a textured ceramic glaze."


def main():
    with tempfile.TemporaryDirectory(prefix="reroll-corpus-") as directory:
        root = Path(directory)
        os.environ["INFINITE_CANVAS_STATE_DIR"] = str(root / "state")
        os.environ["INFINITE_CANVAS_INSTANCE_STATE_DIR"] = str(root / "instance")
        configure_test_workspace(root / "workspace", root / "state")
        from infinite_canvas.content import WorkspaceContent
        from infinite_canvas.sqlite_workspace_bootstrap import bootstrap_fresh_workspace_sqlite
        from infinite_canvas.workspace import WorkspaceService
        from infinite_canvas.workspace_storage import WorkspaceStorage

        service = WorkspaceService(WorkspaceStorage(root / "installation", state_dir=root / "state"))
        bootstrap_fresh_workspace_sqlite(WorkspaceContent(service.current()), workspace_id=service.ensure_identity())
        import main as application

        password = os.environ["CORPUS_TEST_PASSWORD"]
        admin = application.AUTH_SYSTEM.create_user(username="corpus_admin", password=password, role="admin")
        user = application.AUTH_SYSTEM.create_user(username="corpus_editor", password=password, role="designer")
        application.AUTH_SYSTEM.save_agent_settings(admin, {"enabled": True})
        token = application.AUTH_SYSTEM.create_agent_token(user, "local browser fixture", ["authoring"])

        def image(name, color):
            stream = io.BytesIO()
            Image.new("RGB", (96, 64), color).save(stream, format="PNG")
            return {
                **application.current_workspace_media().import_bytes(stream.getvalue(), name=name).public(),
                "width": 96, "height": 64,
            }

        output = image("lantern.png", "#b35e2b")
        reference = image("glaze.png", "#534438")
        store = application.CANVAS_SYNC._canvas_store()
        seed(store, document("history-source", admin, [{
            "id": "finished", "title": "Ceramic lantern", "type": "smart-image",
            "x": 200, "y": 100, "w": 280, "h": 200, "runPrompt": BROWSER_PROMPT, "runAt": 200,
            "runSettings": {"provider_id": "fixture", "model": "fixture-ceramic", "apiKind": "image", "ratio": "square"},
            "images": [output], "runInputRefs": [reference],
        }], title="Studio archive"), admin)
        seed(store, document("history-private", admin, [{
            "id": "private-result", "type": "smart-image", "runPrompt": "Private specimen",
            "runAt": 201, "images": [image("private.png", "#bd974d")],
        }], title="Hidden board", visibility="private"), admin)
        seed(store, document("history-target", user, [{
            "id": "composer-target", "type": "smart-image", "title": "Lantern draft",
            "x": 0, "y": 0, "w": 280, "h": 200, "referenceGenerationKind": "image",
            "manualInputRefs": [reference],
        }], templates=[application.normalize_canvas_prompt_template({
            "id": "promote-fixture", "name": "Rimfall4321 lighting preset", "positive": "Soft blue rim light.",
        })], title="Reuse target"), user)

        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        sock.listen(128)
        print(json.dumps({
            "port": sock.getsockname()[1],
            "cookie": application.AUTH_SYSTEM.create_session(user["id"]),
            "token": token["token"],
            "prompt": BROWSER_PROMPT,
            "output_url": output["url"],
            "reference_url": reference["url"],
        }), flush=True)
        try:
            uvicorn.Server(uvicorn.Config(application.app, log_level="warning",
                                         ws_ping_interval=None, ws_ping_timeout=None)).run(sockets=[sock])
        finally:
            application.release_workspace_occupation()


if __name__ == "__main__":
    main()
