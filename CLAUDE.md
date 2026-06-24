# menu-api

## NestJS Serialization

No global `ClassSerializerInterceptor` — it was removed because it corrupts raw JSONB data from Prisma. Entity classes exist for Swagger/OpenAPI documentation only. Controllers return Prisma objects directly.

## Architecture

- **REST API** = frontend-facing (menu CRUD, connection CRUD, display/preview endpoints)
- **MCP tools** = agent-facing (introspect data, update menu, query data). Same services, just skips HTTP.
- **Rendering** = server-side via liquidjs. `RenderService.render()` is the single rendering path.
- **Browser** = Puppeteer for overflow detection and screenshots. Persistent browser, page-per-request.

## Storefront SPA + SEO

This API serves the customer-facing storefront SPA on tenant hosts (every
restaurant subdomain like `joes.runyourtable.com` and every custom domain like
`joesburgers.ca`), with per-restaurant SEO meta tags + JSON-LD injected into
the HTML shell before it ships to the client.

**DNS / routing**
- `api.runyourtable.com` → this API (operator dashboard backend; serves `/v1/*` and the SEO discovery routes)
- `*.runyourtable.com` → this API (tenant subdomains; resolved via `Storefront.subdomain`)
- Any `Storefront.customDomain` → this API (resolved via Cloudflare for SaaS)
- `runyourtable.com` → courier-web (marketing site, deployed separately)

**Required env vars (production)**
- `STOREFRONT_DIST_PATH` — absolute path to storefront-web's built `dist/`. Without this, the SPA + SEO catch-all is disabled; only `/v1/*`, `/robots.txt`, `/sitemap.xml`, and `/sitemap-index.xml` work.
- `STOREFRONT_BASE_DOMAIN` — base domain for subdomain resolution (defaults to `runyourtable.com`).

**Deploy steps**
1. Build storefront-web: `cd ../storefront-web && yarn build` (produces `dist/`).
2. Copy or mount `storefront-web/dist/` into the API's container.
3. Set `STOREFRONT_DIST_PATH=/abs/path/to/dist` and `STOREFRONT_BASE_DOMAIN=runyourtable.com`.
4. Verify routing: tenant subdomains and custom domains both hit this API.

**Verify after deploy**
- `curl -H "Host: <tenant>.runyourtable.com" https://api.runyourtable.com/robots.txt` → tenant robots
- `curl -H "Host: <tenant>.runyourtable.com" https://api.runyourtable.com/sitemap.xml` → tenant sitemap
- `curl https://api.runyourtable.com/sitemap-index.xml` → master index of all live tenants
- `curl -H "Host: <tenant>.runyourtable.com" -H "Accept: text/html" https://api.runyourtable.com/` → SPA shell with injected `<title>`, OG tags, and `<script type="application/ld+json">`
- Test with Google's Rich Results Test: https://search.google.com/test/rich-results
- Test social cards with: https://www.opengraph.xyz/

**Local dev**
Leave `STOREFRONT_DIST_PATH` unset and run storefront-web on its own Vite dev server (port 5174). The catch-all stays off; SEO injection is skipped. Test the renderer via `yarn test src/seo`.

**Caching**
- `/robots.txt`, `/sitemap.xml`, `/sitemap-index.xml`: `public, max-age=3600`
- Tenant HTML: `no-store` (storefront edits propagate immediately)
- Per-storefront content is not cached server-side — same DB lookup the SPA itself needs. The SPA shell (`dist/index.html`) is read once and cached in-memory when `NODE_ENV=production`.

## SMS (Twilio)

Transactional order-status SMS (order ready for pickup, order cancelled) sent via Twilio,
alongside the existing email notifications. Customers opt in at checkout (`smsOptIn`); email
remains the guaranteed channel and SMS is additive — a skipped or failed text never blocks
the order flow.

**Required env vars (production)**
- `TWILIO_ACCOUNT_SID` — Twilio account SID (starts with `AC...`).
- `TWILIO_AUTH_TOKEN` — Twilio auth token. Also used to validate inbound webhook signatures.
- `TWILIO_FROM_NUMBER` — the verified toll-free sending number, in E.164 (e.g. `+1XXXXXXXXXX`).
- `TWILIO_INBOUND_WEBHOOK_URL` — the exact public URL of the inbound webhook
  (`https://api.runyourtable.com/webhooks/twilio`), used for Twilio signature validation. Must
  match the URL configured in the Twilio Console for the number's "A message comes in" webhook.

**Test-only**
- `TWILIO_WEBHOOK_SKIP_VERIFY` — when `true`, bypasses inbound webhook signature verification.
  For unit tests ONLY. Defaults off; never set this in any deployed environment.

**Behavior when unset**
- If `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_FROM_NUMBER` are unset, outbound SMS
  sends are no-ops (TwilioClient logs a warning) — email is unaffected.
- If `TWILIO_AUTH_TOKEN` / `TWILIO_INBOUND_WEBHOOK_URL` are unset, the inbound STOP/START
  webhook returns 400.

**Twilio Console setup**
- Point the toll-free number's inbound "A message comes in" webhook to `POST {TWILIO_INBOUND_WEBHOOK_URL}`.
- STOP/START are honored at the carrier automatically (Advanced Opt-Out); the webhook only
  mirrors the opt-out state into our database (`Customer.smsOptIn`).

# gstack

Use the `/browse` skill from gstack for all web browsing. Never use `mcp__claude-in-chrome__*` tools.

Available skills:
- `/office-hours`
- `/plan-ceo-review`
- `/plan-eng-review`
- `/plan-design-review`
- `/design-consultation`
- `/review`
- `/ship`
- `/browse`
- `/qa`
- `/qa-only`
- `/design-review`
- `/setup-browser-cookies`
- `/retro`
- `/investigate`
- `/document-release`
- `/codex`
- `/careful`
- `/freeze`
- `/guard`
- `/unfreeze`
- `/gstack-upgrade`
