import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.runtime_env import ensure_test_workspace

ensure_test_workspace()

import main


class GenerationSettingsIntegrationTests(unittest.TestCase):
    def test_workspace_openai_uses_preset_without_a_device_url(self):
        for connection in (
            None, [], [{"id": "openai"}],
            [{"id": "openai", "base_url": ""}],
            [{"id": "openai", "base_url": "  "}],
        ):
            with self.subTest(connection=connection), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                shared = root / "api_providers.json"
                connections = root / "provider-connections.json"
                shared.write_text(json.dumps([{"id": "openai", "name": "OpenAI", "protocol": "openai"}]))
                if connection is not None:
                    connections.write_text(json.dumps({"connections": connection}))
                with (
                    patch.dict(os.environ, {}, clear=True),
                    patch.object(main, "api_providers_file", return_value=str(shared)),
                    patch.object(main, "PROVIDER_CONNECTIONS_FILE", str(connections)),
                    patch.object(main, "API_ENV_FILE", str(root / "api.env")),
                ):
                    provider, = asyncio.run(main.api_providers())["providers"]
                    self.assertEqual("https://api.openai.com/v1", provider["base_url"])
                    self.assertNotIn("base_url", shared.read_text())

    def test_only_known_http_presets_default_and_device_overrides_survive(self):
        presets = {
            "openai": "https://api.openai.com/v1",
            "gemini": "https://generativelanguage.googleapis.com/v1beta",
            "apimart": "https://api.apimart.ai/v1",
            "volcengine": "https://ark.cn-beijing.volces.com/api/v3",
            "deepseek": "https://api.deepseek.com",
            "openrouter": "https://openrouter.ai/api/v1",
            "siliconflow": "https://api.siliconflow.cn/v1",
            "dashscope": "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "zhipu": "https://open.bigmodel.cn/api/paas/v4",
        }
        with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, {}, clear=True):
            root = Path(temporary)
            shared = root / "api_providers.json"
            connections = root / "provider-connections.json"
            items = [{"id": pid, "explicitly_added": True} for pid in presets]
            items += [{"id": "custom-api", "name": "OpenAI"}, {"id": "unknown", "protocol": "openai"}]
            items += [{"id": pid, "name": "Gemini", "protocol": pid} for pid in ("gemini-cli", "codex", "jimeng")]
            shared.write_text(json.dumps(items))
            with (
                patch.object(main, "api_providers_file", return_value=str(shared)),
                patch.object(main, "PROVIDER_CONNECTIONS_FILE", str(connections)),
                patch.object(main, "API_ENV_FILE", str(root / "api.env")),
            ):
                loaded = main.load_api_providers()
                self.assertEqual(len(items), len(loaded))
                for item in loaded:
                    self.assertEqual(presets.get(item["id"], ""), item["base_url"], item["id"])
                by_id = {item["id"]: item for item in loaded}
                for pid in ("gemini", "apimart", "volcengine"):
                    self.assertEqual(pid, by_id[pid]["protocol"])
                main.save_api_providers(loaded)
                self.assertNotIn("base_url", shared.read_text())
                self.assertEqual(presets["openai"], json.loads(connections.read_text())["connections"][0]["base_url"])
                relay = "https://relay.example.test/custom/v1"
                connections.write_text(json.dumps({"connections": [{"id": pid, "base_url": relay} for pid in presets]}))
                for item in main.load_api_providers():
                    if item["id"] in presets:
                        self.assertEqual(relay, item["base_url"])

    def test_legacy_provider_in_a_fresh_workspace_keeps_its_device_relay(self):
        with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, {}, clear=True):
            root = Path(temporary)
            connections = root / "provider-connections.json"
            relay = "https://relay.example.test/custom/v1"
            connections.write_text(json.dumps({"connections": [{"id": "volcengine", "base_url": relay}]}))
            credentials = root / "api.env"
            credentials.write_text("ARK_API_KEY=relay-test-key\n")
            with (
                patch.object(main, "api_providers_file", return_value=str(root / "api_providers.json")),
                patch.object(main, "PROVIDER_CONNECTIONS_FILE", str(connections)),
                patch.object(main, "API_ENV_FILE", str(credentials)),
            ):
                provider, = asyncio.run(main.api_providers())["providers"]
                self.assertEqual(relay, provider["base_url"])
                self.assertTrue(provider["has_key"])
                self.assertEqual("", main.provider_inspection_api_key("volcengine", main.VOLCENGINE_DEFAULT_BASE_URL))

    def test_only_configured_or_explicit_legacy_providers_appear(self):
        with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, {}, clear=True):
            root = Path(temporary)
            shared = root / "api_providers.json"
            connections = root / "provider-connections.json"
            credentials = root / "api.env"
            volcano = {
                "id": "volcengine", "name": "火山引擎", "protocol": "volcengine",
                "base_url": "https://ark.cn-beijing.volces.com/api/v3", "enabled": False,
            }
            modelscope = {
                "id": "modelscope", "name": "ModelScope", "protocol": "openai",
                "base_url": "https://api-inference.modelscope.cn/v1", "enabled": False,
                "image_models": ["Tongyi-MAI/Z-Image-Turbo", "Qwen/Qwen-Image-2512", "Qwen/Qwen-Image-Edit-2511"],
            }
            runninghub = {
                "id": "runninghub", "name": "RunningHub", "protocol": "runninghub",
                "base_url": "https://www.runninghub.cn", "enabled": False,
            }
            with (
                patch.object(main, "api_providers_file", return_value=str(shared)),
                patch.object(main, "PROVIDER_CONNECTIONS_FILE", str(connections)),
                patch.object(main, "API_ENV_FILE", str(credentials)),
            ):
                self.assertEqual({"providers": []}, asyncio.run(main.api_providers()))
                main.save_api_providers([volcano, modelscope, runninghub])
                self.assertEqual({"providers": []}, asyncio.run(main.api_providers()))

                credentials.write_text("MODELSCOPE_API_KEY=legacy-test-key\n")
                main.save_api_providers([volcano, modelscope, {**runninghub, "enabled": True}])
                active = {item["id"]: item for item in asyncio.run(main.api_providers())["providers"]}
                self.assertEqual({"modelscope", "runninghub"}, set(active))
                self.assertTrue(active["modelscope"]["has_key"])
                self.assertEqual(modelscope["image_models"], active["modelscope"]["image_models"])

                main.save_api_providers([
                    {**volcano, "explicitly_added": True},
                    {**modelscope, "chat_models": ["my-custom-model"]},
                    {**runninghub, "base_url": "https://llm.runninghub.cn/v1"},
                ])
                credentials.unlink()
                self.assertEqual(
                    {"volcengine", "modelscope", "runninghub"},
                    {item["id"] for item in asyncio.run(main.api_providers())["providers"]},
                )
                cleared = asyncio.run(main.save_providers([]))
                self.assertEqual({"providers": []}, cleared)
                self.assertEqual({"providers": []}, asyncio.run(main.api_providers()))

    def test_cli_provider_normalization_keeps_only_supported_model_categories(self):
        jimeng = main.normalize_provider({
            "id": "jimeng",
            "protocol": "jimeng",
            "image_models": ["5.0", "jimeng-image-2k"],
            "video_models": ["seedance2.5", "jimeng-video-720p"],
        })
        codex = main.normalize_provider({
            "id": "codex",
            "protocol": "codex",
            "image_models": ["gpt-image-2", "$imagegen"],
            "video_models": ["unsupported-video"],
        })
        gemini = main.normalize_provider({
            "id": "gemini-cli",
            "protocol": "gemini-cli",
            "video_models": ["unsupported-video"],
        })

        self.assertEqual(["5.0"], jimeng["image_models"])
        self.assertEqual(["seedance2.5"], jimeng["video_models"])
        self.assertEqual(["gpt-image-2"], codex["image_models"])
        self.assertEqual([], codex["video_models"])
        self.assertEqual([], gemini["video_models"])

    def test_loading_cli_providers_preserves_saved_model_deletions(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workspace_settings = root / "workspace" / "data" / "api_providers.json"
            device_connections = root / "device" / "provider-connections.json"
            device_credentials = root / "device" / "api.env"
            saved = [
                main.normalize_provider({
                    "id": "jimeng",
                    "name": "即梦 CLI",
                    "protocol": "jimeng",
                    "image_models": ["5.0"],
                    "video_models": [],
                    "model_names": {"5.0": "5.0 Lite"},
                }),
                main.normalize_provider({
                    "id": "codex",
                    "name": "GPT CLI",
                    "protocol": "codex",
                    "image_models": [],
                    "chat_models": ["gpt-5.5"],
                    "video_models": [],
                }),
                main.normalize_provider({
                    "id": "gemini-cli",
                    "name": "Antigravity CLI",
                    "protocol": "gemini-cli",
                    "image_models": [],
                    "chat_models": [],
                    "video_models": [],
                }),
            ]
            with (
                patch.object(main, "api_providers_file", return_value=str(workspace_settings)),
                patch.object(main, "PROVIDER_CONNECTIONS_FILE", str(device_connections)),
                patch.object(main, "API_ENV_FILE", str(device_credentials)),
            ):
                main.save_api_providers(saved)
                providers = main.load_api_providers()

        by_id = {provider["id"]: provider for provider in providers}
        jimeng = by_id["jimeng"]
        self.assertEqual(["5.0"], jimeng["image_models"])
        self.assertEqual([], jimeng["video_models"])
        self.assertEqual("5.0 Lite", jimeng["model_names"]["5.0"])
        self.assertEqual([], by_id["codex"]["image_models"])
        self.assertEqual(["gpt-5.5"], by_id["codex"]["chat_models"])
        self.assertEqual([], by_id["gemini-cli"]["image_models"])
        self.assertEqual([], by_id["gemini-cli"]["chat_models"])

    def test_provider_save_keeps_models_in_workspace_and_credentials_on_device(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workspace_settings = (
                root / "workspace" / "data" / "api_providers.json"
            )
            device_connections = (
                root / "device" / "provider-connections.json"
            )
            device_credentials = root / "device" / "api.env"
            payload = main.ApiProviderPayload(
                id="team-api",
                name="Team API",
                protocol="openai",
                base_url="http://127.0.0.1:9000/v1",
                primary=True,
                image_models=["image-v2"],
                chat_models=["chat-v3"],
                model_names={"image-v2": "Team Image"},
                api_key="device-only-secret",
            )

            with (
                patch.dict(os.environ, {}, clear=False),
                patch.object(
                    main,
                    "api_providers_file",
                    return_value=str(workspace_settings),
                ),
                patch.object(
                    main,
                    "PROVIDER_CONNECTIONS_FILE",
                    str(device_connections),
                ),
                patch.object(
                    main,
                    "API_ENV_FILE",
                    str(device_credentials),
                ),
            ):
                result = asyncio.run(main.save_providers([payload]))

            workspace_text = workspace_settings.read_text(encoding="utf-8")
            device_text = (
                device_connections.read_text(encoding="utf-8")
                + device_credentials.read_text(encoding="utf-8")
            )
            shared = json.loads(workspace_text)[0]
            self.assertEqual(["image-v2"], shared["image_models"])
            self.assertEqual("Team Image", shared["model_names"]["image-v2"])
            self.assertNotIn("127.0.0.1", workspace_text)
            self.assertNotIn("device-only-secret", workspace_text)
            self.assertIn("127.0.0.1", device_text)
            self.assertIn("device-only-secret", device_text)
            self.assertNotIn("IMAGE_MODELS=", device_credentials.read_text())
            self.assertNotIn("CHAT_MODELS=", device_credentials.read_text())
            self.assertEqual(
                "Team Image",
                result["providers"][0]["model_names"]["image-v2"],
            )

    def test_loading_legacy_mixed_settings_leaves_no_reusable_secret_in_workspace(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workspace_settings = (
                root / "workspace" / "data" / "api_providers.json"
            )
            device_connections = (
                root / "device" / "provider-connections.json"
            )
            device_credentials = root / "device" / "api.env"
            workspace_settings.parent.mkdir(parents=True)
            device_credentials.parent.mkdir(parents=True)
            device_credentials.write_text(
                "\n".join(
                    [
                        "API_PROVIDER_LEGACY_API_KEY=device-secret",
                        "COMFLY_BASE_URL=http://this-device.test",
                        "IMAGE_MODELS=old-image",
                        "CHAT_MODELS=old-chat",
                        "MODELSCOPE_CHAT_MODELS=old-ms-chat",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            workspace_settings.write_text(
                json.dumps(
                    [
                        {
                            "id": "legacy-api",
                            "name": "Legacy API",
                            "protocol": "openai",
                            "base_url": "http://localhost:8080",
                            "image_models": ["image-a"],
                            "api_key": "legacy-secret",
                        }
                    ]
                ),
                encoding="utf-8",
            )

            with (
                patch.object(
                    main,
                    "api_providers_file",
                    return_value=str(workspace_settings),
                ),
                patch.object(
                    main,
                    "PROVIDER_CONNECTIONS_FILE",
                    str(device_connections),
                ),
                patch.object(
                    main,
                    "API_ENV_FILE",
                    str(device_credentials),
                ),
            ):
                providers = main.load_api_providers()

            self.assertEqual("http://localhost:8080", providers[0]["base_url"])
            workspace_text = workspace_settings.read_text(encoding="utf-8")
            self.assertNotIn("localhost", workspace_text)
            self.assertNotIn("legacy-secret", workspace_text)
            self.assertIn(
                "legacy-secret",
                device_connections.read_text(encoding="utf-8"),
            )
            credentials_text = device_credentials.read_text(encoding="utf-8")
            self.assertIn("device-secret", credentials_text)
            self.assertIn("COMFLY_BASE_URL", credentials_text)
            self.assertNotIn("IMAGE_MODELS", credentials_text)
            self.assertNotIn("CHAT_MODELS", credentials_text)
            self.assertNotIn("MODELSCOPE_CHAT_MODELS", credentials_text)


if __name__ == "__main__":
    unittest.main()
