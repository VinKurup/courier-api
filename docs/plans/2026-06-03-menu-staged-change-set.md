# Menu Staged Change-Set Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make bar-driven menu writes (item create/update) stage into a server-side change-set that the operator confirms or discards, instead of writing to the database immediately — the backend half of the Menu pilot for the unified Command Bar.

**Architecture:** Mirror the existing coupon-draft pattern (Redis cache via `CACHE_MANAGER`, server-authoritative, org-scoped, agent cannot bypass). New `MenuChangeSetService` holds one active change-set per organization in cache; agent "Stage…" tools append operations; a confirm endpoint applies all ops in one Prisma transaction; a discard endpoint drops them. The client (Plan 2) reads the active set to overlay pending rows.

**Tech Stack:** NestJS, Prisma 7 (`src/generated/prisma/client`), `@nestjs/cache-manager` (global), Vitest 4, class-validator. Routes served under the `/v1` global prefix.

**Scope (pilot):** Stages **`createItem`** and **`updateItem`** only. Deferred to a follow-up plan (stated here so the limit is not silent): staging category create/update, modifier-group/modifier ops, and cross-op temp-id references (e.g. "create a category, then add an item to it" within one unconfirmed set). `createItem` in this plan may reference only **existing** category/modifier-group IDs. Direct-manipulation controls (reorder, stock toggle) are out of scope and keep writing immediately.

---

## File Structure

- **Create** `src/menu/menu-change-set.service.ts` — the change-set types + cache CRUD + transactional confirm. One responsibility: own the change-set lifecycle.
- **Create** `src/menu/menu-change-set.service.spec.ts` — unit tests (cache + prisma mocked).
- **Create** `src/menu/menu-change-set.controller.ts` — REST surface: GET active, POST confirm, POST discard.
- **Create** `src/menu/menu-change-set.controller.spec.ts` — controller delegates to service.
- **Create** `src/menu/menu-change-set.module.ts` — wires service + controller, exports service.
- **Modify** `src/mcp/mcp.module.ts` — import `MenuChangeSetModule` (registers the service for injection AND the controller routes transitively).
- **Modify** `src/mcp/mcp.service.ts` — inject `MenuChangeSetService`; register `StageCreateMenuItem` + `StageUpdateMenuItem` tools.
- **Modify** `src/agent/prompts/menu.prompt.ts` — swap `CreateMenuItem`/`UpdateMenuItem` for the staged tools in `MENU_AGENT_TOOLS`; update the guidance prose.
- **Create** `src/mcp/mcp.menu-staging.spec.ts` — tool-handler unit tests + `MENU_AGENT_TOOLS` membership.

All work happens in the `command-bar` branch of `courier-api` (already created).

---

## Task 1: MenuChangeSetService — types + cache CRUD

**Files:**
- Create: `src/menu/menu-change-set.service.ts`
- Test: `src/menu/menu-change-set.service.spec.ts`

- [ ] **Step 1: Write the failing test**

Create `src/menu/menu-change-set.service.spec.ts`:

```typescript
import { Test } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { PrismaService } from 'src/prisma/prisma.service';
import { MenuChangeSetService } from './menu-change-set.service';

function makeCacheMock() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: vi.fn(async (k: string) => store.get(k) ?? undefined),
    set: vi.fn(async (k: string, v: unknown) => {
      store.set(k, v);
    }),
    del: vi.fn(async (k: string) => {
      store.delete(k);
    }),
  };
}

function makePrismaMock() {
  return {
    menuItem: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(),
  };
}

describe('MenuChangeSetService — cache CRUD', () => {
  let service: MenuChangeSetService;
  let cache: ReturnType<typeof makeCacheMock>;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    cache = makeCacheMock();
    prisma = makePrismaMock();
    const moduleRef = await Test.createTestingModule({
      providers: [
        MenuChangeSetService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: cache },
      ],
    }).compile();
    service = moduleRef.get(MenuChangeSetService);
  });

  it('getActive returns null when nothing is staged', async () => {
    expect(await service.getActive('org_1')).toBeNull();
  });

  it('appendOp creates a set with one op and persists it under the org key', async () => {
    const set = await service.appendOp('org_1', {
      type: 'createItem',
      args: { name: 'Margherita Pizza', price_in_cents: 1400 },
      summary: 'Add "Margherita Pizza" ($14.00)',
    });
    expect(set.organizationId).toBe('org_1');
    expect(set.ops).toHaveLength(1);
    expect(set.ops[0]).toMatchObject({ type: 'createItem', summary: 'Add "Margherita Pizza" ($14.00)' });
    expect(set.ops[0].opId).toBeTruthy();
    expect(cache.set).toHaveBeenCalledWith('menu-change-set:org_1', set, expect.any(Number));
    expect(await service.getActive('org_1')).toEqual(set);
  });

  it('appendOp accumulates onto the same set (stable changeSetId)', async () => {
    const first = await service.appendOp('org_1', { type: 'createItem', args: {}, summary: 'a' });
    const second = await service.appendOp('org_1', { type: 'updateItem', args: {}, summary: 'b' });
    expect(second.changeSetId).toBe(first.changeSetId);
    expect(second.ops).toHaveLength(2);
  });

  it('change-sets are isolated per organization', async () => {
    await service.appendOp('org_1', { type: 'createItem', args: {}, summary: 'a' });
    expect(await service.getActive('org_2')).toBeNull();
  });

  it('discard clears the org change-set', async () => {
    await service.appendOp('org_1', { type: 'createItem', args: {}, summary: 'a' });
    await service.discard('org_1');
    expect(await service.getActive('org_1')).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `yarn vitest run src/menu/menu-change-set.service.spec.ts`
Expected: FAIL — cannot find module `./menu-change-set.service`.

- [ ] **Step 3: Write minimal implementation**

Create `src/menu/menu-change-set.service.ts` (confirm() is added in Task 2; this step includes the types + cache CRUD only):

```typescript
import { Inject, Injectable } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { randomBytes } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';

/** Spec parks longer than coupons' 10 min: a half-built menu set shouldn't expire mid-review. */
const CHANGESET_TTL_MS = 30 * 60 * 1000;
const CHANGESET_KEY_PREFIX = 'menu-change-set:';

export type MenuChangeOpType = 'createItem' | 'updateItem';

export interface MenuChangeOp {
  opId: string;
  type: MenuChangeOpType;
  /** The originating tool args, applied verbatim on confirm. */
  args: Record<string, unknown>;
  /** Human-readable label for the pending row, e.g. 'Add "Margherita Pizza" ($14.00)'. */
  summary: string;
}

export interface MenuChangeSet {
  changeSetId: string;
  organizationId: string;
  ops: MenuChangeOp[];
  updatedAt: string;
}

export interface AppendOpInput {
  type: MenuChangeOpType;
  args: Record<string, unknown>;
  summary: string;
}

@Injectable()
export class MenuChangeSetService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  private key(organizationId: string): string {
    return CHANGESET_KEY_PREFIX + organizationId;
  }

  private generateId(): string {
    return randomBytes(12).toString('hex');
  }

  async getActive(organizationId: string): Promise<MenuChangeSet | null> {
    return (await this.cache.get<MenuChangeSet>(this.key(organizationId))) ?? null;
  }

  async appendOp(organizationId: string, input: AppendOpInput): Promise<MenuChangeSet> {
    const set: MenuChangeSet = (await this.getActive(organizationId)) ?? {
      changeSetId: this.generateId(),
      organizationId,
      ops: [],
      updatedAt: new Date().toISOString(),
    };
    set.ops.push({
      opId: this.generateId(),
      type: input.type,
      args: input.args,
      summary: input.summary,
    });
    set.updatedAt = new Date().toISOString();
    await this.cache.set(this.key(organizationId), set, CHANGESET_TTL_MS);
    return set;
  }

  async discard(organizationId: string): Promise<void> {
    await this.cache.del(this.key(organizationId));
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `yarn vitest run src/menu/menu-change-set.service.spec.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git -C /Users/vkurup/Desktop/courier/courier-api add src/menu/menu-change-set.service.ts src/menu/menu-change-set.service.spec.ts
git -C /Users/vkurup/Desktop/courier/courier-api commit -m "feat(menu): change-set service with cache-backed staging"
```

---

## Task 2: confirm() — transactional apply of createItem/updateItem

**Files:**
- Modify: `src/menu/menu-change-set.service.ts`
- Test: `src/menu/menu-change-set.service.spec.ts` (add a describe block)

- [ ] **Step 1: Write the failing test**

Append to `src/menu/menu-change-set.service.spec.ts` (inside the file, after the existing `describe`). It reuses `makeCacheMock` / `makePrismaMock` from the top of the file, but wires `$transaction` to invoke its callback with the prisma mock as the tx client:

```typescript
describe('MenuChangeSetService — confirm', () => {
  let service: MenuChangeSetService;
  let cache: ReturnType<typeof makeCacheMock>;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    cache = makeCacheMock();
    prisma = makePrismaMock();
    // Function-form transaction: run the callback with the prisma mock as `tx`.
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma));
    const moduleRef = await Test.createTestingModule({
      providers: [
        MenuChangeSetService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: cache },
      ],
    }).compile();
    service = moduleRef.get(MenuChangeSetService);
  });

  it('throws when there is nothing to confirm', async () => {
    await expect(service.confirm('org_1')).rejects.toThrow('No pending menu changes');
  });

  it('applies a createItem op and clears the set', async () => {
    prisma.menuItem.create.mockResolvedValue({ id: 'item_1' });
    await service.appendOp('org_1', {
      type: 'createItem',
      args: { name: 'Margherita Pizza', price_in_cents: 1400, category_ids: ['cat_1'] },
      summary: 'Add "Margherita Pizza" ($14.00)',
    });

    const result = await service.confirm('org_1');

    expect(result).toEqual({ applied: 1 });
    expect(prisma.menuItem.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org_1',
        name: 'Margherita Pizza',
        priceInCents: 1400,
        categories: { create: [{ categoryId: 'cat_1', sortOrder: 0 }] },
      }),
    });
    expect(await service.getActive('org_1')).toBeNull();
  });

  it('applies an updateItem op (org-scoped lookup + mapped fields)', async () => {
    prisma.menuItem.findFirst.mockResolvedValue({ id: 'item_9', name: 'Old' });
    prisma.menuItem.update.mockResolvedValue({ id: 'item_9', name: 'New' });
    await service.appendOp('org_1', {
      type: 'updateItem',
      args: { item_id: 'item_9', name: 'New', price_in_cents: 999 },
      summary: 'Update "Old"',
    });

    await service.confirm('org_1');

    expect(prisma.menuItem.findFirst).toHaveBeenCalledWith({
      where: { id: 'item_9', organizationId: 'org_1' },
    });
    expect(prisma.menuItem.update).toHaveBeenCalledWith({
      where: { id: 'item_9' },
      data: { name: 'New', priceInCents: 999 },
    });
  });

  it('rejects (rolls back) when an updateItem target no longer exists', async () => {
    prisma.menuItem.findFirst.mockResolvedValue(null);
    await service.appendOp('org_1', {
      type: 'updateItem',
      args: { item_id: 'gone', name: 'X' },
      summary: 'Update gone',
    });
    await expect(service.confirm('org_1')).rejects.toThrow('no longer exists');
    // Set is preserved on failure so the operator can retry/discard.
    expect(await service.getActive('org_1')).not.toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `yarn vitest run src/menu/menu-change-set.service.spec.ts`
Expected: FAIL — `service.confirm is not a function`.

- [ ] **Step 3: Write minimal implementation**

In `src/menu/menu-change-set.service.ts`, add `NotFoundException` to the `@nestjs/common` import, add the `Prisma` type import, and add the `confirm` + `applyOp` methods to the class. The field-mapping in `applyOp` mirrors the existing direct tools in `mcp.service.ts` (`CreateMenuItem` lines 560-583, `UpdateMenuItem` lines 605-625) so behaviour is identical — just deferred.

Change the import line:

```typescript
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
```

Add below the existing imports:

```typescript
import type { Prisma } from 'src/generated/prisma/client';
```

Add these methods inside the class (after `discard`):

```typescript
  async confirm(organizationId: string): Promise<{ applied: number }> {
    const set = await this.getActive(organizationId);
    if (!set || set.ops.length === 0) {
      throw new NotFoundException('No pending menu changes to confirm');
    }
    await this.prisma.$transaction(async (tx) => {
      for (const op of set.ops) {
        await this.applyOp(tx, organizationId, op);
      }
    });
    await this.cache.del(this.key(organizationId));
    return { applied: set.ops.length };
  }

  private async applyOp(
    tx: Prisma.TransactionClient,
    organizationId: string,
    op: MenuChangeOp,
  ): Promise<void> {
    const a = op.args;
    if (op.type === 'createItem') {
      const categoryIds = (a.category_ids as string[]) ?? [];
      const modifierGroupIds = (a.modifier_group_ids as string[]) ?? [];
      await tx.menuItem.create({
        data: {
          organizationId,
          name: a.name as string,
          description: (a.description as string) ?? null,
          priceInCents: Number(a.price_in_cents),
          imageUrl: (a.image_url as string) ?? null,
          tags: (a.tags as string[]) ?? [],
          calories: a.calories != null ? Number(a.calories) : null,
          prepTimeMin: a.prep_time_min != null ? Number(a.prep_time_min) : null,
          taxRatePercent: Number(a.tax_rate_percent) || 0,
          categories: { create: categoryIds.map((cid, i) => ({ categoryId: cid, sortOrder: i })) },
          modifierGroups: { create: modifierGroupIds.map((gid, i) => ({ groupId: gid, sortOrder: i })) },
        },
      });
      return;
    }
    // op.type === 'updateItem'
    const item = await tx.menuItem.findFirst({
      where: { id: a.item_id as string, organizationId },
    });
    if (!item) {
      throw new NotFoundException(`Item ${a.item_id as string} no longer exists`);
    }
    const data: Record<string, unknown> = {};
    if (a.name !== undefined) data.name = a.name;
    if (a.description !== undefined) data.description = a.description;
    if (a.price_in_cents !== undefined) data.priceInCents = Number(a.price_in_cents);
    if (a.image_url !== undefined) data.imageUrl = a.image_url;
    if (a.status !== undefined) {
      data.status = a.status;
      if (a.status === 'ARCHIVED') data.archivedAt = new Date();
      if (a.status === 'ACTIVE') data.archivedAt = null;
    }
    if (a.tags !== undefined) data.tags = a.tags;
    if (a.calories !== undefined) data.calories = Number(a.calories);
    if (a.prep_time_min !== undefined) data.prepTimeMin = Number(a.prep_time_min);
    if (a.tax_rate_percent !== undefined) data.taxRatePercent = Number(a.tax_rate_percent);
    await tx.menuItem.update({ where: { id: item.id }, data });
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `yarn vitest run src/menu/menu-change-set.service.spec.ts`
Expected: PASS (9 tests total).

- [ ] **Step 5: Commit**

```bash
git -C /Users/vkurup/Desktop/courier/courier-api add src/menu/menu-change-set.service.ts src/menu/menu-change-set.service.spec.ts
git -C /Users/vkurup/Desktop/courier/courier-api commit -m "feat(menu): transactional confirm for staged item ops"
```

---

## Task 3: REST surface + module wiring

**Files:**
- Create: `src/menu/menu-change-set.controller.ts`
- Create: `src/menu/menu-change-set.controller.spec.ts`
- Create: `src/menu/menu-change-set.module.ts`
- Modify: `src/mcp/mcp.module.ts`

- [ ] **Step 1: Write the failing test**

Create `src/menu/menu-change-set.controller.spec.ts`. Mirrors the org resolution used everywhere: the request carries `organization` (attached by `AuthGuard`).

```typescript
import { Test } from '@nestjs/testing';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { Request } from 'express';
import { MenuChangeSetController } from './menu-change-set.controller';
import { MenuChangeSetService } from './menu-change-set.service';

const reqFor = (orgId: string) => ({ organization: { id: orgId } }) as unknown as Request;

describe('MenuChangeSetController', () => {
  let controller: MenuChangeSetController;
  let service: {
    getActive: ReturnType<typeof vi.fn>;
    confirm: ReturnType<typeof vi.fn>;
    discard: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    service = { getActive: vi.fn(), confirm: vi.fn(), discard: vi.fn() };
    const moduleRef = await Test.createTestingModule({
      controllers: [MenuChangeSetController],
      providers: [{ provide: MenuChangeSetService, useValue: service }],
    }).compile();
    controller = moduleRef.get(MenuChangeSetController);
  });

  it('GET returns the active change-set for the org', async () => {
    service.getActive.mockResolvedValue({ changeSetId: 'cs_1', organizationId: 'org_1', ops: [], updatedAt: 'x' });
    const out = await controller.getActive(reqFor('org_1'));
    expect(service.getActive).toHaveBeenCalledWith('org_1');
    expect(out).toMatchObject({ changeSetId: 'cs_1' });
  });

  it('POST confirm applies the org change-set', async () => {
    service.confirm.mockResolvedValue({ applied: 2 });
    expect(await controller.confirm(reqFor('org_1'))).toEqual({ applied: 2 });
    expect(service.confirm).toHaveBeenCalledWith('org_1');
  });

  it('POST discard drops the org change-set', async () => {
    await controller.discard(reqFor('org_1'));
    expect(service.discard).toHaveBeenCalledWith('org_1');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `yarn vitest run src/menu/menu-change-set.controller.spec.ts`
Expected: FAIL — cannot find module `./menu-change-set.controller`.

- [ ] **Step 3a: Write the controller**

Create `src/menu/menu-change-set.controller.ts`. Routes resolve to `/v1/menu/change-set*` under the global prefix. `@Roles('org:admin')` matches the coupons controller.

```typescript
import { Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from 'src/auth/roles.decorator';
import { MenuChangeSetService, type MenuChangeSet } from './menu-change-set.service';

@ApiTags('menu')
@Controller('menu/change-set')
@Roles('org:admin')
export class MenuChangeSetController {
  constructor(private readonly service: MenuChangeSetService) {}

  /** The operator's pending, unconfirmed menu changes (or null if none). */
  @Get()
  @ApiOperation({ summary: 'Get the active staged menu change-set' })
  getActive(@Req() req: Request): Promise<MenuChangeSet | null> {
    return this.service.getActive(req.organization!.id);
  }

  /** Apply every staged op in one transaction, then clear the set. */
  @Post('confirm')
  @HttpCode(201)
  @ApiOperation({ summary: 'Confirm and apply the staged menu change-set' })
  confirm(@Req() req: Request): Promise<{ applied: number }> {
    return this.service.confirm(req.organization!.id);
  }

  /** Drop the staged change-set without applying it. */
  @Post('discard')
  @HttpCode(200)
  @ApiOperation({ summary: 'Discard the staged menu change-set' })
  async discard(@Req() req: Request): Promise<{ discarded: true }> {
    await this.service.discard(req.organization!.id);
    return { discarded: true };
  }
}
```

- [ ] **Step 3b: Write the module**

Create `src/menu/menu-change-set.module.ts`. Like `CouponsModule`, it imports only `PrismaModule` — `CACHE_MANAGER` is provided globally by the app's cache module.

```typescript
import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { MenuChangeSetService } from './menu-change-set.service';
import { MenuChangeSetController } from './menu-change-set.controller';

@Module({
  imports: [PrismaModule],
  controllers: [MenuChangeSetController],
  providers: [MenuChangeSetService],
  exports: [MenuChangeSetService],
})
export class MenuChangeSetModule {}
```

- [ ] **Step 3c: Wire it into McpModule**

In `src/mcp/mcp.module.ts`, add the import and list it in `imports` (this both provides `MenuChangeSetService` to `McpService` and registers the controller routes, since the module joins the graph).

Add the import line with the other module imports:

```typescript
import { MenuChangeSetModule } from '../menu/menu-change-set.module';
```

Add `MenuChangeSetModule` to the `imports` array (after `MenuIngestionModule`):

```typescript
  imports: [
    FeedbackModule,
    PrismaModule,
    DispatchModule,
    UploadsModule,
    IngestionModule,
    StorefrontsModule,
    CouponsModule,
    MenuIngestionModule,
    MenuChangeSetModule,
  ],
```

- [ ] **Step 4: Run test to verify it passes**

Run: `yarn vitest run src/menu/menu-change-set.controller.spec.ts`
Expected: PASS (3 tests).

Then confirm the app still compiles and boots its module graph:

Run: `yarn build`
Expected: build succeeds with no TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git -C /Users/vkurup/Desktop/courier/courier-api add src/menu/menu-change-set.controller.ts src/menu/menu-change-set.controller.spec.ts src/menu/menu-change-set.module.ts src/mcp/mcp.module.ts
git -C /Users/vkurup/Desktop/courier/courier-api commit -m "feat(menu): change-set REST endpoints + module wiring"
```

---

## Task 4: Agent staged tools + menu tool set

**Files:**
- Modify: `src/mcp/mcp.service.ts`
- Modify: `src/agent/prompts/menu.prompt.ts`
- Create: `src/mcp/mcp.menu-staging.spec.ts`

- [ ] **Step 1: Write the failing test**

Create `src/mcp/mcp.menu-staging.spec.ts`. It instantiates `McpService` directly with the constructor positional args (unused collaborators are empty stubs — `registerTools()` only stores closures, it does not call collaborators at registration time), runs `onModuleInit()` to register tools, then reaches the private handler map by name to invoke the staged tools.

```typescript
import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpService } from './mcp.service';
import { MENU_AGENT_TOOLS } from '../agent/prompts/menu.prompt';
import type { McpRequestContext } from './mcp.service';

type Handler = (args: Record<string, unknown>, ctx: McpRequestContext) => Promise<CallToolResult>;

const ctx = { organization: { id: 'org_1' } } as unknown as McpRequestContext;

function buildService() {
  const prisma = { menuItem: { findFirst: vi.fn() } };
  const changeSet = { appendOp: vi.fn(async (_org: string, op: unknown) => ({ changeSetId: 'cs_1', ops: [op] })) };
  const stub = {} as never;
  const service = new McpService(
    stub, // feedbackService
    prisma as never,
    stub, // dispatchService
    stub, // uploadsService
    stub, // ingestionService
    stub, // customDomainService
    stub, // storefrontsService
    stub, // couponsService
    stub, // menuIngestionService
    changeSet as never,
  );
  service.onModuleInit();
  const handlers = (service as unknown as { toolHandlers: Map<string, Handler> }).toolHandlers;
  return { service, handlers, prisma, changeSet };
}

describe('menu staging tools', () => {
  let h: ReturnType<typeof buildService>;
  beforeEach(() => {
    h = buildService();
  });

  it('MENU_AGENT_TOOLS exposes the staged tools, not the direct writers', () => {
    expect(MENU_AGENT_TOOLS.has('StageCreateMenuItem')).toBe(true);
    expect(MENU_AGENT_TOOLS.has('StageUpdateMenuItem')).toBe(true);
    expect(MENU_AGENT_TOOLS.has('CreateMenuItem')).toBe(false);
    expect(MENU_AGENT_TOOLS.has('UpdateMenuItem')).toBe(false);
  });

  it('StageCreateMenuItem appends a createItem op with a price-formatted summary', async () => {
    const handler = h.handlers.get('StageCreateMenuItem')!;
    await handler({ name: 'Margherita Pizza', price_in_cents: 1400 }, ctx);
    expect(h.changeSet.appendOp).toHaveBeenCalledWith(
      'org_1',
      expect.objectContaining({ type: 'createItem', summary: 'Add "Margherita Pizza" ($14.00)' }),
    );
  });

  it('StageUpdateMenuItem verifies the item exists (org-scoped) before staging', async () => {
    h.prisma.menuItem.findFirst.mockResolvedValue({ id: 'item_9', name: 'Old Name' });
    const handler = h.handlers.get('StageUpdateMenuItem')!;
    await handler({ item_id: 'item_9', name: 'New Name' }, ctx);
    expect(h.prisma.menuItem.findFirst).toHaveBeenCalledWith({
      where: { id: 'item_9', organizationId: 'org_1' },
    });
    expect(h.changeSet.appendOp).toHaveBeenCalledWith(
      'org_1',
      expect.objectContaining({ type: 'updateItem', summary: 'Update "Old Name"' }),
    );
  });

  it('StageUpdateMenuItem errors (no staging) when the item is missing', async () => {
    h.prisma.menuItem.findFirst.mockResolvedValue(null);
    const handler = h.handlers.get('StageUpdateMenuItem')!;
    const result = await handler({ item_id: 'gone' }, ctx);
    expect(result.isError).toBe(true);
    expect(h.changeSet.appendOp).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `yarn vitest run src/mcp/mcp.menu-staging.spec.ts`
Expected: FAIL — `McpService` constructor takes 9 args / `StageCreateMenuItem` handler is undefined / `MENU_AGENT_TOOLS` still has `CreateMenuItem`.

- [ ] **Step 3a: Inject the service into McpService**

In `src/mcp/mcp.service.ts`, add the import (with the other service imports near the top):

```typescript
import { MenuChangeSetService } from '../menu/menu-change-set.service';
```

Add the constructor parameter as the **last** parameter (keeps positional order matching the test):

```typescript
  constructor(
    private readonly feedbackService: FeedbackService,
    private readonly prisma: PrismaService,
    private readonly dispatchService: DispatchService,
    private readonly uploadsService: UploadsService,
    private readonly ingestionService: IngestionService,
    private readonly customDomainService: CustomDomainService,
    private readonly storefrontsService: StorefrontsService,
    private readonly couponsService: CouponsService,
    private readonly menuIngestionService: MenuIngestionService,
    private readonly menuChangeSetService: MenuChangeSetService,
  ) {}
```

- [ ] **Step 3b: Register the staged tools**

In `src/mcp/mcp.service.ts`, immediately **after** the existing `UpdateMenuItem` registration (which ends at line ~627, before the `AssignItemToCategories` block), add two new registrations:

```typescript
    this.register(
      'StageCreateMenuItem',
      'Stage a NEW menu item as a pending change. It is NOT saved until the operator clicks Confirm. Returns the running change-set. category_ids/modifier_group_ids must reference existing IDs.',
      {
        type: 'object' as const,
        properties: {
          name: { type: 'string', description: 'Item name (e.g., "Margherita Pizza")' },
          description: { type: 'string', description: 'Item description' },
          price_in_cents: { type: 'number', description: 'Price in cents (1299 = $12.99)' },
          image_url: { type: 'string', description: 'Product image URL' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Tags like "vegetarian", "spicy"' },
          calories: { type: 'number', description: 'Calorie count' },
          prep_time_min: { type: 'number', description: 'Estimated prep time in minutes' },
          tax_rate_percent: { type: 'number', description: 'Tax rate (5.0 = 5% GST). Default 0.' },
          category_ids: { type: 'array', items: { type: 'string' }, description: 'Existing category IDs to assign' },
          modifier_group_ids: { type: 'array', items: { type: 'string' }, description: 'Existing modifier group IDs to attach' },
        },
        required: ['name', 'price_in_cents'],
      },
      async (args, ctx) => {
        const priceInCents = Number(args.price_in_cents);
        const summary = `Add "${args.name as string}" ($${(priceInCents / 100).toFixed(2)})`;
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'createItem',
          args,
          summary,
        });
        return this.json(set);
      },
    );

    this.register(
      'StageUpdateMenuItem',
      'Stage an UPDATE to an existing menu item as a pending change. It is NOT saved until the operator clicks Confirm. Returns the running change-set.',
      {
        type: 'object' as const,
        properties: {
          item_id: { type: 'string', description: 'Menu item ID' },
          name: { type: 'string' },
          description: { type: 'string' },
          price_in_cents: { type: 'number' },
          image_url: { type: 'string' },
          status: { type: 'string', enum: ['ACTIVE', 'ARCHIVED', 'OUT_OF_STOCK'] },
          tags: { type: 'array', items: { type: 'string' } },
          calories: { type: 'number' },
          prep_time_min: { type: 'number' },
          tax_rate_percent: { type: 'number' },
        },
        required: ['item_id'],
      },
      async (args, ctx) => {
        const item = await this.prisma.menuItem.findFirst({
          where: { id: args.item_id as string, organizationId: ctx.organization.id },
        });
        if (!item) return this.err('Item not found');
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'updateItem',
          args,
          summary: `Update "${item.name}"`,
        });
        return this.json(set);
      },
    );
```

- [ ] **Step 3c: Swap the tools in the menu agent set + update guidance**

In `src/agent/prompts/menu.prompt.ts`, in the `MENU_AGENT_TOOLS` set, replace the two lines `'CreateMenuItem',` and `'UpdateMenuItem',` with:

```typescript
  'StageCreateMenuItem',
  'StageUpdateMenuItem',
```

Then update the guidance prose so the agent uses the right names and understands the model. Replace the line (≈126):

```
- Never \`CreateMenuItem\` with \`priceInCents: 0\` unless the operator explicitly said the item is free.
```

with:

```
- Never \`StageCreateMenuItem\` with \`price_in_cents: 0\` unless the operator explicitly said the item is free.
- Item changes are STAGED, not saved: \`StageCreateMenuItem\` / \`StageUpdateMenuItem\` add to a pending change-set the operator reviews and Confirms in the dashboard. Tell the user what you staged; never claim an item is live until they confirm.
```

- [ ] **Step 4: Run test to verify it passes**

Run: `yarn vitest run src/mcp/mcp.menu-staging.spec.ts`
Expected: PASS (4 tests).

Then run the whole backend suite to catch regressions:

Run: `yarn vitest run`
Expected: PASS (all suites).

- [ ] **Step 5: Commit**

```bash
git -C /Users/vkurup/Desktop/courier/courier-api add src/mcp/mcp.service.ts src/agent/prompts/menu.prompt.ts src/mcp/mcp.menu-staging.spec.ts
git -C /Users/vkurup/Desktop/courier/courier-api commit -m "feat(menu): agent staging tools + propose-then-confirm menu agent"
```

---

## Manual verification (after Task 4)

With Redis + Postgres running and the API up (`yarn start:dev`), as an org admin token:

1. `POST /v1/agent/chat` (agentType menu) with "Add a Margherita pizza for $14" → agent calls `StageCreateMenuItem`, replies that it staged the item.
2. `GET /v1/menu/change-set` → returns a set with one `createItem` op and summary `Add "Margherita Pizza" ($14.00)`.
3. Confirm the item is NOT yet in `GET /v1/restaurants/public/:id/menu`.
4. `POST /v1/menu/change-set/confirm` → `{ applied: 1 }`; the item now appears in the menu.
5. Re-stage, then `POST /v1/menu/change-set/discard` → `GET /v1/menu/change-set` returns null; nothing was written.

---

## Self-Review

**Spec coverage** (against `courier-web/docs/specs/2026-06-03-unified-command-bar-design.md`, "Staged-changes plumbing"):
- Server-side change-set draft mirroring coupon pattern → Tasks 1-2 (cache-backed, `CACHE_MANAGER`, org-scoped). ✓
- Multi-op accumulation into one Confirm → `appendOp` accumulation (Task 1) + `confirm` applies all in a transaction (Task 2). ✓
- Transactional apply; Discard drops → Task 2 `confirm` ($transaction) + `discard`; endpoints in Task 3. ✓
- Client can read pending state to overlay → `GET /v1/menu/change-set` (Task 3) returns ops with summaries. ✓
- Agent stages instead of writing; nothing commits without explicit click → Task 4 staged tools + `MENU_AGENT_TOOLS` swap; confirm is the only writer. ✓
- Safety lives outside the agent (server-authoritative, org-scoped) → confirm/apply enforce `organizationId`; agent has no direct write tool. ✓
- Longer TTL than coupons (spec "Open questions: expiry UX") → `CHANGESET_TTL_MS = 30 min`. ✓
- Direct controls stay immediate → untouched (reorder/stock tools not converted). ✓
- Deferred scope stated, not silent → noted in Scope section (categories/modifiers/temp-refs). ✓

**Placeholder scan:** No TBD/TODO; every step has complete code and exact commands. ✓

**Type/name consistency:** `MenuChangeSet`, `MenuChangeOp`, `MenuChangeOpType`, `AppendOpInput`, `appendOp`, `getActive`, `discard`, `confirm`, `applyOp` used identically across service, tests, controller, and tools. Tool names `StageCreateMenuItem`/`StageUpdateMenuItem` match between `mcp.service.ts`, `menu.prompt.ts`, and the spec. Cache key prefix `menu-change-set:` matches between impl and Task 1 test. ✓

**Known gap (not silent):** MCP tool handlers are unit-tested by reaching the private `toolHandlers` map (no established handler-test pattern exists in this repo); the end-to-end agent→stage→confirm path is covered by the Manual Verification section, not an automated e2e test. Acceptable for the pilot; an e2e test belongs with the broader agent e2e suite.
