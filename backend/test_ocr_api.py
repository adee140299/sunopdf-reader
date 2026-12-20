import base64
import json
import os
import unittest
from unittest.mock import patch

from fastapi import HTTPException

import main


def jpeg_data_url(data: bytes = b"\xff\xd8\xff small test image") -> str:
    encoded = base64.b64encode(data).decode("ascii")
    return f"data:image/jpeg;base64,{encoded}"


class FakeResponse:
    status = 200

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return None

    async def json(self, content_type=None):
        return {"text": "Charge equals q times E.", "confidence": 0.94, "is_handwritten": True}


class FakeClientSession:
    def __init__(self):
        self.request = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return None

    def post(self, url, *, headers, json):
        self.request = {"url": url, "headers": headers, "json": json}
        return FakeResponse()


class OCRApiTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        main._ocr_usage_day = ""
        main._ocr_requests_today = 0

    def test_rejects_non_image_data_urls(self):
        with self.assertRaises(HTTPException) as error:
            main._decode_ocr_image("data:application/pdf;base64,JVBERi0x")
        self.assertEqual(error.exception.status_code, 400)

    def test_cloud_ocr_status_does_not_expose_provider_credentials(self):
        with patch.dict(os.environ, {}, clear=True):
            disabled = main.mathpix_ocr_status()
            os.environ.update({
                "MATHPIX_APP_ID": "test-id",
                "MATHPIX_APP_KEY": "test-key",
                "OCR_ACCESS_TOKEN": "private-token",
            })
            enabled = main.mathpix_ocr_status()

        self.assertEqual(json.loads(disabled.body), {"enabled": False, "provider": None})
        self.assertEqual(json.loads(enabled.body), {"enabled": True, "provider": "Mathpix"})

    async def test_requires_private_access_token(self):
        req = main.MathpixOCRRequest(image_data=jpeg_data_url())
        with patch.dict(
            os.environ,
            {
                "MATHPIX_APP_ID": "test-id",
                "MATHPIX_APP_KEY": "test-key",
                "OCR_ACCESS_TOKEN": "private-token",
            },
            clear=False,
        ):
            with self.assertRaises(HTTPException) as error:
                await main.mathpix_ocr(req, authorization=None)
        self.assertEqual(error.exception.status_code, 401)

    async def test_sends_only_page_image_and_disables_provider_retention(self):
        req = main.MathpixOCRRequest(image_data=jpeg_data_url())
        fake_session = FakeClientSession()
        with patch.dict(
            os.environ,
            {
                "MATHPIX_APP_ID": "test-id",
                "MATHPIX_APP_KEY": "test-key",
                "OCR_ACCESS_TOKEN": "private-token",
                "OCR_DAILY_LIMIT": "5",
            },
            clear=False,
        ), patch.object(main.aiohttp, "ClientSession", return_value=fake_session):
            response = await main.mathpix_ocr(req, authorization="Bearer private-token")

        self.assertEqual(fake_session.request["url"], "https://api.mathpix.com/v3/text")
        self.assertEqual(fake_session.request["headers"]["app_id"], "test-id")
        self.assertEqual(fake_session.request["json"]["src"], req.image_data)
        self.assertEqual(
            fake_session.request["json"]["metadata"],
            {"improve_mathpix": False},
        )
        self.assertEqual(
            json.loads(response.body),
            {"text": "Charge equals q times E.", "confidence": 0.94, "is_handwritten": True},
        )

    async def test_enforces_global_daily_limit(self):
        req = main.MathpixOCRRequest(image_data=jpeg_data_url())
        fake_session = FakeClientSession()
        env = {
            "MATHPIX_APP_ID": "test-id",
            "MATHPIX_APP_KEY": "test-key",
            "OCR_ACCESS_TOKEN": "private-token",
            "OCR_DAILY_LIMIT": "1",
        }
        with patch.dict(os.environ, env, clear=False), patch.object(
            main.aiohttp, "ClientSession", return_value=fake_session
        ):
            await main.mathpix_ocr(req, authorization="Bearer private-token")
            with self.assertRaises(HTTPException) as error:
                await main.mathpix_ocr(req, authorization="Bearer private-token")
        self.assertEqual(error.exception.status_code, 429)


if __name__ == "__main__":
    unittest.main()
