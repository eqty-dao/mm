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
      let data = await response.json();
      stage = 'response';
      if (target === '/portfolio/state') {
        const account = body.account_names[0];
        const connector = body.connector_names[0];
        const balances = data?.[account]?.[connector];
        data = { [account]: { [connector]: Array.isArray(balances) ? balances : [] } };
      }
      return Response.json(data, { status: 200, headers });
    } catch (error) {
      // Do not log raw errors, URLs, headers, request bodies or credentials.
      const kind = error instanceof TypeError ? 'TypeError' :
        error instanceof SyntaxError ? 'SyntaxError' : 'OtherError';
      console.warn('monitoring_upstream_exception', stage, kind);
      return reply(502, 'Monitoring upstream failed');
    }
  }
};
