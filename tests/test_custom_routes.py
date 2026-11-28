"""Offline ASGI and exchange mock regression tests; no credentials or network."""
import hashlib
import hmac
import base64
import unittest
from unittest.mock import patch

import httpx
from fastapi import FastAPI, Depends, HTTPException, Request
import custom_routes as route

AsyncClient = httpx.AsyncClient

def auth(request: Request):
    if request.headers.get("Authorization") != "Basic mock":
        raise HTTPException(401, "Unauthorized")

class FillsTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.calls = []
        self.mode = "ok"
        self.app = FastAPI()
        self.app.include_router(route.router, dependencies=[Depends(auth)])
        self.client = AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        for name in ("KUCOIN_KEY", "KUCOIN_SECRET", "KUCOIN_PASSPHRASE"):
            p = patch.object(route, name, "mock")
            p.start()
            self.addCleanup(p.stop)
        p = patch.object(route.httpx, "AsyncClient", self.exchange_client)
        p.start()
        self.addCleanup(p.stop)

    def exchange_client(self, **kwargs):
        self.assertFalse(kwargs["follow_redirects"])
        return AsyncClient(transport=httpx.MockTransport(self.exchange), **kwargs)

    def exchange(self, request):
        self.calls.append(request)
        if self.mode == "timeout":
            raise httpx.ReadTimeout("private detail")
        if self.mode == "redirect":
            return httpx.Response(302, headers={"Location": "https://other.invalid"})
        if self.mode == "http":
            return httpx.Response(401, json={"secret": "private detail"})
        if self.mode == "json":
            return httpx.Response(200, text="private detail")
        if self.mode == "application":
            return httpx.Response(200, json={"code": "400100", "msg": "private detail"})
        if self.mode == "malformed":
            return httpx.Response(200, json={"code": "200000", "data": {}})
        item = {"symbol": "BTC-USDT", "side": "buy", "createdAt": 123,
                "price": "1.2", "size": "2", "feeRate": "0.001", "orderId": "private"}
        if self.mode == "invalid":
            item["price"] = "private detail"
        items = [] if self.mode == "empty" else [item]
        return httpx.Response(200, json={"code": "200000", "data": {"items": items}})

    async def get(self, query="", authenticated=True):
        return await self.client.get("/kucoin/fills" + query,
            headers={"Authorization": "Basic mock"} if authenticated else {})

    async def test_authentication_and_invalid_queries_do_not_call_exchange(self):
        self.assertEqual((await self.get(authenticated=False)).status_code, 401)
        for query in ("?symbol=ETH-USDT", "?days=0", "?days=31", "?days=-1",
                      "?days=1.5", "?days=01", "?days=1&days=2", "?account=other",
                      "?extra=1", "?symbol=BTC-USDT%26limit%3D999"):
            self.assertEqual((await self.get(query)).status_code, 400, query)
        self.assertEqual(self.calls, [])

    async def test_maximum_window_and_signed_fixed_requests(self):
        response = await self.get("?symbol=BTC-USDT&days=30&account=spot")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(self.calls), 5)
        for request in self.calls:
            self.assertEqual(request.method, "GET")
            self.assertEqual(request.url.host, "api.kucoin.com")
            self.assertEqual(request.url.path, "/api/v1/fills")
            self.assertEqual(request.url.params["symbol"], "BTC-USDT")
            self.assertEqual(request.url.params["limit"], "100")
            self.assertLessEqual(int(request.url.params["endAt"]) -
                                 int(request.url.params["startAt"]), route.WINDOW_MS)
            signed = request.headers["KC-API-TIMESTAMP"] + "GET" + request.url.raw_path.decode()
            expected = base64.b64encode(hmac.new(b"mock", signed.encode(), hashlib.sha256).digest()).decode()
            self.assertEqual(request.headers["KC-API-SIGN"], expected)
        items = response.json()["data"]["items"]
        self.assertEqual(len(items), 5)
        self.assertEqual(items[0], {"symbol": "BTC-USDT", "side": "buy",
            "createdAt": 123, "price": "1.2", "size": "2", "feeRate": "0.001"})

    async def test_hf_compatibility_and_valid_empty_history(self):
        self.mode = "empty"
        response = await self.get("?account=hf")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"code": "200000", "data": {"items": []}})
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0].url.path, "/api/v1/hf/fills")

    async def test_missing_credentials_fail_closed(self):
        with patch.object(route, "KUCOIN_SECRET", ""):
            self.assertEqual((await self.get()).status_code, 503)
        self.assertEqual(self.calls, [])

    async def test_exchange_errors_are_generic_and_never_return_partial_success(self):
        for mode in ("redirect", "http", "json", "application", "malformed", "invalid", "timeout"):
            self.calls.clear()
            self.mode = mode
            response = await self.get("?days=30")
            self.assertEqual(response.status_code, 504 if mode == "timeout" else 502, mode)
            self.assertNotIn("private", response.text)
            self.assertEqual(len(self.calls), 1)

if __name__ == "__main__":
    unittest.main()
