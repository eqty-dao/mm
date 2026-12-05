# Security and deployment

The dashboard is public. Cloudflare Workers must never offer a generic authenticated
proxy to the Hummingbot administrative API. Only explicitly approved read operations,
including the two read-only POST operations, are permitted. Browser CORS is not
authentication. Public requests without an Origin header are supported for monitoring.

## Public/private boundary (December 2026)

This repository is the public dashboard and monitoring Worker source, not the
private MMCC control, accounting, protection or recovery system. Do not publish
private topology, control endpoints, host identifiers, notification destinations,
raw trades, private recovery material or operational credentials here. Historical
code and allowlisted reads do not establish current production use. Public
metrics and reconstructed order counts are approximate, not native strategy
readiness or verified exchange open orders. Gate-only EQTY collection is the
current source contract; the historical EQTY KuCoin presentation is hidden.

## Deployment checklist

- Run `node --test tests/*.test.mjs` with Node.js 22 or newer.
- Review the Worker diff and Wrangler configuration. Deploy one proxy first and
  verify the dashboard and monitoring before deploying the second.
- Preserve existing secrets; never paste credentials into GitHub, logs, or shell history.
- Check that both rate-limit bindings appear in Wrangler deployment output.
- Verify an approved read succeeds and an unlisted, harmless route is rejected.
- Review Worker logs, Zabbix and dashboard rendering after deployment.
- GitHub Pages deployment does not deploy Cloudflare Workers.
- Do not redeploy a metrics Worker until its live source and configuration are reconciled.

The proxy limits are 60 approved requests per minute per visitor and 300 per minute
per proxy per Cloudflare location. Cloudflare counters are approximate and local,
not a strict global request cap. A missing or failing limiter prevents upstream
requests. The limits are initial operational settings, not guarantees against DDoS.

Public monitoring outputs are intentionally visible. Keep administrative access
private; do not share privileged credentials with clients. Prefer an independent
read-only backend or a dedicated monitoring export with no trading authority.

Report security concerns privately to the repository maintainers. Do not publish
credentials, private logs, or proof-of-concept requests against production systems.

## Metrics Workers

The EQTY collector is Gate.io-only. The BTC collector preserves its deployed
account/connector configuration. Both allow only GET on the root path and
OPTIONS preflight, reject query parameters and unapproved browser origins, and
never follow upstream redirects. Each collection is bounded by a 3.5-second
upstream timeout. Failures return non-2xx and collection_ok=0 without fabricated
balances or prices. Public metric names and successful Gate.io/BTC envelopes are
preserved; BTC now also includes collection_ok.

Metrics limit: 30 collections per minute per visitor, 100 per Worker per Cloudflare
location (up to 300 upstream reads per location). Missing or unavailable rate
limit bindings fail closed. Validate with a dry run before deploying one at a time.

## Public proxy response schemas

The proxy projects upstream JSON onto explicit monitoring schemas. Docker output
contains only public container labels, image, status and short IDs; MQTT broker
connection details are removed. Bot status contains only recent activity and
reconstructed order-creation messages with response-local synthetic IDs. Raw
logs are not forwarded. History and fills retain dashboard trade fields and fees,
portfolio responses retain only the approved account/connector and balance fields,
and order books contain only the first bid and ask. Unexpected schemas fail with
a generic 502 rather than forwarding raw objects. This intentionally removes
undocumented fields: verify any direct Zabbix consumers against the new output.
These are public monitoring values, not anonymous or confidential data.

## Backend fills route

The custom route is intended to be registered with the existing Hummingbot
authentication dependency. Verify that registration in the running backend before
installation. Only BTC-USDT, 1–30 days, and explicit spot or HF account modes are
accepted. At most five seven-day windows are requested, each with one page of up
to 100 fills; complete exchange pagination remains outside this contract. All
three exchange credentials are required, redirects are disabled, and collection
is time-bounded. Only dashboard fill fields are returned. Errors are generic and
do not return partial successful histories. Use read-only exchange credentials.

Run the offline Python regression tests before deploying; do not copy an older
route from README or restart the trading bots. Verify the backend mount, existing
authentication dependency and rollback copy before restarting only the API service.
The legacy direct KuCoin Worker is a separate deployment: inventory dependencies
and retire it if unused; never revoke a shared key without checking consumers.
