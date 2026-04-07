# Testing Findings — March 2026

Edge cases and behavioral issues found while writing the test suite (293 unit tests across 19 files).

## High Priority

### Negative token deduction adds tokens (OrganizationsService) — CONFIRMED BUG

`deductTokens()` doesn't validate that `amount >= 0`. If a node's `estimateCost()` returns negative, the `WHERE tokenBalance >= amount` check always passes (any balance >= negative number), and `decrement: -50` adds 50 tokens. Free execution + token inflation.

**Location:** `src/organizations/organizations.service.ts` lines 77-92

**Test:** `organizations.service.spec.ts` — "BUG: negative amount adds tokens instead of deducting"

**Fix:** Add `if (amount < 0) throw new Error('amount must be non-negative')` at line 78.

### Tokens lost if Redis fails after deduction (GraphsService)

`createExecution()` deducts tokens **before** enqueuing the job. If `queue.add()` fails (Redis blip), tokens are charged for a run that never happens. No refund mechanism exists.

**Location:** `src/graphs/graphs.service.ts` lines 338-363

**Fix:** Either deduct after `queue.add()` succeeds, or add a refund in the catch block.

---

## Medium Priority

### Duplicate node IDs silently overwrites in engine execution — CONFIRMED BUG

`validateGraph()` detects duplicate IDs and reports errors, but `runGraph()` doesn't check validation first — it processes all nodes sequentially, and `adapters.set(nodeData.id, adapter)` silently overwrites the first node with the second. The first node is lost, results only contain the second.

**Location:** `src/graphs/engine.service.ts` line 356

**Test:** `engine.service.spec.ts` — "BUG: duplicate node IDs — second node silently overwrites first"

**Fix:** Either bail early in `runGraph()` if IDs are duplicated, or skip duplicate entries.

### Auth cache key uses raw token (AuthService)

Cache key is `auth:sk_secret_key_123` — the full token is stored in the Redis key namespace. Anyone with Redis read access (SSRF, monitoring dashboards) can extract valid tokens.

**Location:** `src/auth/auth.service.ts` line 45

**Fix:** Hash the token before using as cache key. Also disable the external Redis URL on Render and use internal only.

### Stale execution detection kills valid pending jobs (GraphsService)

Uses `updatedAt` for staleness. If the BullMQ queue is backed up >5 minutes, a valid pending execution gets auto-failed by the next `createExecution()` call. The original job then runs on a failed execution and bails.

**Location:** `src/graphs/graphs.service.ts` line 513

**Fix:** Use `createdAt` for pending status (hasn't been picked up yet), `updatedAt` for running status (worker is active).

### Concurrent execution creation race (GraphsService)

Prisma's default transaction isolation is READ COMMITTED. Two concurrent `createExecution()` calls for the same graph can both pass the `findFirst` check and both create executions, defeating the one-at-a-time guard.

**Location:** `src/graphs/graphs.service.ts` lines 504-529

**Fix:** Use SERIALIZABLE isolation or an advisory lock if this becomes a real issue under load.

---

## Low Priority

### Tampered/corrupted ciphertext throws opaque error (SecretsService) — CONFIRMED

AES-GCM correctly detects tampering and throws, but the error is a raw crypto error ("Unsupported state or unable to authenticate data") instead of "Secret is corrupted, please re-enter it."

**Location:** `src/secrets/secrets.service.ts` lines 100-108

**Test:** `secrets.service.spec.ts` — "tampered ciphertext throws on decrypt"

### Free plan slug change undetectable (AuthService)

If the free plan slug changes (e.g. `free_org` → `free_org_v2`), existing free orgs never pick it up. The `needsUpdate` condition (`org.planPeriodEnd !== null || org.tokenAllocation === 0`) doesn't fire for established free orgs.

**Location:** `src/auth/auth.service.ts` line 221

### runExecution reads fresh graph data (GraphsService)

Graph can be edited between `createExecution()` and worker pickup. The worker runs the updated graph, but tokens were charged for the old version. Could over- or under-charge.

**Location:** `src/graphs/graphs.service.ts` line 412

### Revoked tokens authenticate for up to 60 seconds (AuthService)

Known trade-off: 1-minute cache TTL means revoked API keys / JWTs continue authenticating. Acceptable for the performance gain.

**Location:** `src/auth/auth.service.ts` line 28

### Engine: instantiation failure lets downstream run (EngineService)

When a node fails to instantiate (missing secret), its connection is silently dropped. Downstream nodes with optional inputs succeed as if unconnected. Documented in `engine.service.spec.ts` as known edge cases.

**Location:** `src/graphs/engine.service.ts` line 384

---

## Verified Safe

These were investigated and confirmed NOT to be bugs:

- **Node returning null/undefined/array/string** — base class catches at line 354 with "Node output must be an object"
- **Node timeout enforcement** — `Promise.race` at line 340 enforces timeout correctly
- **Very long auth tokens** — guard passes them to auth service without crashing
- **Malformed auth headers** (tab-separated, double space, lowercase "bearer") — all correctly rejected
- **Empty/garbled ciphertext** — AES-GCM throws on invalid data (safe, just opaque error)

---

## Informational

- **API keys always grant `org:admin` role** — hardcoded at `src/auth/auth.service.ts` line 87. No scoped API keys.
- **Zero-cost graphs run free** — nodes declaring `estimateCost() = 0` but making expensive API calls at runtime are not charged.
- **P2025 ambiguity** — `update()` with optimistic locking throws ConflictException for both version mismatch AND deleted graph (same Prisma error code).
- **`syncSchedule` is best-effort** — if Redis fails during graph create/update, the graph appears scheduled in the UI but no BullMQ scheduler exists. Only recovers on app restart.
