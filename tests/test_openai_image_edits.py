"""Inspect the multipart body emitted by the actual HTTP adapter, without network access."""
from email.parser import BytesParser
from email.policy import default
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import httpx

from tests.runtime_env import ensure_test_workspace

ensure_test_workspace()
import main
from infinite_canvas.providers import http_impl


class OpenAIImageEditTests(unittest.IsolatedAsyncioTestCase):
    async def edit(self, filenames, *, endpoint="", model="gpt-image-2.5-sunburst"):
        provider = dict(id="openai", name="OpenAI", protocol="openai", base_url="https://api.openai.com/v1",
                        image_edit_endpoint=endpoint, image_request_mode="openai")
        requests = []

        def receive(request):
            requests.append(request)
            return httpx.Response(200, json={"data": [{"url": "https://example.invalid/result.png"}]})

        with TemporaryDirectory() as folder:
            for name in filenames:
                (Path(folder) / name).write_bytes(name.encode())
            client = httpx.AsyncClient(transport=httpx.MockTransport(receive), trust_env=False)
            with (
                http_impl.bind_ports(main._PROVIDER_PORTS.http_impl),
                patch.object(main, "get_api_provider", return_value=provider),
                patch.object(main, "output_file_from_url", side_effect=lambda url: Path(folder) / Path(url).name),
                patch.object(http_impl, "api_headers", return_value={}),
                patch.object(http_impl.httpx, "AsyncClient", return_value=client),
            ):
                await http_impl.generate_http_provider_image(
                    "Match the pose", "1024x1536", "auto", model,
                    [{"url": "/assets/" + name, "name": name} for name in filenames],
                    "openai", operation="image.edit",
                )
        self.assertEqual(1, len(requests))
        request = requests[0]
        self.assertEqual(endpoint or "https://api.openai.com/v1/images/edits", str(request.url))
        body = BytesParser(policy=default).parsebytes(
            f'Content-Type: {request.headers["content-type"]}\r\n\r\n'.encode() + request.content
        )
        parts = [(p.get_param("name", header="content-disposition"), p.get_filename(), p.get_payload(decode=True))
                 for p in body.iter_parts()]
        fields = {k: data.decode() for k, filename, data in parts if not filename}
        self.assertEqual((model, "1024x1536", "1"), (fields["model"], fields["size"], fields["n"]))
        files = [(key, name, data) for key, name, data in parts if name]
        self.assertEqual([(name, name.encode()) for name in filenames], [(name, data) for _, name, data in files])
        return [key for key, _, _ in files]

    async def test_official_multiple_inputs_use_ordered_array_fields(self):
        self.assertEqual(["image[]", "image[]"], await self.edit(["character.png", "pose.png"]))
        self.assertEqual(["image[]", "image[]", "image[]", "mask"], await self.edit(
            ["first.png", "second.jpg", "third.png", "area_mask.png"], model="gpt-image-2.6-sunburst",
        ))

    async def test_single_image_and_mask_remain_scalar(self):
        self.assertEqual(["image"], await self.edit(["first.png"]))
        self.assertEqual(["image", "mask"], await self.edit(["first.png", "area_mask.png"]))

    async def test_custom_relay_keeps_its_existing_wire_format(self):
        self.assertEqual(["image", "image"], await self.edit(
            ["first.png", "second.jpg"], endpoint="https://api.openai.com.example.invalid/v1/images/edits",
        ))
