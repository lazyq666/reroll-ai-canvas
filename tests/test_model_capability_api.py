import unittest
import tempfile
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from fastapi import HTTPException

from tests.runtime_env import ensure_test_workspace


ensure_test_workspace()

import main


class ModelCapabilityApiTests(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def workbench_catalog(path):
        return main.ModelCapabilityCatalog(
            image_registry=main.ImageCapabilityRegistry(
                Path(main.BASE_DIR) / "resources" / "image-model-capabilities.json"
            ),
            video_registry=main.VideoCapabilityRegistry(
                Path(main.BASE_DIR) / "resources" / "video-model-capabilities.json"
            ),
            text_path=Path(main.BASE_DIR) / "resources" / "text-model-capabilities.json",
            revision_paths=(
                Path(main.BASE_DIR) / "resources" / "image-model-capabilities.json",
                Path(main.BASE_DIR) / "resources" / "video-model-capabilities.json",
                Path(main.BASE_DIR) / "resources" / "text-model-capabilities.json",
            ),
            published_path=path,
        )

    async def test_unified_api_resolves_all_three_media_kinds(self):
        image = await main.model_capability(
            "apimart", "gpt-image-2-official", "image.generate"
        )
        video = await main.model_capability(
            "jimeng", "seedance2.5", "video.generate"
        )
        text = await main.model_capability(
            "codex", "gpt-5.5", "text.generate"
        )

        self.assertEqual("supported", image["support_state"])
        self.assertEqual("supported", video["support_state"])
        self.assertEqual("unknown", text["support_state"])
        self.assertEqual(
            image["catalog_revision"], video["catalog_revision"]
        )
        self.assertEqual(
            image["catalog_revision"], text["catalog_revision"]
        )

    async def test_model_fetch_attaches_review_summary_and_hides_private_snapshot(self):
        manager = Mock()
        manager.collect_model_discovery = AsyncMock(
            return_value={
                "ok": True,
                "source_count": 1,
                "record_count": 2,
                "drafts_created": 1,
                "evidence_created": 1,
                "sources": [],
                "errors": [],
            }
        )
        with patch.object(main, "MODEL_CAPABILITY_DISCOVERY", manager):
            result = await main._attach_fetch_time_capability_review(
                {
                    "all": ["gemini-2.5-pro"],
                    "chat_models": ["gemini-2.5-pro"],
                    "_capability_discovery": {"kind": "gemini-api"},
                },
                provider_id="gemini-team",
                base_url="https://generativelanguage.googleapis.com",
                protocol="gemini",
            )

        self.assertNotIn("_capability_discovery", result)
        self.assertEqual(1, result["capability_review"]["drafts_created"])
        manager.collect_model_discovery.assert_awaited_once()
        self.assertEqual(
            ["gemini-2.5-pro"],
            manager.collect_model_discovery.call_args.kwargs["chat_model_ids"],
        )

    async def test_model_fetch_keeps_models_when_capability_source_fails(self):
        manager = Mock()
        manager.collect_model_discovery = AsyncMock(
            side_effect=RuntimeError("bad capability source")
        )
        with patch.object(main, "MODEL_CAPABILITY_DISCOVERY", manager):
            result = await main._attach_fetch_time_capability_review(
                {"all": ["model-a"], "chat_models": []},
                provider_id="apimart",
                base_url="https://api.apimart.ai",
                protocol="apimart",
            )

        self.assertEqual(["model-a"], result["all"])
        self.assertFalse(result["capability_review"]["ok"])

    async def test_unified_api_exposes_layer_decomposition_contract(self):
        capability = await main.model_capability(
            "apimart", "seedream-5-0-pro", "image.layer_decomposition"
        )

        self.assertEqual("supported", capability["support_state"])
        self.assertEqual(1, capability["inputs"]["image"]["minimum"])
        self.assertEqual(1, capability["inputs"]["image"]["maximum"])
        self.assertEqual(
            ["auto", "1K", "1.5K", "2K"],
            capability["parameters"]["resolution_tier"]["values"],
        )
        self.assertEqual(1, capability["parameters"]["count"]["maximum"])
        self.assertEqual(
            "image_layer_decomposition", capability["output"]["kind"]
        )
        self.assertEqual(
            16,
            capability["output"]["manifest"]["fields"]["layers"]["maximum"],
        )

    async def test_validate_api_reports_catalog_change(self):
        payload = main.ModelCapabilityValidationRequest(
            provider_id="codex",
            model_id="gpt-5.5",
            operation="text.generate",
            catalog_revision="stale",
            inputs={"text": 1},
        )

        result = await main.validate_model_capability(payload)

        self.assertFalse(result["valid"])
        self.assertEqual("catalog_changed", result["errors"][0]["code"])

    def test_image_request_rejects_count_instead_of_clamping(self):
        provider = {
            "id": "apimart",
            "name": "APIMART",
            "base_url": "https://api.apimart.ai",
            "protocol": "apimart",
            "image_request_mode": "openai",
            "image_models": ["gpt-image-2"],
        }
        payload = main.OnlineImageRequest(
            prompt="test",
            provider_id="apimart",
            model="gpt-image-2",
            target_aspect_ratio="1:1",
            resolution_tier="1K",
            n=5,
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )

        with (
            patch.object(main, "get_api_provider", return_value=provider),
            patch.object(main, "load_api_providers", return_value=[provider]),
            self.assertRaises(HTTPException) as raised,
        ):
            main._online_image_run(payload)

        self.assertEqual(422, raised.exception.status_code)
        self.assertEqual("parameter_maximum", raised.exception.detail["code"])
        self.assertEqual("count", raised.exception.detail["field"])

    def test_image_request_without_catalog_revision_requires_reload(self):
        provider = {
            "id": "apimart",
            "name": "APIMART",
            "base_url": "https://api.apimart.ai",
            "protocol": "apimart",
            "image_request_mode": "openai",
            "image_models": ["gpt-image-2"],
        }
        payload = main.OnlineImageRequest(
            prompt="test",
            provider_id="apimart",
            model="gpt-image-2",
            target_aspect_ratio="1:1",
            resolution_tier="1K",
        )

        with (
            patch.object(main, "get_api_provider", return_value=provider),
            patch.object(main, "load_api_providers", return_value=[provider]),
            self.assertRaises(HTTPException) as raised,
        ):
            main._online_image_run(payload)

        self.assertEqual(409, raised.exception.status_code)
        self.assertEqual("catalog_changed", raised.exception.detail["code"])

    def test_image_generation_run_preserves_the_user_intent_output_count(self):
        provider = {
            "id": "apimart",
            "name": "APIMART",
            "base_url": "https://api.apimart.ai",
            "protocol": "apimart",
            "image_request_mode": "openai",
            "image_models": ["gpt-image-2-official"],
        }
        payload = main.OnlineImageRequest(
            prompt="test",
            provider_id="apimart",
            model="gpt-image-2-official",
            target_aspect_ratio="1:1",
            resolution_tier="1K",
            n=3,
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )

        with (
            patch.object(main, "get_api_provider", return_value=provider),
            patch.object(main, "load_api_providers", return_value=[provider]),
        ):
            run = main._online_image_run(payload)

        self.assertEqual(3, run.count)
        self.assertEqual("image.generate", run.settings["operation"])
        self.assertEqual(
            main.MODEL_CAPABILITY_CATALOG.revision,
            run.settings["catalog_revision"],
        )

    def test_image_legality_errors_come_from_the_unified_catalog(self):
        provider = {
            "id": "apimart",
            "name": "APIMART",
            "base_url": "https://api.apimart.ai",
            "protocol": "apimart",
            "image_request_mode": "openai",
            "image_models": ["gpt-image-2"],
        }
        cases = (
            ({"target_aspect_ratio": "7:5"}, "aspect_ratio"),
            ({"resolution_tier": "8K"}, "resolution_tier"),
            ({"transparent_png": True}, "transparent_png"),
        )

        for changes, field in cases:
            with self.subTest(field=field):
                request = {
                    "prompt": "test",
                    "provider_id": "apimart",
                    "model": "gpt-image-2",
                    "target_aspect_ratio": "1:1",
                    "resolution_tier": "1K",
                    "catalog_revision": main.MODEL_CAPABILITY_CATALOG.revision,
                }
                request.update(changes)
                payload = main.OnlineImageRequest(**request)
                with (
                    patch.object(main, "get_api_provider", return_value=provider),
                    patch.object(main, "load_api_providers", return_value=[provider]),
                    self.assertRaises(HTTPException) as raised,
                ):
                    main._online_image_run(payload)

                self.assertEqual(422, raised.exception.status_code)
                self.assertEqual("parameter_value", raised.exception.detail["code"])
                self.assertEqual(field, raised.exception.detail["field"])

    async def test_text_request_rejects_reference_overflow_without_truncating(self):
        payload = main.CanvasLLMRequest(
            message="test",
            provider="codex",
            model="gpt-5.5",
            images=[f"data:image/png;base64,aW1hZ2U{index}=" for index in range(9)],
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )

        with self.assertRaises(HTTPException) as raised:
            await main._canvas_llm_run(payload)

        self.assertEqual(422, raised.exception.status_code)
        self.assertEqual("input_maximum", raised.exception.detail["code"])
        self.assertEqual("image", raised.exception.detail["field"])

    async def test_text_request_keeps_transport_media_out_of_durable_snapshot(self):
        workspace_url = "/assets/input/reference.png"
        transport_url = "data:image/png;base64,dHJhbnNwb3J0"
        payload = main.CanvasLLMRequest(
            message="describe",
            provider="codex",
            model="gpt-5.5",
            images=[workspace_url],
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )

        with (
            patch.object(main, "is_image_reference_value", return_value=True),
            patch.object(
                main,
                "media_reference_to_url",
                return_value=transport_url,
            ),
        ):
            request = await main._canvas_llm_run(payload)

        self.assertIn(transport_url, str(request.messages))
        self.assertNotIn(transport_url, str(request.durable_messages))
        self.assertIn(workspace_url, str(request.durable_messages))
        self.assertEqual([workspace_url], request.durable_payload["images"])

    async def test_text_request_rejects_history_overflow_without_truncating(self):
        payload = main.CanvasLLMRequest(
            message="test",
            provider="codex",
            model="gpt-5.5",
            messages=[{"role": "user", "content": str(index)} for index in range(31)],
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )

        with self.assertRaises(HTTPException) as raised:
            await main._canvas_llm_run(payload)

        self.assertEqual(422, raised.exception.status_code)
        self.assertEqual("parameter_maximum", raised.exception.detail["code"])
        self.assertEqual("history", raised.exception.detail["field"])

    def test_video_request_freezes_catalog_revision(self):
        payload = main.CanvasVideoRequest(
            prompt="test",
            provider_id="jimeng",
            model="seedance2.5",
            duration=5,
            aspect_ratio="16:9",
            resolution="720p",
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )

        capability = main.validate_canvas_video_capability(payload)

        self.assertEqual(capability["catalog_revision"], payload.catalog_revision)

    def test_video_cross_media_errors_come_from_the_unified_catalog(self):
        payload = main.CanvasVideoRequest(
            prompt="test",
            provider_id="jimeng",
            model="seedance2.0",
            duration=5,
            resolution="720p",
            audios=["audio.mp3"],
            multimodal=True,
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )

        with self.assertRaises(HTTPException) as raised:
            main.validate_canvas_video_capability(payload)

        self.assertEqual(422, raised.exception.status_code)
        self.assertEqual("input_combination", raised.exception.detail["code"])
        self.assertEqual("visual_reference", raised.exception.detail["field"])

    def test_video_frame_role_order_comes_from_the_unified_catalog(self):
        payload = main.CanvasVideoRequest(
            prompt="test",
            provider_id="jimeng",
            model="seedance2.0",
            duration=5,
            resolution="720p",
            images=[
                main.AIReference(url="first.png", role="last_frame"),
                main.AIReference(url="last.png", role="first_frame"),
            ],
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )

        with self.assertRaises(HTTPException) as raised:
            main.validate_canvas_video_capability(payload)

        self.assertEqual(422, raised.exception.status_code)
        self.assertEqual("input_role", raised.exception.detail["code"])
        self.assertEqual("image", raised.exception.detail["field"])

    async def test_text_request_without_catalog_revision_requires_reload(self):
        payload = main.CanvasLLMRequest(
            message="test",
            provider="codex",
            model="gpt-5.5",
        )

        with self.assertRaises(HTTPException) as raised:
            await main._canvas_llm_run(payload)

        self.assertEqual(409, raised.exception.status_code)
        self.assertEqual("catalog_changed", raised.exception.detail["code"])

    def test_video_request_without_catalog_revision_requires_reload(self):
        payload = main.CanvasVideoRequest(
            prompt="test",
            provider_id="jimeng",
            model="seedance2.5",
            duration=5,
            aspect_ratio="16:9",
            resolution="720p",
        )

        with self.assertRaises(HTTPException) as raised:
            main.validate_canvas_video_capability(payload)

        self.assertEqual(409, raised.exception.status_code)
        self.assertEqual("catalog_changed", raised.exception.detail["code"])

    async def test_admin_http_flow_publishes_a_new_runtime_catalog_revision(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "model-capability-workbench.json"
            workbench = main.ModelCapabilityWorkbench(path)
            catalog = self.workbench_catalog(path)
            original_revision = catalog.revision
            actor = {"id": "admin-1", "role": "admin"}
            with (
                patch.object(main, "MODEL_CAPABILITY_WORKBENCH", workbench),
                patch.object(main, "MODEL_CAPABILITY_CATALOG", catalog),
                patch.object(main, "require_current_user", return_value=actor),
            ):
                evidence = await main.create_model_capability_evidence(
                    main.ModelCapabilityEvidencePayload(
                        provider_id="codex",
                        model_id="gpt-5.5",
                        operation="text.generate",
                        source_type="official_docs",
                        source_locator="https://example.test/models/gpt-5.5",
                        fetched_at="2026-09-04T10:00:00+08:00",
                        applicable_version="2026-09-04",
                        content_location="Supported operations",
                        excerpt="The model supports text generation.",
                    )
                )
                draft = await main.save_model_capability_draft(
                    main.ModelCapabilityDraftPayload(
                        provider_id="codex",
                        model_id="gpt-5.5",
                        operation="text.generate",
                        capability={
                            "support_state": "supported",
                            "inputs": {},
                            "output": {},
                            "parameters": {},
                        },
                        field_evidence={
                            "/support_state": {
                                "evidence_ids": [evidence["id"]],
                                "confidence": "high",
                            }
                        },
                        base_catalog_revision=original_revision,
                    )
                )
                await main.submit_model_capability_draft(draft["id"])
                result = await main.publish_model_capability_draft(
                    draft["id"],
                    main.ModelCapabilityPublishPayload(
                        expected_catalog_revision=original_revision
                    ),
                )
                snapshot = await main.model_capability_workbench_snapshot()

            self.assertNotEqual(
                original_revision, result["catalog"]["catalog_revision"]
            )
            self.assertEqual("published", result["draft"]["review_state"])
            self.assertEqual(1, len(snapshot["published"]["capabilities"]))
            self.assertEqual(
                "supported",
                catalog.resolve("codex", "gpt-5.5", "text.generate")[
                    "support_state"
                ],
            )

    async def test_model_capability_workbench_requires_an_administrator(self):
        denied = HTTPException(status_code=403, detail="forbidden")
        with patch.object(main, "require_current_user", side_effect=denied):
            with self.assertRaises(HTTPException) as raised:
                await main.model_capability_workbench_snapshot()

        self.assertEqual(403, raised.exception.status_code)

    async def test_standalone_source_refresh_endpoint_is_removed(self):
        paths = {getattr(route, "path", "") for route in main.app.routes}
        self.assertNotIn("/api/admin/model-capabilities/refresh", paths)
        self.assertFalse(hasattr(main.MODEL_CAPABILITY_DISCOVERY, "start"))

    async def test_admin_matrix_lists_models_without_requiring_a_draft(self):
        actor = {"id": "admin-1", "role": "admin"}
        matrix = Mock()
        matrix.snapshot.return_value = {
            "models": [{"model_id": "shared-model", "providers": [{"name": "A"}, {"name": "B"}]}],
            "summary": {"models": 1},
            "catalog_revision": "catalog-1",
        }
        with (
            patch.object(main, "require_current_user", return_value=actor),
            patch.object(main, "MODEL_CAPABILITY_MATRIX", matrix),
        ):
            result = await main.model_capability_matrix_snapshot()

        self.assertEqual(1, result["summary"]["models"])
        self.assertEqual("shared-model", result["models"][0]["model_id"])

    async def test_admin_matrix_applies_product_choices_through_one_interface(self):
        actor = {"id": "admin-1", "role": "admin"}
        matrix = Mock()
        matrix.apply.return_value = {"published": 2}
        matrix.snapshot.return_value = {"models": [], "summary": {"models": 0}}
        payload = main.ModelCapabilityMatrixUpdatePayload(
            provider_id="first",
            model_id="shared-model",
            name="Shared Model",
            operations=[
                main.ModelCapabilityMatrixOperationPayload(
                    operation="image.generate",
                    confirmed=True,
                    inputs={"text": 1, "image": 2},
                    resolutions=["2K"],
                    aspect_ratios=["1:1"],
                    output_count_maximum=2,
                    options=["transparent_png"],
                )
            ],
        )
        with (
            patch.object(main, "require_current_user", return_value=actor),
            patch.object(main, "MODEL_CAPABILITY_MATRIX", matrix),
        ):
            result = await main.update_model_capability_matrix(payload)

        self.assertEqual(2, result["result"]["published"])
        matrix.apply.assert_called_once()
        called = matrix.apply.call_args.kwargs
        self.assertNotIn("name", called)
        self.assertNotIn("name", payload.model_dump())
        self.assertEqual("shared-model", called["model_id"])
        self.assertEqual("first", called["provider_id"])
        self.assertEqual("admin-1", called["actor_id"])
        self.assertEqual(["2K"], called["operations"][0]["resolutions"])

    def test_admin_matrix_payload_keeps_video_choices(self):
        operation = main.ModelCapabilityMatrixOperationPayload(
            operation="video.generate",
            confirmed=True,
            inputs={"text": 1, "image": 9, "video": 3, "audio": 3, "file": 0},
            resolutions=["720p"],
            aspect_ratios=["16:9"],
            video={
                "input_total_maximum": 12,
                "reference_media_duration_seconds": {
                    "each": {"minimum": 2, "maximum": 15},
                    "combined_total": {"minimum": 2, "maximum": 15},
                },
                "audio_only_supported": False,
                "modes": {
                    "first_last_frames": True,
                    "multimodal_all_around": True,
                },
                "output_duration_seconds": {"minimum": 4, "maximum": 15},
            },
        )

        self.assertEqual(12, operation.model_dump()["video"]["input_total_maximum"])
        self.assertTrue(
            operation.model_dump()["video"]["modes"]["first_last_frames"]
        )

    async def test_admin_matrix_persists_image_format_and_quality_choices(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "workbench.json"
            model_id = "gpt-image-2.6-sunburst"
            catalog = self.workbench_catalog(path)
            inventory = lambda: {
                "image": [{"model": model_id, "provider_id": "apimart"}],
                "video": [],
                "text": [],
            }
            matrix = main.ModelCapabilityMatrix(
                inventory=inventory,
                catalog=catalog,
                workbench=main.ModelCapabilityWorkbench(path),
            )
            qualities = ["auto", "low", "medium", "high", "xhigh", "max"]
            formats = ["png", "gif", "svg"]
            operations = [
                {
                    "operation": operation,
                    "confirmed": True,
                    "inputs": {"text": 1, "image": 20 if operation == "image.edit" else 0},
                    "resolutions": ["1K", "2K", "4K"],
                    "aspect_ratios": ["1:1", "16:9"],
                    "output_count_maximum": 1,
                    "options": ["transparent_png"],
                    "qualities": qualities,
                    "formats": formats,
                    "svg_model": "gpt-5.4-mini",
                }
                for operation in ("image.generate", "image.edit")
            ]
            with (
                patch.object(main, "require_current_user", return_value={"id": "admin-1"}),
                patch.object(main, "MODEL_CAPABILITY_MATRIX", matrix),
            ):
                await main.update_model_capability_matrix(
                    main.ModelCapabilityMatrixUpdatePayload(
                        provider_id="apimart", model_id=model_id, operations=operations,
                    )
                )
                reopened = self.workbench_catalog(path)
                for operation in operations:
                    capability = reopened.resolve("apimart", model_id, operation["operation"])
                    parameters = capability["parameters"]
                    expected_formats = formats if operation["operation"] == "image.generate" else ["png", "gif"]
                    self.assertEqual(expected_formats, parameters.get("output_format", {}).get("values"))
                    self.assertEqual(qualities, parameters["quality"]["values"])
                    self.assertEqual("gpt-5.4-mini", parameters["svg_model"]["default"])

                legacy_operations = [
                    {
                        key: value for key, value in operation.items()
                        if key not in {"qualities", "formats", "svg_model"}
                    }
                    for operation in operations
                ]
                await main.update_model_capability_matrix(
                    main.ModelCapabilityMatrixUpdatePayload(
                        provider_id="apimart", model_id=model_id, operations=legacy_operations,
                    )
                )
                parameters = self.workbench_catalog(path).resolve(
                    "apimart", model_id, "image.generate",
                )["parameters"]
                self.assertEqual(formats, parameters["output_format"]["values"])
                self.assertEqual(qualities, parameters["quality"]["values"])
                self.assertEqual("gpt-5.4-mini", parameters["svg_model"]["default"])

                saved_state = path.read_bytes()
                for field, invalid in (("qualities", ["invalid"]), ("formats", ["invalid"])):
                    with self.subTest(field=field), self.assertRaises(HTTPException) as raised:
                        await main.update_model_capability_matrix(
                            main.ModelCapabilityMatrixUpdatePayload(
                                provider_id="apimart",
                                model_id=model_id,
                                operations=[{**operations[0], field: invalid}],
                            )
                        )
                    self.assertEqual(400, raised.exception.status_code)
                    self.assertEqual(saved_state, path.read_bytes())

                await main.update_model_capability_matrix(
                    main.ModelCapabilityMatrixUpdatePayload(
                        provider_id="apimart",
                        model_id=model_id,
                        operations=[
                            {**operation, "formats": [], "svg_model": ""}
                            for operation in operations
                        ],
                    )
                )
                for operation in operations:
                    parameters = self.workbench_catalog(path).resolve(
                        "apimart", model_id, operation["operation"],
                    )["parameters"]
                    self.assertNotIn("output_format", parameters)
                    self.assertNotIn("svg_model", parameters)
                    self.assertEqual(qualities, parameters["quality"]["values"])

    async def test_external_capability_import_route_is_removed(self):
        self.assertNotIn("/api/admin/model-capability-matrix/import", {getattr(route, "path", "") for route in main.app.routes})
        self.assertFalse(hasattr(main, "ModelCapabilityImportRequest"))



if __name__ == "__main__":
    unittest.main()
