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
- The resolved `GET /v1/storefronts/by-host` payload (storefront + restaurant + menu) is cached in Redis, keyed by hostname, by `StorefrontCacheService` (5 min TTL). Operator edits invalidate explicitly: every write service that touches the payload (storefront publish/settings, restaurant + hours, menu change-set + ingestion, coupons, loyalty) calls `storefrontCache.invalidateOrg(orgId)` so changes show immediately. The TTL is only a backstop for changes with no edit event — chiefly carousel slides whose coupon is scheduled to start/expire at a wall-clock time. The SPA shell (`dist/index.html`) is read once and cached in-memory when `NODE_ENV=production`.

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
