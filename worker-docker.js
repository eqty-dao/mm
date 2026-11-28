// Public monitoring proxy. Only explicitly permitted read operations may reach Hummingbot.
const ALLOWED_ORIGINS = new Set([
  'https://zolpho.github.io',
  'https://eqty-dao.github.io',
  'https://eqty.me'
]);
const API_BASE = 'https://hummingbot-api.eqty.pro';
const BOT_IDS = [
  'ea5d7b611fd1da6ad5bffd559bac3c0ed6ed11d0',
  'da6132e324292f6f7b914b58333808506f741db0',
  '843b015973491f3e50405a3e5993d3a2a30c207c'
];
const STATUS_PATHS = new Set(BOT_IDS.map(id => `/bot-orchestration/${id}/status`));
const HISTORY_PATHS = new Set(BOT_IDS.slice(0, 2).map(id => `/bot-orchestration/${id}/history`));
const GET_PATHS = new Set(['/docker/running', '/docker/active-containers', '/bot-orchestration/mqtt', ...STATUS_PATHS]);
const ORDER_BOOKS = new Set(['kucoin:EQTY-USDT', 'gate_io:EQTY-USDT', 'kucoin:BTC-USDT']);
const PORTFOLIOS = new Set(['cex_mm_kucoin:kucoin', 'cex_mm_gate:gate_io', 'cex_mm_binance:kucoin']);
const MAX_BODY_BYTES = 4096;

// Public endpoints still need abuse controls. Cloudflare supplies the visitor IP.
// Both bindings are required; never fall back to unlimited upstream traffic.
async function rateAllowed(request, env) {
  if (!env.CLIENT_RATE_LIMIT || !env.UPSTREAM_RATE_LIMIT) return null;
  try {
    const key = request.headers.get('CF-Connecting-IP') || 'unknown';
    const client = await env.CLIENT_RATE_LIMIT.limit({ key });
    if (client.success !== true) return false;
    const total = await env.UPSTREAM_RATE_LIMIT.limit({ key: 'upstream' });
    return total.success === true;
  } catch {
    console.warn('monitoring_rate_limit_unavailable');
    return null;
  }
}

function onlyKeys(params, allowed) {
  return [...params.keys()].every(key => allowed.includes(key) && params.getAll(key).length === 1);
}
function daysInRange(value, max) {
  return typeof value === 'string' && /^[1-9][0-9]{0,2}$/.test(value) && Number(value) <= max;
}
function objectKeys(value, allowed) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key));
}
function singleString(value) {
  return Array.isArray(value) && value.length === 1 && typeof value[0] === 'string';
}

// Validate raw path before URL construction; never forward caller-controlled paths or queries blindly.
function allowedTarget(endpoint, method) {
  if (!endpoint || endpoint.length > 512 || /[\x00-\x20\x7f\\#]/.test(endpoint)) return null;
  const separator = endpoint.indexOf('?');
  const rawPath = separator < 0 ? endpoint : endpoint.slice(0, separator);
  const path = rawPath.startsWith('/') ? rawPath : '/' + rawPath;
  const query = new URLSearchParams(separator < 0 ? '' : endpoint.slice(separator + 1));
  if (method === 'GET' && GET_PATHS.has(path) && separator < 0) return path;
  if (method === 'GET' && HISTORY_PATHS.has(path) && onlyKeys(query, ['days', 'verbose', 'timeout'])) {
    const days = query.get('days');
    if (!daysInRange(days, 180) || (query.has('verbose') && query.get('verbose') !== 'false') ||
        (query.has('timeout') && query.get('timeout') !== '30')) return null;
    return `${path}?${new URLSearchParams({ days, verbose: 'false', timeout: '30' })}`;
  }
  if (method === 'GET' && path === '/kucoin/fills' && onlyKeys(query, ['symbol', 'days', 'account'])) {
    const days = query.get('days');
    if (query.get('symbol') !== 'BTC-USDT' || !daysInRange(days, 30) ||
        (query.has('account') && query.get('account') !== 'spot')) return null;
    return `${path}?${new URLSearchParams({ symbol: 'BTC-USDT', days, account: 'spot' })}`;
  }
  if (method === 'POST' && separator < 0 && (path === '/market-data/order-book' || path === '/portfolio/state')) return path;
  return null;
}

async function boundedJson(request) {
  if ((request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase() !== 'application/json') throw new Error('type');
  if (!request.body) throw new Error('body');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) { await reader.cancel(); throw new Error('size'); }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

function allowedBody(path, value) {
  if (path === '/market-data/order-book') {
    if (!objectKeys(value, ['connector_name', 'trading_pair']) ||
        typeof value.connector_name !== 'string' || typeof value.trading_pair !== 'string' ||
        !ORDER_BOOKS.has(`${value.connector_name}:${value.trading_pair}`)) return null;
    return { connector_name: value.connector_name, trading_pair: value.trading_pair };
  }
  if (!objectKeys(value, ['account_names', 'connector_names', 'skip_gateway', 'refresh']) ||
      !singleString(value.account_names) || !singleString(value.connector_names) ||
      !PORTFOLIOS.has(`${value.account_names[0]}:${value.connector_names[0]}`) ||
      ('skip_gateway' in value && typeof value.skip_gateway !== 'boolean') ||
      ('refresh' in value && typeof value.refresh !== 'boolean')) return null;
  // These are CEX-only queries. Never refresh unrelated Gateway wallets.
  return { account_names: value.account_names, connector_names: value.connector_names,
    skip_gateway: true, refresh: value.refresh === true };
}

// Public response schemas: never return arbitrary upstream objects, error details,
// raw logs, connection information, credentials or complete container identifiers.
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function requireRecord(value) {
  if (!record(value)) throw new Error('Unexpected monitoring schema');
  return value;
}
function requireArray(value) {
  if (!Array.isArray(value)) throw new Error('Unexpected monitoring schema');
  return value;
}
function safeLabel(value, max = 128) {
  return typeof value === 'string' && value.length <= max &&
    /^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/.test(value) ? value : undefined;
}
function numeric(value, signed = false) {
  if (typeof value !== 'number' && (typeof value !== 'string' ||
      value.length > 64 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value))) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && (signed || number >= 0) ? value : undefined;
}
function flag(value) {
  if (value === true || value === 1 || value === 'true') return true;
  if (value === false || value === 0 || value === 'false') return false;
  return undefined;
}
function compact(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}
function requireNumber(value, signed = false) {
  const result = numeric(value, signed);
  if (result === undefined) throw new Error('Unexpected numeric field');
  return result;
}
function publicBalance(value) {
  const b = requireRecord(value);
  const token = safeLabel(b.token, 64);
  if (token === undefined) throw new Error('Unexpected token');
  return compact({ token, units: numeric(b.units), available_units: numeric(b.available_units),
    price: numeric(b.price), value: numeric(b.value) === undefined ? undefined : Number(b.value) });
}
function publicTrade(value) {
  const t = requireRecord(value);
  const side = typeof (t.trade_type ?? t.side) === 'string' ? (t.trade_type ?? t.side).toUpperCase() : '';
  if (!['BUY', 'SELL'].includes(side)) throw new Error('Unexpected trade side');
  const fee = numeric(t.raw_json?.trade_fee?.percent, true);
  return compact({
    trade_timestamp: numeric(t.trade_timestamp),
    timestamp: numeric(t.timestamp),
    trade_type: side,
    quantity: requireNumber(t.quantity ?? t.amount),
    price: requireNumber(t.price),
    symbol: safeLabel(t.symbol, 64),
    market: safeLabel(t.market ?? t.exchange, 64),
    raw_json: fee === undefined ? undefined : { trade_fee: { percent: fee } }
  });
}
function publicFill(value) {
  const f = requireRecord(value);
  if (f.symbol !== 'BTC-USDT' || typeof f.side !== 'string' ||
      !['buy','sell'].includes(f.side.toLowerCase())) throw new Error('Unexpected fill');
  return compact({ createdAt: requireNumber(f.createdAt), side: f.side.toLowerCase(),
    price: requireNumber(f.price), size: requireNumber(f.size), symbol: 'BTC-USDT',
    feeRate: numeric(f.feeRate, true) });
}
function publicOrderLogs(logs, pair) {
  // Preserve the order-level parser contract, not the original log text or IDs.
  const pattern = /Created (LIMIT_MAKER|LIMIT) (BUY|SELL) order (\S+) for ([\d.]+) (EQTY-USDT|BTC-USDT) at ([\d.]+)/;
  const ids = new Map();
  const result = [];
  for (const log of requireArray(logs)) {
    if (typeof log?.msg !== 'string') continue;
    const match = log.msg.match(pattern);
    if (!match || match[5] !== pair || numeric(match[4]) === undefined || numeric(match[6]) === undefined) continue;
    if (!ids.has(match[3])) ids.set(match[3], 'public-' + (ids.size + 1));
    result.push(compact({
      msg: 'Created ' + match[1] + ' ' + match[2] + ' order ' + ids.get(match[3]) +
        ' for ' + match[4] + ' ' + pair + ' at ' + match[6],
      timestamp: numeric(log.timestamp)
    }));
  }
  return result;
}
function publicResponse(target, data, body) {
  const path = target.split('?')[0];
  if (path === '/docker/running') {
    const running = flag(data);
    if (running !== undefined) return running;
    const state = requireRecord(data);
    const status = ['running', 'stopped', 'exited', 'down'].includes(state.status) ? state.status : undefined;
    const value = flag(state.running);
    if (value === undefined && status === undefined) throw new Error('Unexpected Docker state');
    return compact({ running: value, status });
  }
  if (path === '/docker/active-containers') {
    return requireArray(data).map(value => {
      const c = requireRecord(value);
      const status = typeof (c.status ?? c.Status) === 'string' ? (c.status ?? c.Status).toLowerCase() : '';
      const state = /^(running|up)(?:\s|$)/.test(status) ? 'running' :
        /^(exited|stopped|created|paused|restarting|dead)(?:\s|$)/.exec(status)?.[1];
      const id = c.id ?? c.Id;
      return compact({ name: safeLabel(c.name ?? c.Names),
        status: state, image: safeLabel(c.image ?? c.Image, 256),
        id: typeof id === 'string' && /^[0-9a-f]{12,64}$/i.test(id) ? id.slice(0, 12) : undefined });
    });
  }
  if (path === '/bot-orchestration/mqtt') {
    const d = requireRecord(data?.data ?? data);
    const connected = flag(d.mqtt_connected);
    const state = ['connected','disconnected'].includes(d.client_state) ? d.client_state : undefined;
    if (connected === undefined && state === undefined) throw new Error('Unexpected MQTT state');
    const names = value => requireArray(value ?? []).map(v => safeLabel(v)).filter(v => v !== undefined);
    const projected = compact({ mqtt_connected: connected, client_state: state,
      active_bots: names(d.active_bots), discovered_bots: names(d.discovered_bots) });
    return data?.data === d ? { status: 'success', data: projected } : projected;
  }
  if (STATUS_PATHS.has(path)) {
    const d = requireRecord(data?.data);
    if (!Array.isArray(d.general_logs) && flag(d.recently_active) === undefined)
      throw new Error('Unexpected bot status');
    const pair = path.includes(BOT_IDS[2]) ? 'BTC-USDT' : 'EQTY-USDT';
    return { status: 'success', data: compact({
      recently_active: flag(d.recently_active),
      general_logs: publicOrderLogs(d.general_logs ?? [], pair)
    }) };
  }
  if (HISTORY_PATHS.has(path)) {
    // Retain the known history envelopes used by existing clients.
    if (Array.isArray(data?.response?.data?.data?.trades))
      return { status: 'success', response: { data: { data: { trades: data.response.data.data.trades.map(publicTrade) } } } };
    if (Array.isArray(data?.response?.data?.trades))
      return { status: 'success', response: { data: { trades: data.response.data.trades.map(publicTrade) } } };
    if (Array.isArray(data?.data?.trades))
      return { data: { trades: data.data.trades.map(publicTrade) } };
    if (Array.isArray(data?.trades)) return { trades: data.trades.map(publicTrade) };
    throw new Error('Unexpected history schema');
  }
  if (path === '/market-data/order-book') {
    const d = requireRecord(data);
    const levels = values => requireArray(values).slice(0, 1).map(value => {
      const level = requireRecord(value);
      return compact({ price: requireNumber(level.price), amount: numeric(level.amount) });
    });
    return { bids: levels(d.bids), asks: levels(d.asks) };
  }
  if (path === '/portfolio/state') {
    const account = body.account_names[0], connector = body.connector_names[0];
    const balances = requireArray(data?.[account]?.[connector]);
    return { [account]: { [connector]: balances.map(publicBalance) } };
  }
  if (path === '/kucoin/fills') {
    if (data?.code !== '200000') throw new Error('Unexpected fills response');
    return { code: '200000', data: { items: requireArray(data?.data?.items).map(publicFill) } };
  }
  throw new Error('No public response schema');
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const headers = { 'Vary': 'Origin', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    const reply = (status, error) => Response.json({ error }, { status, headers });
    // Origin checks supplement the allowlist, not authentication. Zabbix has no Origin header.
    if (origin !== null && !ALLOWED_ORIGINS.has(origin)) return reply(403, 'Origin not allowed');
    if (origin !== null) headers['Access-Control-Allow-Origin'] = origin;
    if (request.method === 'OPTIONS') {
      headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
      headers['Access-Control-Allow-Headers'] = 'Content-Type';
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== 'GET' && request.method !== 'POST') return reply(405, 'Method not allowed');
    const url = new URL(request.url);
    if (url.pathname !== '/' || !onlyKeys(url.searchParams, ['endpoint']) || !url.searchParams.has('endpoint'))
      return reply(400, 'Invalid request');
    const target = allowedTarget(url.searchParams.get('endpoint'), request.method);
    if (!target) return reply(403, 'Operation not allowed');
    let body;
    if (request.method === 'POST') {
      try { body = allowedBody(target, await boundedJson(request)); }
      catch { return reply(400, 'Invalid JSON body'); }
      if (!body) return reply(403, 'Query not allowed');
    }
    const { API_USERNAME: user, API_PASSWORD: pass } = env;
    if (!user || !pass) return reply(503, 'Monitoring service unavailable');
    const permitted = await rateAllowed(request, env);
    if (permitted === null) return reply(503, 'Monitoring service unavailable');
    if (!permitted) {
      headers['Retry-After'] = '60';
      return reply(429, 'Too many requests');
    }
    let stage = 'auth';
    try {
      // Never follow upstream redirects; manual mode exposes their status for diagnosis.
      const options = { method: request.method, redirect: 'manual', headers: {
        Authorization: `Basic ${btoa(`${user}:${pass}`)}`, Accept: 'application/json'
      } };
      if (body) {
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
      }
      stage = 'fetch';
      const response = await fetch(API_BASE + target, options);
      if (!response.ok) {
        console.warn('monitoring_upstream_http', response.status);
        return reply(502, 'Monitoring upstream failed');
      }
      stage = 'json';
      const data = await response.json();
      stage = 'response';
      return Response.json(publicResponse(target, data, body), { status: 200, headers });
    } catch (error) {
      // Do not log raw errors, URLs, headers, request bodies or credentials.
      const kind = error instanceof TypeError ? 'TypeError' :
        error instanceof SyntaxError ? 'SyntaxError' : 'OtherError';
      console.warn('monitoring_upstream_exception', stage, kind);
      return reply(502, 'Monitoring upstream failed');
    }
  }
};
