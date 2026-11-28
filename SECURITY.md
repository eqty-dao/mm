# Security and deployment

The dashboard is public. Cloudflare Workers must never offer a generic authenticated
proxy to the Hummingbot administrative API. Only explicitly approved read operations,
including the two read-only POST operations, are permitted. Browser CORS is not
authentication. Public requests without an Origin header are supported for monitoring.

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
