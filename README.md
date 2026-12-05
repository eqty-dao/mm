# EQTY market-making monitoring

Public, read-only dashboards for market-making activity and selected bot metrics. This repository owns the static dashboard, its restricted Cloudflare Workers and the supported BTC fills route. It is **not** the private Market Making Control Center (MMCC), a trading terminal, an accounting ledger or a disaster recovery system.

## Dashboard scope (December 2026)

| Page | Scope |
|---|---|
| `eqty.html` | Gate.io EQTY-USDT balances, bot activity, orders, recorded trades and activity heatmap |
| `btc.html` | KuCoin BTC-USDT testing dashboard, balances, trades and activity |
| `metrics.html` | Public monitoring presentation |
| `index.html` | Dashboard navigation |

The EQTY KuCoin tab is hidden following delisting; its historical implementation remains in the source. Retained code or legacy proxy allowlist entries do not establish active EQTY KuCoin market making. The EQTY metrics Worker is Gate.io-only. The BTC page retains a historical `binance` metric envelope while displaying KuCoin data; the envelope name is not proof of the exchange in use.

The private MMCC provides independently collected native strategy status, exchange-order evidence, risk/protection state, reconciled accounting, historical analytics and backup health. Its deployment, private endpoints, operational runbooks, account-level details and recovery material are not published here. Public activity and order estimates are not equivalent to those private sources.

## Architecture

```text
Browser / GitHub Pages
    → Cloudflare monitoring Worker
        → authenticated, restricted Hummingbot monitoring API
            → approved read operations
```

The Worker adds upstream credentials on the server side. It does **not** forward arbitrary API paths, methods, parameters, request bodies or raw responses. Only allowlisted monitoring GET operations and the two read-only POST operations (order book and portfolio state) are supported. The response is projected onto explicit public schemas. CORS is not authentication; public outputs are intentionally visible.

See [Security and deployment](SECURITY.md) for allowlists, response projections, request bounds, upstream failure behavior and abuse controls. Legacy source paths may remain in this repository even when the corresponding production service is no longer used. Verify actual endpoint availability and current deployment authority separately; this README does not assert live Worker availability.

## Features and interpretation

- Docker and discovered bot status, public balance and trade fields.
- Gate.io EQTY-USDT monitoring and recent order creation/activity estimates.
- BTC-USDT fills and activity history on the separate BTC page.
- Public P&L and trade summaries are dashboard estimates, not independently reconciled lifetime profit, original acquisition-cost P&L or time-weighted return.
- Public metric `bot_running` represents the existing recent-activity signal; it is not proof of an active strategy or exchange open orders. Missing/failed collection must not be represented as confirmed zero balances, zero orders or healthy status.
- Log-derived order counts are bounded estimates, not authoritative exchange open-order lists.

## Worker configuration

| Configuration | Worker | Source |
|---|---|---|
| `wrangler-eqty.toml` | eqty-proxy | `worker-docker.js` |
| `wrangler-docker.toml` | btc-proxy | `worker-docker.js` |
| `wrangler-metrics-eqty.toml` | eqty-metrics | `worker-metrics-eqty.js` |
| `wrangler-metrics.toml` | btc-metrics | `worker-metrics-btc.js` |

Wrangler secrets `API_USERNAME` and `API_PASSWORD` belong in protected Worker configuration, not Git, Pages, browser storage or shell history. Preserve existing credentials unless a separate reviewed rotation is authorized. Configure both rate-limit bindings in each Worker. The public proxy limits are 60/minute per visitor and 300/minute per proxy per location; metrics limits are 30/100 per minute respectively. These counters are approximate/location-local. Missing or failing limit bindings fail closed.

**Deployment is an independent operator action.** Validate source, actual upstream authorization, existing routes and consumers before changing a Worker. Do not deploy all Workers blindly or infer Worker deployment from GitHub Pages CI. Review [SECURITY.md](SECURITY.md) and deploy one reviewed candidate at a time, verifying approved reads and denied routes. Do not expose an administrative API or restart trading clients for dashboard changes.

### Public metrics schema

The EQTY Worker returns a successful envelope with `timestamp`, `collection_ok: 1` and `gateio` metrics. Failures are non-2xx with `collection_ok: 0` where applicable; consumers must distinguish collection failure from an actual value of zero.

The `gateio` envelope includes midpoint, bid/ask, approved balance/portfolio fields, reconstructed order counts and recent-activity flags. The BTC Worker preserves its existing account/connector and historical envelope convention. Both metrics collectors allow GET on the root path and OPTIONS preflight only, reject unexpected query parameters and enforce a bounded collection timeout.

Zabbix public/legacy monitoring can use a single master JSON item with dependent JSONPath items (for example `$.gateio.bot_running` and `$.collection_ok`). Validate the actual deployed schema and freshness before enabling triggers. This repository is not the authority for the private native strategy, protection, accounting or backup alert configuration.

## BTC fills backend

Use the maintained [custom_routes.py](custom_routes.py) and its offline tests rather than older inline examples. The route is restricted to BTC-USDT, 1–30 days, explicit supported account modes, bounded requests, projected fields and generic errors. Complete exchange pagination is outside its contract.

If this legacy endpoint is still needed, verify existing authentication dependency and the live source/mount before any reviewed deployment. Use protected read-only exchange credentials and keep all three credential fields outside Git. Do not restore a generic public proxy or expose other markets through this endpoint.

## Development and validation

With Node.js 22+ and Python 3.12:

```sh
node --test tests/*.test.mjs
python -m pip install fastapi==0.128.2 httpx==0.28.1
python -m unittest discover -s tests -p 'test_custom_routes.py'
```

The [GitHub Actions workflow](.github/workflows/deploy.yml) runs Worker and backend regression tests on pull requests and main pushes. After successful checks, only pushes to main publish the selected static HTML and site assets to GitHub Pages. Cloudflare Workers and the private backend are not deployed by this workflow.

## License

MIT. Report security concerns privately; never publish secrets or private logs.

© 2026 EQTY DAO · Built by zolnode
