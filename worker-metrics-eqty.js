// worker-metrics-eqty.js
// Gate.io EQTY-USDT monitoring only.

const ALLOWED_ORIGINS = [
  "https://zolpho.github.io",
  "https://eqty-dao.github.io",
  "https://eqty.me"
];

const API_BASE = "https://hummingbot-api.eqty.pro";
const GATEIO_BOT = "da6132e324292f6f7b914b58333808506f741db0";
const PAIR = "EQTY-USDT";
const ACCOUNT_NAME = "cex_mm_gate";
const CONNECTOR = "gate_io";

// Leaves some margin under the Zabbix master's 5-second timeout.
const COLLECTION_TIMEOUT_MS = 3500;

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");

    const responseHeaders = {
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Vary": "Origin",
      "X-Content-Type-Options": "nosniff"
    };
    const timestamp = Math.floor(Date.now() / 1000);
    const reject = (status, error) => Response.json(
      { timestamp, collection_ok: 0, error }, { status, headers: responseHeaders }
    );
    // CORS is not authentication; origin-less monitoring clients remain supported.
    if (origin !== null && !ALLOWED_ORIGINS.includes(origin)) return reject(403, "Origin not allowed");
    if (origin !== null) responseHeaders["Access-Control-Allow-Origin"] = origin;
    const url = new URL(request.url);
    if (url.pathname !== "/" || url.search !== "") return reject(400, "Invalid request");

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: responseHeaders
      });
    }

    if (request.method !== "GET") {
      return Response.json(
        { error: "Method not allowed" },
        {
          status: 405,
          headers: {
            ...responseHeaders,
            Allow: "GET, OPTIONS"
          }
        }
      );
    }

    const {
      API_USERNAME: username,
      API_PASSWORD: password
    } = env;

    if (!username || !password) {
      console.error(
        "Gate.io EQTY collection failed: API credentials not configured"
      );

      return Response.json(
        {
          timestamp,
          collection_ok: 0,
          error: "API credentials not configured"
        },
        {
          status: 500,
          headers: responseHeaders
        }
      );
    }

    // Each accepted collection makes three upstream read requests.
    if (!env.CLIENT_RATE_LIMIT || !env.UPSTREAM_RATE_LIMIT) return reject(503, "Monitoring service unavailable");
    try {
      const key = request.headers.get("CF-Connecting-IP") || "unknown";
      const client = await env.CLIENT_RATE_LIMIT.limit({ key });
      const permitted = client.success === true && (await env.UPSTREAM_RATE_LIMIT.limit({ key: "upstream" })).success === true;
      if (!permitted) {
        responseHeaders["Retry-After"] = "60";
        return reject(429, "Too many requests");
      }
    } catch {
      console.warn("metrics_rate_limit_unavailable");
      return reject(503, "Monitoring service unavailable");
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      COLLECTION_TIMEOUT_MS
    );

    try {
      const auth = btoa(`${username}:${password}`);

      const gateio = await getGateioMetrics(
        auth,
        controller.signal
      );

      return Response.json(
        {
          timestamp,
          collection_ok: 1,
          gateio
        },
        {
          status: 200,
          headers: responseHeaders
        }
      );
    } catch (error) {
      const timedOut = controller.signal.aborted;
      // No raw errors, headers, request data or credentials in logs.
      console.warn("metrics_collection_failed", timedOut ? "timeout" : "upstream_or_validation");

      // Do not publish fabricated balances/prices/status on failure.
      return Response.json(
        {
          timestamp,
          collection_ok: 0,
          error: timedOut
            ? "Gate.io metrics collection timed out"
            : "Gate.io metrics collection failed"
        },
        {
          status: timedOut ? 504 : 502,
          headers: responseHeaders
        }
      );
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
};

async function fetchApiJson(path, auth, signal, body) {
  const response = await fetch(`${API_BASE}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json"
    },
    body: body === undefined
      ? undefined
      : JSON.stringify(body),
    signal,
    redirect: "manual"
  });

  if (!response.ok) {
    console.warn("metrics_upstream_http", response.status);
    throw new Error("Upstream request failed");
  }

  try {
    return await response.json();
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }

    throw new Error(`${path}: invalid JSON response`);
  }
}

async function getGateioMetrics(auth, signal) {
  const [statusData, orderBook, portfolioData] = await Promise.all([
    fetchApiJson(
      `/bot-orchestration/${GATEIO_BOT}/status`,
      auth,
      signal
    ),

    fetchApiJson(
      "/market-data/order-book",
      auth,
      signal,
      {
        connector_name: CONNECTOR,
        trading_pair: PAIR
      }
    ),

    fetchApiJson(
      "/portfolio/state",
      auth,
      signal,
      {
        account_names: [ACCOUNT_NAME],
        connector_names: [CONNECTOR],
        skip_gateway: true,
        refresh: true
      }
    )
  ]);

  if (!statusData?.data) {
    throw new Error("Bot status: missing data");
  }

  const recentlyActive = parseActivityFlag(
    statusData.data.recently_active
  );

  const bestBid = parseNonNegativeNumber(
    orderBook?.bids?.[0]?.price,
    "Order book best bid"
  );

  const bestAsk = parseNonNegativeNumber(
    orderBook?.asks?.[0]?.price,
    "Order book best ask"
  );

  if (bestBid <= 0 || bestAsk <= 0 || bestAsk < bestBid) {
    throw new Error("Order book: invalid best bid/ask");
  }

  const balances = portfolioData?.[ACCOUNT_NAME]?.[CONNECTOR];

  if (!Array.isArray(balances) || balances.length === 0) {
    throw new Error("Portfolio: missing/empty Gate.io balances");
  }

  // Validate asset values before calculating metrics.
  for (const balance of balances) {
    if (!["EQTY", "USDT"].includes(balance?.token)) {
      continue;
    }

    parseNonNegativeNumber(
      balance.units,
      `Portfolio ${balance.token} units`
    );

    parseNonNegativeNumber(
      balance.available_units,
      `Portfolio ${balance.token} available_units`
    );
  }

  const logs = statusData.data.general_logs ?? [];

  if (!Array.isArray(logs)) {
    throw new Error("Bot status: invalid general_logs");
  }

  const midPrice = (bestBid + bestAsk) / 2;
  if (!Number.isFinite(midPrice)) throw new Error("Invalid mid price");
  const orders = parseActiveOrders(logs, PAIR);
  const assets = calculateAssetMetrics(balances, midPrice);

  const buyOrders = orders.filter(
    order => order.side.toUpperCase() === "BUY"
  ).length;

  const sellOrders = orders.filter(
    order => order.side.toUpperCase() === "SELL"
  ).length;

  return {
    ...assets,
    mid_price: midPrice,
    best_bid: bestBid,
    best_ask: bestAsk,
    active_orders_count: buyOrders + sellOrders,
    buy_orders_count: buyOrders,
    sell_orders_count: sellOrders,

    // Preserves the previous meaning: recent activity, not proof of trading.
    bot_running: recentlyActive,
    recently_active: recentlyActive
  };
}

function parseActivityFlag(value) {
  if (value === true || value === 1) {
    return 1;
  }

  if (value === false || value === 0) {
    return 0;
  }

  throw new Error("Bot status: missing/invalid recently_active");
}

function parseNonNegativeNumber(value, label) {
  if (
    (typeof value !== "number" && typeof value !== "string") ||
    (typeof value === "string" && value.trim() === "")
  ) {
    throw new Error(`${label}: missing/invalid number`);
  }

  const number = Number(value);

  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${label}: invalid number`);
  }

  return number;
}

function parseActiveOrders(logs, pair) {
  const escapedPair = pair.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );

  const createPattern = new RegExp(
    `Created (LIMIT_MAKER|LIMIT) (BUY|SELL) order (\\S+) ` +
    `for ([\\d.]+) ${escapedPair} at ([\\d.]+)`
  );

  const cancelPattern = /Cancelled order (\S+)/;

  const fillPattern =
    /Filled ([\d.]+) out of ([\d.]+) of the (BUY|SELL) order (\S+)/;

  const activeOrders = new Map();
  const cancelledOrders = new Set();

  for (const log of logs) {
    const message = typeof log?.msg === "string"
      ? log.msg
      : "";

    const cancelMatch = message.match(cancelPattern);

    if (cancelMatch) {
      cancelledOrders.add(cancelMatch[1]);
    }

    const fillMatch = message.match(fillPattern);

    if (
      fillMatch &&
      parseFloat(fillMatch[1]) === parseFloat(fillMatch[2])
    ) {
      cancelledOrders.add(fillMatch[4]);
    }
  }

  const recentLogs = logs.slice(-50);

  for (let i = recentLogs.length - 1; i >= 0; i--) {
    const message = typeof recentLogs[i]?.msg === "string"
      ? recentLogs[i].msg
      : "";

    const match = message.match(createPattern);

    if (!match) {
      continue;
    }

    const [, , side, orderId, amount, price] = match;

    if (
      !cancelledOrders.has(orderId) &&
      !activeOrders.has(orderId)
    ) {
      activeOrders.set(orderId, {
        side,
        price: parseFloat(price),
        orderId,
        amount: parseFloat(amount)
      });

      if (activeOrders.size >= 15) {
        break;
      }
    }
  }

  return Array.from(activeOrders.values());
}

function calculateAssetMetrics(balances, midPrice) {
  // Preserves previous behavior: an omitted asset is treated as zero.
  // An absent/empty portfolio response is rejected before this function.
  const eqtyBalance = balances.find(
    balance => balance?.token === "EQTY"
  );

  const usdtBalance = balances.find(
    balance => balance?.token === "USDT"
  );

  const eqtyTotal = eqtyBalance
    ? parseNonNegativeNumber(eqtyBalance.units, "EQTY units")
    : 0;

  const eqtyAvailable = eqtyBalance
    ? parseNonNegativeNumber(
        eqtyBalance.available_units,
        "EQTY available_units"
      )
    : 0;

  const usdtTotal = usdtBalance
    ? parseNonNegativeNumber(usdtBalance.units, "USDT units")
    : 0;

  const usdtAvailable = usdtBalance
    ? parseNonNegativeNumber(
        usdtBalance.available_units,
        "USDT available_units"
      )
    : 0;

  const eqtyValue = eqtyTotal * midPrice;
  const totalValue = eqtyValue + usdtTotal;

  const eqtyPercentage = totalValue > 0
    ? (eqtyValue / totalValue) * 100
    : 0;

  const usdtPercentage = totalValue > 0
    ? (usdtTotal / totalValue) * 100
    : 0;

  const targetValue = totalValue / 2;

  const metrics = {
    eqty_current_pct: eqtyPercentage,
    usdt_current_pct: usdtPercentage,
    eqty_order_adjust: eqtyValue > 0
      ? (targetValue / eqtyValue) * 100
      : 100,
    usdt_order_adjust: usdtTotal > 0
      ? (targetValue / usdtTotal) * 100
      : 100,
    is_balanced: eqtyPercentage >= 31 && eqtyPercentage <= 69
      ? 1
      : 0,
    total_value_usdt: totalValue,
    eqty_total: eqtyTotal,
    eqty_available: eqtyAvailable,
    usdt_total: usdtTotal,
    usdt_available: usdtAvailable
  };

  for (const [name, value] of Object.entries(metrics)) {
    if (!Number.isFinite(value)) {
      throw new Error(`Calculated metric ${name}: invalid number`);
    }
  }

  return metrics;
}
