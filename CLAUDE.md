# menu-api

## NestJS Serialization

No global `ClassSerializerInterceptor` — it was removed because it corrupts raw JSONB data from Prisma. Entity classes exist for Swagger/OpenAPI documentation only. Controllers return Prisma objects directly.

## Architecture

- **REST API** = frontend-facing (menu CRUD, connection CRUD, display/preview endpoints)
- **MCP tools** = agent-facing (introspect data, update menu, query data). Same services, just skips HTTP.
- **Rendering** = server-side via liquidjs. `RenderService.render()` is the single rendering path.
- **Browser** = Puppeteer for overflow detection and screenshots. Persistent browser, page-per-request.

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
