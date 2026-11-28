import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const allow = { limit: async () => ({ success: true }) };
const env = { API_USERNAME: 'mock-user', API_PASSWORD: 'mock-pass', CLIENT_RATE_LIMIT: allow, UPSTREAM_RATE_LIMIT: allow };
const configs = [
  { file: 'worker-metrics-eqty.js', key: 'gateio', id: 'da6132e324292f6f7b914b58333808506f741db0', account: 'cex_mm_gate', connector: 'gate_io', asset: 'EQTY' },
  { file: 'worker-metrics-btc.js', key: 'binance', id: '843b015973491f3e50405a3e5993d3a2a30c207c', account: 'cex_mm_binance', connector: 'kucoin', asset: 'BTC' }
];
for (const c of configs) {
  const source = await readFile(new URL('../' + c.file, import.meta.url), 'utf8');
  c.worker = (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).default;
  const request = (path = '/', method = 'GET', headers = {}, bindings = env) => c.worker.fetch(new Request('https://worker.invalid' + path, {method, headers}), bindings);
  function mock(mode = 'ok') {
    const calls = [];
    globalThis.fetch = async (url, options) => {
      calls.push({url, options});
      if (mode === 'redirect') return new Response('private details', {status:302, headers:{Location:'https://other.invalid'}});
      if (mode === 'http') return new Response('private details', {status:401});
      if (mode === 'json') return new Response('private details');
      if (url.endsWith('/status')) return Response.json({data:{recently_active: mode === 'invalid-status' ? 'bad' : mode !== 'stopped', general_logs: [
        {msg:'Created LIMIT BUY order mock-buy for 1 ' + c.asset + '-USDT at 99'},
        {msg:'Created LIMIT SELL order mock-sell for 1 ' + c.asset + '-USDT at 101'}
      ]}});
      if (url.endsWith('/order-book')) return Response.json({bids:[{price:99}], asks:[{price:mode === 'invalid-book' ? 98 : 101}]});
      return Response.json({[c.account]:{[c.connector]:mode === 'empty' ? [] : [
        {token:c.asset,units:'1',available_units:'0.5'},
        {token:'USDT',units:'100',available_units:'50'}
      ]}});
    };
    return calls;
  }
  test(c.key + ': fixed read-only collection and public contract', async () => {
    const calls = mock();
    const response = await request();
    assert.equal(response.status,200);
    assert.equal(response.headers.get('Cache-Control'),'no-store');
    const data = await response.json();
    assert.deepEqual(Object.keys(data).sort(),['collection_ok',c.key,'timestamp'].sort());
    assert.equal(data.collection_ok,1);
    assert.equal(data[c.key].bot_running,1);
    assert.equal(data[c.key].buy_orders_count,1);
    assert.equal(data[c.key].sell_orders_count,1);
    assert.equal(data[c.key].total_value_usdt,200);
    assert.equal(data[c.key][c.asset.toLowerCase()+'_current_pct'],50);
    assert.equal(calls.length,3);
    assert.deepEqual(calls.map(x=>new URL(x.url).pathname),['/bot-orchestration/'+c.id+'/status','/market-data/order-book','/portfolio/state']);
    for(const call of calls) {
      assert.equal(new URL(call.url).origin,'https://hummingbot-api.eqty.pro');
      assert.equal(call.options.redirect,'manual');
      assert.equal(call.options.headers.Authorization,'Basic '+btoa('mock-user:mock-pass'));
      assert.ok(call.options.signal);
    }
    assert.equal(calls[0].options.method,'GET');
    assert.deepEqual(JSON.parse(calls[1].options.body),{connector_name:c.connector,trading_pair:c.asset+'-USDT'});
    assert.deepEqual(JSON.parse(calls[2].options.body),{account_names:[c.account],connector_names:[c.connector],skip_gateway:true,refresh:true});
    mock('stopped');
    const stopped=await (await request()).json();
    assert.equal(stopped.collection_ok,1);
    assert.equal(stopped[c.key].bot_running,0);
  });
  test(c.key + ': rejects unexpected paths, query, method and origin without upstream calls', async () => {
    const calls = mock();
    for (const [path,method,headers,status] of [
      ['/other','GET',{},400],['/?extra=1','GET',{},400],['/','POST',{},405],['/','DELETE',{},405],
      ['/','GET',{Origin:'https://other.invalid'},403],['/','GET',{Origin:'null'},403],
      ['/','OPTIONS',{Origin:'https://eqty.me'},204]
    ]) {
      const response=await request(path,method,headers);
      assert.equal(response.status,status);
      if(status===403)assert.equal(response.headers.get('Access-Control-Allow-Origin'),null);
    }
    assert.equal(calls.length,0);
    const response=await request('/','GET',{Origin:'https://eqty.me'});
    assert.equal(response.headers.get('Access-Control-Allow-Origin'),'https://eqty.me');
    assert.equal(response.status,200);
  });
  test(c.key + ': rate limits fail closed', async () => {
    const calls=mock();
    const deny={limit:async()=>({success:false})};
    for (const bindings of [{CLIENT_RATE_LIMIT:deny},{UPSTREAM_RATE_LIMIT:deny}]) {
      const response=await request('/','GET',{}, {...env,...bindings});
      assert.equal(response.status,429);
      assert.equal(response.headers.get('Retry-After'),'60');
    }
    for (const bindings of [{CLIENT_RATE_LIMIT:undefined},{UPSTREAM_RATE_LIMIT:undefined},{CLIENT_RATE_LIMIT:{limit:async()=>{throw Error('private');}}}]) {
      const response=await request('/','GET',{}, {...env,...bindings});
      assert.equal(response.status,503);
    }
    assert.equal(calls.length,0);
  });
  test(c.key + ': failed collection never publishes fabricated balances or raw errors', async () => {
    for(const mode of ['redirect','http','json','invalid-status','invalid-book','empty']) {
      const calls=mock(mode);
      const response=await request();
      assert.equal(response.status,502,mode);
      const data=await response.json();
      assert.equal(data.collection_ok,0);
      assert.equal(data[c.key],undefined);
      assert.ok(!JSON.stringify(data).includes('private details'));
      assert.equal(calls.length,3);
    }
    const calls=mock();
    const response=await request('/','GET',{}, {...env, API_PASSWORD:undefined});
    assert.equal(response.status,500);
    assert.equal((await response.json()).collection_ok,0);
    assert.equal(calls.length,0);
  });
}
