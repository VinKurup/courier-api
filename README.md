# Menu API

NestJS backend powering the LeafLayout platform — a graph-based node execution engine for trading strategies and data pipelines.

## Quick Start

```bash
yarn install
cp .env.example .env   # fill in required values

# generate a secrets encryption key (AES-256-GCM, 32 bytes)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# set the output as SECRETS_ENCRYPTION_KEY in .env

yarn start:dev         # watch mode on port 4000
```

Prerequisites: Node.js, PostgreSQL, Redis.

## Environment Variables

| Variable                    | Required | Description                                                 |
| --------------------------- | -------- | ----------------------------------------------------------- |
| `DATABASE_URL`              | yes      | PostgreSQL connection string                                |
| `QUEUE_URL`                 | yes      | Redis URL (used by BullMQ + WebSocket adapter)              |
| `CLERK_SECRET_KEY`          | yes      | Clerk backend secret for JWT verification                   |
| `CLERK_PUBLISHABLE_KEY`     | yes      | Clerk publishable key                                       |
| `SECRETS_ENCRYPTION_KEY`    | yes      | 64-char hex string (32 bytes) for AES-256-GCM               |
| `SUPABASE_URL`              | yes      | Supabase project URL (e.g. `https://xyz.supabase.co`)       |
| `SUPABASE_SERVICE_ROLE_KEY` | yes      | Supabase service role key (from dashboard → Settings → API) |
| `PORT`                      | no       | Listen port (default: 4000)                                 |
| `NODE_ENV`                  | no       | `production` disables internal Swagger docs                 |

---

## Architecture Overview

```
Client (REST / WebSocket)
  │
  ├── Auth (Clerk JWT or API Key)
  │
  ├── REST API (/v1/...)
  │     ├── /graphs      — CRUD + execute + schedule
  │     ├── /nodes       — registry + single-node execute
  │     ├── /secrets     — encrypted credential store
  │     ├── /api-keys    — programmatic access tokens
  │     ├── /users       — user management
  │     └── /me          — current auth context
  │
  ├── WebSocket (/graphs namespace)
  │     ├── nodeProgress       — real-time per-node updates
  │     ├── executionStarted   — execution begins
  │     ├── executionFinished  — execution completes
  │     └── graphUpdated       — graph metadata changed
  │
  └── BullMQ (rete-engine queue)
        ├── 'run' jobs     — graph execution
        └── 'trigger' jobs — scheduled cron triggers
```

---

## Auth System

**Files:** `src/auth/`

Every route is guarded by default. Four guards run in order on every request:

1. **AuthGuard** — extracts `Authorization: Bearer <token>`. Tokens starting with `sk_` route to API key auth; otherwise Clerk JWT verification. Injects `user`, `organization`, `role`, and `authMethod` onto the request.

2. **RolesGuard** — checks `@Roles('org:admin')` metadata against `request.role`.

3. **TagsGuard** — checks `@Tags('power')` metadata against `user.tags` (enum: `default`, `power`).

4. **PlansGuard** — checks `@Plans('pro_org', ...)` metadata against `organization.plan`.

Skip all auth with `@Public()`.

**Billing sync:** On every authenticated request, the org's Clerk billing subscription is fetched (cached 1 min in Redis). Plan/period changes trigger `setPlanTokens()` which resets the org's token balance. Webhooks bust the cache immediately.

**WebSocket auth:** Same `AuthGuard` reads token from `client.handshake.auth.token`. Auth result cached on `client.data` for the connection lifetime.

---

## Graph Execution

**Files:** `src/graphs/`

### Execution Flow

```
POST /graphs/:id/execute
  → validateGraph()           — cycles, types, connections
  → createExecution()         — DB record (status: pending)
  → deductTokens()            — atomic Postgres decrement (402 if insufficient)
  → queue.add('run', {...})   — returns 202 immediately
    ↓ (async, BullMQ worker)
  → runExecution()
    → status → running, emit executionStarted (WS)
    → EngineService.runGraph()
    → status → completed/failed, emit executionFinished (WS)
```

### Engine (`EngineService`)

Uses **Rete.js DataflowEngine** — pure dataflow, no control flow. Sinks pull data backwards through the graph:

1. Instantiate all nodes via `NodesService.instantiate()` (resolves secret params)
2. Build `NodeEditor` with `ReteNode` adapters wrapping each `Node` instance
3. Add connections with type checking (`srcType === tgtType` or `any`)
4. Find sink nodes (no outgoing connections), call `dataflowEngine.fetch()` on each
5. Dataflow engine recursively fetches upstream dependencies
6. Accumulate per-node `NodeResult` (status: `Success` | `Error` | `Skipped`)

### Scheduling

Graphs with `scheduleCron` get a BullMQ job scheduler (`schedule:<graphId>`). Cron triggers enqueue a `'trigger'` job → `createExecution()` → same flow as manual. Schedulers are reconciled on application startup.

### Concurrency

Only one execution per graph can be `pending`/`running` at a time. Stale executions (>10 min) are auto-failed to prevent deadlocks.

---

## Node System

**Files:** `src/nodes/`

### Auto-Discovery

`NodesService` scans `src/nodes/implementations/` recursively on startup. Any class extending `Node` with an overridden `run()` method is registered. The class name becomes the node `type` string (e.g., `HyperliquidPlaceOrder`).

### Base Class (`Node<P, I, O>`)

Every node extends `Node<ParamValues, Inputs, Outputs>` and implements one method:

```typescript
protected abstract run(inputs: I): Promise<O>;
```

The base `invoke()` method handles everything else:

- Progress events (`this.progress(percent, message)`)
- Input/output type validation against port definitions
- Timeout enforcement (default 3 min, `Promise.race`)
- Rate limiting (Redis sliding window, per-org)
- Conditional execution (`enabled` port)
- Error wrapping in `NodeExecutionError`

### Node Definition

```typescript
static definition: NodeDefinition = {
  description: string;
  category: NodeCategory;    // data_source | indicator | transform | execution | ...
  provider: NodeProvider;    // core | polygon | hyperliquid | openrouter | ...
  inputs: Port[];
  outputs: Port[];
  params: Param[];
  rateLimit?: { key: string; maxPerMinute: number };
};
```

### Port Types

`any` · `string` · `number` · `boolean` · `object` · `array` · `asset_symbol` · `ohlcv_bundle` · `indicator_result` · `llm_chat_message` · `llm_thinking_history_item` · `social_post`

Each type has a JSON schema (TypeBox) in `PORT_TYPE_REGISTRY` for runtime validation.

Port flags: `optional` (missing input allowed), `multi` (multiple connections → array), `list` (value is array of the port type).

### Param Types

`text` · `text_area` · `number` · `integer` · `combo` · `boolean` · `file_upload` · `secret`

Notable fields: `options` (for combo), `showIf` (conditional visibility, e.g. `'order_type=limit'`), `dataSource` (dynamic options endpoint), `min`/`max`/`step`.

**Secret params** are resolved before node construction — `NodesService.instantiate()` swaps the secret name for decrypted plaintext via `SecretsService.resolve()`.

### Conditional Execution (`enabled` port)

Any node can declare an `enabled` input port (boolean, optional) to support conditional execution:

- **Port not connected (absent):** node runs unconditionally
- **Connected, receives `true`:** node runs normally
- **Connected, receives `false`:** node skips entirely — no rate limit, no validation, no `run()`. Returns empty outputs.

The base `invoke()` handles this automatically via `ENABLED_PORT`. Currently used on execution nodes (place order, cancel order, update leverage).

### Rate Limiting

Defined per node type via `rateLimit: { key, maxPerMinute }`. Uses a sliding window counter in Redis scoped per organization. Two 1-minute bucket keys are read and weighted to compute the current rate.

### Cost Estimation

Each node has a static `estimateCost(params)` method (default: 0). The total cost is deducted from `organization.tokenBalance` before execution.

### Node Categories

| Directory      | Description                                |
| -------------- | ------------------------------------------ |
| `core/`        | Text input, number input, display          |
| `transforms/`  | Condition, extract symbols, formatters     |
| `filters/`     | Data filtering                             |
| `indicators/`  | Technical indicators (SMA, RSI, etc.)      |
| `polygon/`     | Polygon.io market data                     |
| `hyperliquid/` | Hyperliquid DEX (candles, orders, account) |
| `openrouter/`  | LLM inference via OpenRouter               |
| `xcom/`        | X/Twitter social data                      |

---

## Secrets

**Files:** `src/secrets/`

Per-organization encrypted credential store. **Write-only API** — no endpoint returns plaintext.

**Encryption:** AES-256-GCM. Each value stored as `base64(12-byte IV | ciphertext | 16-byte auth tag)`. Fresh random IV per encryption. Key from `SECRETS_ENCRYPTION_KEY` env var.

**Internal resolution:** `SecretsService.resolve(orgId, name)` decrypts and returns plaintext. Called by the node system during instantiation.

---

## API Keys

**Files:** `src/api-keys/`

Format: `sk_` + 32 random hex bytes. Only the SHA-256 hash is stored — the raw key is returned once at creation.

Validation: hash the provided token, indexed lookup on `hashedKey`. API key auth grants `org:admin` role.

Requires `@Roles('org:admin')` and a paid plan.

---

## Organizations & Token Billing

**Files:** `src/organizations/`, `src/users/`

**Multi-tenancy:** Organization-centric. Every resource has `organizationId` as FK. Users are global; org membership comes from Clerk.

**Lazy sync:** Users and orgs are created locally on first auth, then updated in background from Clerk.

**Token billing:**

| Plan           | Tokens/period |
| -------------- | ------------- |
| `free_org`     | 200           |
| `pro_org`      | 2,000         |
| `pro_plus_org` | 60,000        |
| `pro_max_org`  | 150,000       |

`deductTokens()` uses an atomic Postgres `updateMany` with a `gte` condition — throws 402 if insufficient. Tokens reset when the billing period rolls over (detected via Clerk billing sync).

---

## WebSockets

**Files:** `src/graphs/graphs.gateway.ts`, `src/redis-io.adapter.ts`

**Namespace:** `/graphs`. Transport: WebSocket only (no polling).

**Rooms:** Clients join `graphId` rooms via `joinGraph`/`leaveGraph` events.

**Events emitted to clients:**

| Event               | When                                             |
| ------------------- | ------------------------------------------------ |
| `nodeProgress`      | Per-node during execution (state, percent, text) |
| `executionStarted`  | Execution transitions to `running`               |
| `executionFinished` | Execution completes/fails                        |
| `graphUpdated`      | Graph metadata patched                           |
| `graphDeleted`      | Graph deleted                                    |

**Horizontal scaling:** `RedisIoAdapter` uses `@socket.io/redis-adapter` for pub/sub fan-out across multiple server instances.

---

## Queues

**Files:** `src/queues/`

**BullMQ** backed by Redis (`QUEUE_URL`). Single queue: `rete-engine`.

| Job       | Data                       | Producer                | Consumer          |
| --------- | -------------------------- | ----------------------- | ----------------- |
| `run`     | `{ graphId, executionId }` | `GraphsService`         | `GraphsProcessor` |
| `trigger` | `{ graphId }`              | BullMQ scheduler (cron) | `GraphsProcessor` |

**Bull Board** UI at `/queues` (HTTP Basic Auth).

---

## Database

**File:** `prisma/schema.prisma` — PostgreSQL via Prisma.

Key models: `User`, `Organization`, `Graph` (with `data: Json` for the full graph payload), `Execution`, `ApiKey`, `Secret`.

```bash
npx prisma migrate dev    # apply migrations
npx prisma generate       # regenerate client
```

---

## Supabase Storage Setup

Example preview images are stored in Supabase Storage. One-time setup:

1. **Get credentials** — In Supabase dashboard → **Settings** → **API**:
   - Copy the **Project URL** → set as `SUPABASE_URL` in `.env`
   - Copy the **service_role** key (secret, not the anon key) → set as `SUPABASE_SERVICE_ROLE_KEY` in `.env`

2. **Create bucket** — In Supabase dashboard → **Storage** → **New bucket**:
   - Name: `example-images`
   - Toggle **Public bucket** on

3. **Add read policy** — Click into the `example-images` bucket → **Policies** → **New policy** → **For full customization**:
   - Policy name: `Public read access`
   - Allowed operation: `SELECT`
   - Target roles: leave empty (public)
   - Policy definition: `true`

No INSERT/UPDATE/DELETE policies are needed — the backend uses the service role key which bypasses RLS.

---

## API Documentation

| URL              | Description                                 | Availability |
| ---------------- | ------------------------------------------- | ------------ |
| `/internal`      | Full Swagger UI (all modules)               | Dev only     |
| `/external`      | Restricted Swagger UI (graphs, nodes, auth) | Always       |
| `/docs`          | Scalar API reference                        | Always       |
| `/external-json` | Raw OpenAPI JSON                            | Always       |

---

## Scripts

```bash
yarn start:dev       # watch mode
yarn start:prod      # production
yarn test            # unit tests
yarn test:e2e        # e2e tests
yarn test:cov        # coverage
```
