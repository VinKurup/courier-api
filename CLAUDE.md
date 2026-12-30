# courier-api

NestJS API for RunYourTable. See README.md for the product overview and the AI assistant flow.

## Commands

- Use **yarn**, never npm (npm creates a stray package-lock.json).
- `yarn test` (Vitest), `yarn typecheck` (tsc --noEmit). Vitest does not type-check, so run both.
- Migrations use `DIRECT_URL`, not `DATABASE_URL`.

## NestJS Serialization

No global `ClassSerializerInterceptor` — it was removed because it corrupts raw JSONB data from Prisma. Entity classes exist for Swagger/OpenAPI documentation only. Controllers return Prisma objects directly.

## Architecture

- **REST API** = frontend-facing (courier-web dashboard, storefront-web).
- **MCP tools** = agent-facing. Same services, just skips HTTP. `McpService` (`src/mcp/mcp.service.ts`) owns the server and registry; tools live in `src/mcp/tools/*.tools.ts`, one file per area, each registering through the `McpToolKit` in `tools/tool-kit.ts`. The in-app agent (`src/agent`) connects in-memory; external clients use `POST /mcp`.
- **Agents never write directly.** Menu agent tools stage ops in a Redis change-set (`MenuChangeSetService`) that the owner confirms; coupon tools create drafts. Each agent sees an allowlist of tools (`src/agent/prompts/*.prompt.ts`). New agent-writable features follow the same stage/draft → confirm pattern.
- **Email templates** render with liquidjs (`src/notifications/email.service.ts`). **Video** renders through Shotstack (`src/content/content-render.service.ts`).

## Storefront hosting + SEO

Production: storefront-web is a static SPA on Render. A Cloudflare Worker (`storefront-web/edge/`) fronts every storefront host — `*.runyourtable.com` subdomains and custom domains — and:
- proxies `/api/*` to this API's `/v1/*` (same-origin, so cookies work on custom domains), with `X-Forwarded-Host`;
- proxies `/robots.txt`, `/sitemap.xml`, `/sitemap-index.xml` to this API (host-resolved);
- splices `GET /v1/seo/head?host=…&path=…` into the HTML shell's `<!-- SEO_HEAD -->` marker.

This API can also serve the SPA itself with SEO injected (`src/seo/spa-fallback.filter.ts`), enabled by `STOREFRONT_DIST_PATH`. That mode is **not used in production**; leave it unset locally and run storefront-web on its own Vite server (port 5174).

`api.runyourtable.com` → this API. `runyourtable.com` → courier-web. Because the Origin header survives the Worker, the CORS allowlist needs both apex and `www` variants of custom domains.

**Caching**
- `/robots.txt`, `/sitemap.xml`, `/sitemap-index.xml`: `public, max-age=3600`. SEO head fragment: `s-maxage=60`.
- The resolved `GET /v1/storefronts/by-host` payload (storefront + restaurant + menu) is cached in Redis, keyed by hostname, by `StorefrontCacheService` (5 min TTL). Every write service that touches the payload (storefront publish/settings, restaurant + hours, menu change-set + ingestion, coupons, loyalty) calls `storefrontCache.invalidateOrg(orgId)`; **new write paths must too**. The TTL is only a backstop for changes with no edit event (e.g. carousel slides whose coupon starts/expires at a wall-clock time).

## Repo is public

Never commit secrets, `.env` files, customer data or internal planning docs.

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
