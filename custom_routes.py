"""Bounded BTC fills reader. Mount under the authenticated Hummingbot router."""
import asyncio
import base64
import hashlib
import hmac
import math
import os
import re
import time
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, HTTPException, Request

router = APIRouter()
KUCOIN_KEY = os.environ.get("KUCOIN_API_KEY", "")
KUCOIN_SECRET = os.environ.get("KUCOIN_API_SECRET", "")
KUCOIN_PASSPHRASE = os.environ.get("KUCOIN_API_PASSPHRASE", "")

MAX_DAYS = 30
WINDOW_MS = 7 * 86400 * 1000
PAGE_LIMIT = 100
COLLECTION_TIMEOUT = 25
ACCOUNT_PATHS = {"spot": "/api/v1/fills", "hf": "/api/v1/hf/fills"}


def _sign(secret, passphrase, ts, endpoint):
    sign = base64.b64encode(
        hmac.new(secret.encode(), (ts + "GET" + endpoint).encode(), hashlib.sha256).digest()
    ).decode()
    pphrase = base64.b64encode(
        hmac.new(secret.encode(), passphrase.encode(), hashlib.sha256).digest()
    ).decode()
    return {
        "KC-API-KEY": KUCOIN_KEY, "KC-API-SIGN": sign,
        "KC-API-PASSPHRASE": pphrase, "KC-API-TIMESTAMP": ts,
        "KC-API-KEY-VERSION": "2",
    }


def _query(request):
    params = {}
    for key, value in request.query_params.multi_items():
        if key not in {"symbol", "days", "account"} or key in params:
            raise HTTPException(400, "Invalid fills query")
        params[key] = value
    symbol = params.get("symbol", "BTC-USDT")
    days = params.get("days", "1")
    account = params.get("account", "spot")
    if (
        symbol != "BTC-USDT" or account not in ACCOUNT_PATHS
        or not re.fullmatch(r"[1-9][0-9]?", days)
        or int(days) > MAX_DAYS
    ):
        raise HTTPException(400, "Invalid fills query")
    return symbol, int(days), account


def _number(value, *, signed=False):
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise ValueError("Invalid fill number")
    if isinstance(value, str) and (
        len(value) > 64
        or not re.fullmatch(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?", value)
    ):
        raise ValueError("Invalid fill number")
    number = float(value)
    if not math.isfinite(number) or (not signed and number < 0):
        raise ValueError("Invalid fill number")
    return value


def _public_fill(item):
    if not isinstance(item, dict) or item.get("symbol") != "BTC-USDT":
        raise ValueError("Invalid fill")
    side = item.get("side")
    if not isinstance(side, str) or side.lower() not in {"buy", "sell"}:
        raise ValueError("Invalid fill")
    result = {
        "symbol": "BTC-USDT",
        "side": side.lower(),
        "createdAt": _number(item.get("createdAt")),
        "price": _number(item.get("price")),
        "size": _number(item.get("size")),
    }
    if item.get("feeRate") is not None:
        result["feeRate"] = _number(item["feeRate"], signed=True)
    return result


async def _collect(symbol, days, account):
    now_ms = int(time.time() * 1000)
    chunk_start = now_ms - days * 86400 * 1000
    all_items = []
    # Preserve the existing one-page-per-window contract (not complete pagination).
    async with httpx.AsyncClient(
        timeout=httpx.Timeout(8.0), follow_redirects=False
    ) as client:
        while chunk_start < now_ms:
            chunk_end = min(chunk_start + WINDOW_MS, now_ms)
            ts = str(int(time.time() * 1000))
            endpoint = ACCOUNT_PATHS[account] + "?" + urlencode({
                "symbol": symbol, "startAt": chunk_start,
                "endAt": chunk_end, "limit": PAGE_LIMIT,
            })
            response = await client.get(
                "https://api.kucoin.com" + endpoint,
                headers=_sign(KUCOIN_SECRET, KUCOIN_PASSPHRASE, ts, endpoint),
            )
            if response.status_code != 200:
                raise ValueError("Upstream HTTP failure")
            data = response.json()
            if not isinstance(data, dict) or data.get("code") != "200000":
                raise ValueError("Upstream application failure")
            payload = data.get("data")
            if not isinstance(payload, dict):
                raise ValueError("Invalid fills payload")
            items = payload.get("items")
            if not isinstance(items, list) or len(items) > PAGE_LIMIT:
                raise ValueError("Invalid fills page")
            all_items.extend(_public_fill(item) for item in items)
            chunk_start = chunk_end
    return {"code": "200000", "data": {"items": all_items}}


@router.get("/kucoin/fills")
async def get_fills(request: Request):
    symbol, days, account = _query(request)
    if not all((KUCOIN_KEY, KUCOIN_SECRET, KUCOIN_PASSPHRASE)):
        raise HTTPException(503, "Fills service unavailable")
    try:
        return await asyncio.wait_for(
            _collect(symbol, days, account), timeout=COLLECTION_TIMEOUT
        )
    except (TimeoutError, httpx.TimeoutException):
        raise HTTPException(504, "Fills collection timed out") from None
    except (httpx.HTTPError, ValueError, TypeError, OverflowError):
        raise HTTPException(502, "Fills collection failed") from None
