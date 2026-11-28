import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Import the Worker as an ES module without adding a package.json to the dashboard.
const source = await readFile(new URL('../worker-docker.js', import.meta.url), 'utf8');
const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const allow = { limit: async () => ({ success: true }) };
const env = { API_USERNAME: 'test', API_PASSWORD: 'mock-only', CLIENT_RATE_LIMIT: allow, UPSTREAM_RATE_LIMIT: allow };
const ids = ['ea5d7b611fd1da6ad5bffd559bac3c0ed6ed11d0', 'da6132e324292f6f7b914b58333808506f741db0', '843b015973491f3e50405a3e5993d3a2a30c207c'];
const pairs = [['kucoin', 'EQTY-USDT'], ['gate_io', 'EQTY-USDT'], ['kucoin', 'BTC-USDT']];
const accounts = [['cex_mm_kucoin', 'kucoin'], ['cex_mm_gate', 'gate_io'], ['cex_mm_binance', 'kucoin']];
const calls = [];
let result;
let upstreamStatus = 200;
globalThis.fetch = async (url, options) => {
  calls.push({ url, options });
  const path = new URL(url).pathname;
  let fixture;
  if (path === '/docker/running') fixture = true;
  else if (path === '/docker/active-containers') fixture = [];
  else if (path === '/bot-orchestration/mqtt') fixture = {data:{mqtt_connected:true, active_bots:[], discovered_bots:[]}};
  else if (path.endsWith('/status')) fixture = {data:{recently_active:true, general_logs:[]}};
  else if (path.endsWith('/history')) fixture = {trades:[]};
  else if (path === '/kucoin/fills') fixture = {code:'200000',data:{items:[]}};
  else if (path === '/market-data/order-book') fixture = {bids:[{price:1}],asks:[{price:2}]};
  else if (path === '/portfolio/state') {
    const b = JSON.parse(options.body);
    fixture = {[b.account_names[0]]:{[b.connector_names[0]]:[]}};
  }
  return Response.json(result === undefined ? fixture : result, { status: upstreamStatus });
};
function request(endpoint, method = 'GET', body, headers = {}, credentials = env) {
  const url = new URL('https://worker.invalid/');
  if (endpoint !== null) url.searchParams.set('endpoint', endpoint);
  if (body !== undefined) headers = { 'Content-Type': 'application/json', ...headers };
  return worker.fetch(new Request(url, { method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }), credentials);
}
async function accepted(endpoint, method = 'GET', body, headers) {
  const count = calls.length;
  const response = await request(endpoint, method, body, headers);
  assert.equal(response.status, 200, endpoint);
  assert.equal(calls.length, count + 1);
  const call = calls.at(-1);
  assert.equal(new URL(call.url).origin, 'https://hummingbot-api.eqty.pro');
  assert.equal(call.options.method, method);
  assert.equal(call.options.redirect, 'manual');
  assert.equal(call.options.headers.Authorization, 'Basic ' + btoa('test:mock-only'));
  return { response, call };
}
async function denied(endpoint, method = 'GET', body, headers, status = 403) {
  const count = calls.length;
  const response = await request(endpoint, method, body, headers);
  assert.equal(response.status, status, `${method} ${endpoint}`);
  assert.equal(calls.length, count, 'Rejected request must never reach upstream');
  return response;
}

test('dashboard GET requests and all three configured bot statuses', async () => {
  for (const path of ['/docker/running', 'docker/running', '/docker/active-containers', '/bot-orchestration/mqtt', ...ids.map(id => `/bot-orchestration/${id}/status`)]) await accepted(path);
});
test('all EQTY history selectors and BTC trade/activity selectors', async () => {
  for (const id of ids.slice(0, 2)) for (const days of [1, 7, 14, 30, 60, 90, 120, 180]) await accepted(`/bot-orchestration/${id}/history?days=${days}&verbose=false&timeout=30`);
  for (const days of [1, 7, 14, 30]) await accepted(`kucoin/fills?symbol=BTC-USDT&days=${days}`);
});
test('read-only POST payloads, fixed CEX scope and filtered portfolio results', async () => {
  for (const [connector_name, trading_pair] of pairs) await accepted('/market-data/order-book', 'POST', { connector_name, trading_pair });
  for (const [account, connector] of accounts) {
    result = { [account]: { [connector]: [{ token: 'USDT' }], other: ['private'] }, other: { private: [] } };
    const { response, call } = await accepted('/portfolio/state', 'POST', { account_names: [account], connector_names: [connector], skip_gateway: false, refresh: true });
    assert.deepEqual(JSON.parse(call.options.body), { account_names: [account], connector_names: [connector], skip_gateway: true, refresh: true });
    assert.deepEqual(await response.json(), { [account]: { [connector]: [{ token: 'USDT' }] } });
  }
  result = undefined;
});
test('public requests and CORS are independent of operation authorization', async () => {
  for (const origin of ['https://zolpho.github.io', 'https://eqty-dao.github.io', 'https://eqty.me']) {
    const { response } = await accepted('/docker/running', 'GET', undefined, { Origin: origin });
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
    await denied('/unknown', 'GET', undefined, { Origin: origin });
  }
  const response = await denied('/docker/running', 'GET', undefined, { Origin: 'https://other.invalid' });
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
  await denied('/docker/running', 'GET', undefined, { Origin: 'null' });
  const count = calls.length;
  assert.equal((await request(null, 'OPTIONS', undefined, { Origin: 'https://eqty.me' })).status, 204);
  assert.equal(calls.length, count);
});
test('unlisted routes and incorrect methods are denied before upstream', async () => {
  for (const path of ['/unknown', '/docs', '/openapi.json', '/trading/orders', '/bot-orchestration/stop-bot', '/scripts/test', '/docker/stop-container/test', '/accounts/add-account']) {
    await denied(path); await denied(path, 'POST', {});
  }
  for (const method of ['PUT', 'PATCH', 'DELETE', 'HEAD']) await denied('/docker/running', method, undefined, {}, 405);
  await denied('/docker/running', 'POST', {});
  await denied('/portfolio/state');
});
test('reject ambiguous paths and outer queries', async () => {
  for (const path of ['//docker/running', '/docker//running', '/docker/running/', '/docker/./running', '/docker/../docker/running', '/docker/%72unning', '/docker\\running', '/docker/running#x', 'https://other.invalid/docker/running', '/docker/running?x=1', '/docker/running?']) await denied(path);
  const count = calls.length;
  for (const url of ['https://worker.invalid/?endpoint=docker%2Frunning&endpoint=docker%2Frunning', 'https://worker.invalid/?endpoint=docker%2Frunning&extra=1', 'https://worker.invalid/else?endpoint=docker%2Frunning', 'https://worker.invalid/']) {
    assert.equal((await worker.fetch(new Request(url), env)).status, 400);
  }
  assert.equal(calls.length, count);
});
test('query constraints: bot IDs, history bounds, symbols, duplicate and unknown parameters', async () => {
  const h = `/bot-orchestration/${ids[0]}/history?`;
  for (const q of ['days=0', 'days=-1', 'days=181', 'days=1.5', 'days=01', 'days=1&days=2', 'days=1&verbose=true', 'days=1&timeout=300', 'days=1&other=x']) await denied(h + q);
  await denied('/bot-orchestration/other/status');
  await denied(`/bot-orchestration/${ids[2]}/history?days=1`);
  for (const q of ['symbol=ETH-USDT&days=1', 'symbol=BTC-USDT&days=31', 'symbol=BTC-USDT&days=1&account=hf', 'symbol=BTC-USDT&days=1&other=x']) await denied('/kucoin/fills?' + q);
});
test('reject unscoped portfolios, cross-account queries, extra keys and invalid JSON', async () => {
  for (const body of [{}, {account_names: [], connector_names: []}, {account_names: ['other'], connector_names: ['kucoin']}, {account_names: ['cex_mm_gate'], connector_names: ['kucoin']}, {account_names: ['cex_mm_gate', 'cex_mm_kucoin'], connector_names: ['gate_io']}, {account_names: ['cex_mm_gate'], connector_names: ['gate_io'], refresh: 'true'}, {account_names: ['cex_mm_gate'], connector_names: ['gate_io'], extra: true}, null, []]) await denied('/portfolio/state', 'POST', body);
  for (const body of [{connector_name: 'kucoin', trading_pair: 'OTHER'}, {connector_name: 'gate_io', trading_pair: 'BTC-USDT'}, {connector_name: 'kucoin', trading_pair: 'BTC-USDT', depth: 10000}]) await denied('/market-data/order-book', 'POST', body);
  await denied('/portfolio/state', 'POST', '{bad', {}, 400);
  await denied('/portfolio/state', 'POST', ' '.repeat(4097), {}, 400);
  await denied('/portfolio/state', 'POST', {}, {'Content-Type': 'text/plain'}, 400);
});
test('missing secrets and upstream errors fail closed without leaking details', async () => {
  const count = calls.length;
  assert.equal((await request('/docker/running', 'GET', undefined, {}, {})).status, 503);
  assert.equal(calls.length, count);
  upstreamStatus = 500; result = { error: 'internal secret detail' };
  const response = await request('/docker/running');
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'Monitoring upstream failed' });
  upstreamStatus = 200; result = undefined;
});

test('upstream diagnostics are sanitized and redirects are never followed', async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    for (const status of [302, 401, 403, 500]) {
      let attempts = 0;
      globalThis.fetch = async (_url, options) => {
        attempts++;
        assert.equal(options.redirect, 'manual');
        return new Response('private upstream detail', {
          status, headers: { Location: 'https://other.invalid/private' }
        });
      };
      const response = await request('/docker/running');
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { error: 'Monitoring upstream failed' });
      assert.equal(attempts, 1);
      assert.deepEqual(warnings.pop(), ['monitoring_upstream_http', status]);
    }
    globalThis.fetch = async () => { throw new TypeError('private upstream detail'); };
    const networkError = await request('/docker/running');
    assert.equal(networkError.status, 502);
    assert.deepEqual(warnings.pop(), ['monitoring_upstream_exception', 'fetch', 'TypeError']);
    globalThis.fetch = async () => new Response('private upstream detail');
    const parseError = await request('/docker/running');
    assert.equal(parseError.status, 502);
    assert.deepEqual(warnings.pop(), ['monitoring_upstream_exception', 'json', 'SyntaxError']);
    assert.equal(warnings.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }
});

test('rate limiting blocks excess requests and fails closed before upstream', async () => {
  const count = calls.length;
  const seen = [];
  const limiter = (success) => ({ limit: async ({key}) => { seen.push(key); return {success}; } });
  const credentials = { ...env, CLIENT_RATE_LIMIT: limiter(false), UPSTREAM_RATE_LIMIT: limiter(true) };
  let response = await request('/docker/running', 'GET', undefined, {'CF-Connecting-IP':'192.0.2.1'}, credentials);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '60');
  assert.deepEqual(seen, ['192.0.2.1']);
  seen.length = 0;
  response = await request('/docker/running', 'GET', undefined, {}, {...env, CLIENT_RATE_LIMIT: limiter(true), UPSTREAM_RATE_LIMIT: limiter(false)});
  assert.equal(response.status, 429);
  assert.deepEqual(seen, ['unknown', 'upstream']);
  for (const bindings of [{ CLIENT_RATE_LIMIT: undefined }, { UPSTREAM_RATE_LIMIT: undefined }, { CLIENT_RATE_LIMIT: {limit: async () => {throw new Error('private');}} }]) {
    response = await request('/docker/running', 'GET', undefined, {}, {...env, ...bindings});
    assert.equal(response.status, 503);
  }
  assert.equal(calls.length, count);
  seen.length = 0;
  response = await request('/unknown', 'GET', undefined, {}, credentials);
  assert.equal(response.status, 403);
  assert.deepEqual(seen, []);
});

test('public Docker and MQTT responses drop connection details and extraneous fields', async () => {
  try {
    result={running:true,secret:'private'};
    assert.deepEqual(await (await accepted('/docker/running')).response.json(),{running:true});
    result=[{id:'abcdef0123456789',name:'bot-1',image:'hummingbot/hummingbot:latest',status:'running',env:['private'],ports:'private'}];
    assert.deepEqual(await (await accepted('/docker/active-containers')).response.json(),[{id:'abcdef012345',name:'bot-1',image:'hummingbot/hummingbot:latest',status:'running'}]);
    result={status:'success',data:{mqtt_connected:true,client_state:'connected',active_bots:['bot-1'],discovered_bots:['bot-1','<script>'],broker_host:'private',broker_port:1883,broker_username:'private',credentials:'private'}};
    assert.deepEqual(await (await accepted('/bot-orchestration/mqtt')).response.json(),{status:'success',data:{mqtt_connected:true,client_state:'connected',active_bots:['bot-1'],discovered_bots:['bot-1']}});
  } finally { result=undefined; }
});
test('bot status emits reconstructed order messages instead of private log contents', async () => {
  try {
    result={status:'success',data:{recently_active:true,secret:'private',general_logs:[
      {msg:'private diagnostic',extra:'private'},
      {msg:'private prefix Created LIMIT BUY order private-id for 1.5 EQTY-USDT at 0.001 private suffix',timestamp:123,extra:'private'},
      {msg:'Created LIMIT SELL order wrong-pair for 1 BTC-USDT at 2'},
      {msg:'Created LIMIT SELL order invalid for 1..2 EQTY-USDT at 3'}
    ]}};
    const response=await (await accepted('/bot-orchestration/'+ids[1]+'/status')).response.json();
    assert.deepEqual(response,{status:'success',data:{recently_active:true,general_logs:[{msg:'Created LIMIT BUY order public-1 for 1.5 EQTY-USDT at 0.001',timestamp:123}]}});
    assert.ok(!JSON.stringify(response).includes('private'));
  } finally { result=undefined; }
});
test('history, fills, portfolio and order books expose only dashboard fields', async () => {
  try {
    const trade={trade_timestamp:123,trade_type:'BUY',quantity:'2.',price:'1.25',symbol:'EQTY-USDT',market:'gate_io',raw_json:{trade_fee:{percent:'0.003',private:'private'},private:'private'},secret:'private'};
    const expected={trade_timestamp:123,trade_type:'BUY',quantity:'2.',price:'1.25',symbol:'EQTY-USDT',market:'gate_io',raw_json:{trade_fee:{percent:'0.003'}}};
    const history='/bot-orchestration/'+ids[1]+'/history?days=1';
    for(const [input,output] of [
      [{response:{data:{data:{trades:[trade],secret:'private'}}}},{status:'success',response:{data:{data:{trades:[expected]}}}}],
      [{response:{data:{trades:[trade]}}},{status:'success',response:{data:{trades:[expected]}}}],
      [{data:{trades:[trade]}},{data:{trades:[expected]}}],
      [{trades:[trade]},{trades:[expected]}]
    ]) {
      result=input;
      assert.deepEqual(await (await accepted(history)).response.json(),output);
    }
    result={code:'200000',data:{items:[{createdAt:123,side:'buy',price:'1',size:'2',symbol:'BTC-USDT',feeRate:'0.001',orderId:'private'}],private:'private'}};
    assert.deepEqual(await (await accepted('/kucoin/fills?symbol=BTC-USDT&days=1')).response.json(),{code:'200000',data:{items:[{createdAt:123,side:'buy',price:'1',size:'2',symbol:'BTC-USDT',feeRate:'0.001'}]}});
    result={cex_mm_gate:{gate_io:[{token:'EQTY',units:'2',available_units:'1',price:'3',value:'6',private:'private'}],other:['private']},other:{secret:'private'}};
    assert.deepEqual(await (await accepted('/portfolio/state','POST',{account_names:['cex_mm_gate'],connector_names:['gate_io']})).response.json(),{cex_mm_gate:{gate_io:[{token:'EQTY',units:'2',available_units:'1',price:'3',value:6}]}});
    result={bids:[{price:'1',amount:'2',private:'private'},{price:'0.9'}],asks:[{price:'3',amount:'4',private:'private'}],private:'private'};
    assert.deepEqual(await (await accepted('/market-data/order-book','POST',{connector_name:'gate_io',trading_pair:'EQTY-USDT'})).response.json(),{bids:[{price:'1',amount:'2'}],asks:[{price:'3',amount:'4'}]});
  } finally { result=undefined; }
});
test('unrecognized upstream success payloads fail closed, not empty fabricated data', async () => {
  try {
    result={unexpected:'private'};
    for(const [path,method,body] of [
      ['/docker/running','GET'],['/docker/active-containers','GET'],['/bot-orchestration/mqtt','GET'],
      ['/bot-orchestration/'+ids[1]+'/status','GET'],
      ['/bot-orchestration/'+ids[1]+'/history?days=1','GET'],
      ['/kucoin/fills?symbol=BTC-USDT&days=1','GET'],
      ['/portfolio/state','POST',{account_names:['cex_mm_gate'],connector_names:['gate_io']}],
      ['/market-data/order-book','POST',{connector_name:'gate_io',trading_pair:'EQTY-USDT'}]
    ]) {
      const response=await request(path,method,body);
      assert.equal(response.status,502,path);
      assert.deepEqual(await response.json(),{error:'Monitoring upstream failed'});
    }
  } finally { result=undefined; }
});
