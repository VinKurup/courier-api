# RunYourTable — API

RunYourTable gives independent restaurants their own online ordering, storefront website, loyalty program and promos, run from one dashboard. Restaurant owners manage most of it by telling an AI assistant what they want ("add a lunch special", "make the burgers 10% off on Tuesdays").

This repo is the NestJS backend. It's the main repo of four:

| Repo | What it is |
| --- | --- |
| **courier-api** (this repo) | NestJS + Prisma/Postgres API, the AI assistant, and the MCP tool server |
| [courier-web](https://github.com/VinKurup/courier-web) | Owner dashboard (React 19, TanStack Router, React Query) |
| [storefront-web](https://github.com/VinKurup/storefront-web) | Customer-facing storefront and ordering (React 19); also holds the Cloudflare Worker that serves it on custom domains (`edge/`) |

## How the AI assistant works

The assistant never writes to the database directly. It **stages** changes, the owner reviews them in the dashboard's command bar, and only an explicit Confirm applies them.

```
 owner types a request
        │
        ▼
 AgentService ── OpenRouter LLM loop ──► MCP tools (in-memory client ↔ server)
                                              │
                                              ▼
                                     Stage* tools append ops to a
                                     change-set in Redis (30 min TTL)
                                              │
        ┌─────────────────────────────────────┘
        ▼
 courier-web CommandBar shows each pending op as a row
        │
        ▼  owner clicks Confirm
 POST /menu/change-set/confirm ── applies every op in one Prisma transaction
```

A few details that matter:

- **One tool layer, two clients.** The 64 tools in [`src/mcp/tools/`](src/mcp/tools) are a standard MCP server. The in-app agent connects to it in-memory; external MCP clients reach the same tools over HTTP at `POST /mcp`, behind org-admin auth.
- **Each agent sees an allowlist, not everything.** The menu agent's set ([`menu.prompt.ts`](src/agent/prompts/menu.prompt.ts)) includes the `Stage*` tools and excludes the direct writers like `CreateMenuItem`. A test asserts this, so a prompt edit can't quietly give the agent write access.
- **Temp IDs let one request build a whole menu.** `StageCreateMenuCategory` returns a temp ID that later staged ops can reference ("create a Drinks category and put these 5 items in it"). On confirm, temp IDs resolve to real IDs inside the transaction; unknown temp refs are rejected at staging time.
- **Promos use the same idea.** Coupon tools create drafts with a preview; the agent's tool call never produces a live coupon.

## Start here

If you have 10 minutes, these are the files I'd read, each with its tests:

| File | Why |
| --- | --- |
| [`src/menu/menu-change-set.service.ts`](src/menu/menu-change-set.service.ts) · [spec](src/menu/menu-change-set.service.spec.ts) | Staging, temp-ID resolution, and the confirm transaction |
| [`src/mcp/tools/menu-staging.tools.ts`](src/mcp/tools/menu-staging.tools.ts) · [spec](src/mcp/mcp.menu-staging.spec.ts) | The tools the agent actually calls, and the validation they do before staging |
| [`src/mcp/mcp.service.ts`](src/mcp/mcp.service.ts) · [`tools/tool-kit.ts`](src/mcp/tools/tool-kit.ts) | The MCP server and how tool files register into it |
| [`src/agent/agent.service.ts`](src/agent/agent.service.ts) · [spec](src/agent/agent.service.spec.ts) | The LLM loop: per-agent tool allowlists, a 20-message context window, streaming to the dashboard |
| courier-web: [`engine-adapter.ts`](https://github.com/VinKurup/courier-web/blob/main/src/hooks/engine-adapter.ts) · [`CommandBar.tsx`](https://github.com/VinKurup/courier-web/blob/main/src/components/dashboard/CommandBar.tsx) | The one UI that renders every assistant (menu, storefront, promos, loyalty, newsletters) behind a single interface |

## Testing

```bash
yarn test        # Vitest — 51 files, ~400 tests, runs in about 5 seconds
yarn typecheck   # tsc --noEmit
```

Tests are unit tests with Prisma, Redis and the LLM mocked at the service boundary. The MCP tool specs build the real `McpService` and call the registered tool handlers directly, so they test the same code the agent calls.

Every pull request also runs a rehearsal: CI builds a Postgres database from the migrations, adds the demo data, starts the API and sends it real requests, including a pay-at-counter order ([`scripts/smoke.mjs`](scripts/smoke.mjs)). Clerk sign-in, card payments, email and DNS are not covered.

## Running locally

Prerequisites: Node, Yarn, Postgres, Redis.

```bash
yarn install            # also runs prisma generate
# create .env with at least:
#   DATABASE_URL, DIRECT_URL   Postgres (DIRECT_URL is used for migrations)
#   QUEUE_URL                  Redis (BullMQ + WebSocket adapter)
#   QUEUE_DASHBOARD_PASSWORD   login for the job dashboard at /queues (username: admin)
#   CLERK_SECRET_KEY           operator auth
#   OPENROUTER_API_KEY         the AI assistant
npx prisma migrate deploy
yarn dev                # http://localhost:4000 (set ENABLE_DOCS=true for Swagger at /internal)
```

Payments (Stripe Connect), email (Resend), delivery (DoorDash Drive, Uber Direct) and error tracking (Sentry) each read their own keys and are only needed for those features.

## Stack

NestJS 11 · Prisma · Postgres (Supabase) · Redis + BullMQ · Clerk · Stripe Connect · OpenRouter · Model Context Protocol SDK · Vitest
