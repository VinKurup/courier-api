# Menu Staged Change-Set 1b-A: Temp-IDs + Category Staging

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. TDD, checkbox steps. Branch: a fresh `command-bar-1b` off `main` in courier-api.

**Goal:** Extend the menu change-set so **category** create/update/delete and item↔category assignment stage too, and introduce **cross-op temp-IDs** so "create a category, then add an item to it" works in one unconfirmed batch.

**Architecture:** Add op types + an optional `tempId` on each op. Staging *create* tools mint a `tmp_…` id (returned to the agent to reference later) and validate temp refs at stage time. On confirm, `applyOp` runs ops in order threading a `tempId → realId` map; every id-ref arg is resolved before its Prisma call. Mirrors the existing item-staging pattern; modifiers are 1b-B; frontend is 1b-C.

**Tech Stack:** NestJS, Prisma 7 (`src/generated/prisma/client`), Vitest 4, Redis cache. yarn.

**Scope:** categories (`createCategory`/`updateCategory`/`deleteCategory`) + `assignItemToCategories` + the temp-ID machinery (used by `createItem` for category refs now; modifier refs in 1b-B). The existing `createItem`/`updateItem` apply gains temp-ref resolution and tempId recording.

---

## File Structure
- **Modify** `src/menu/menu-change-set.service.ts` — op types, `tempId`, `newTempId()`, `unresolvedTempRefs()`, idMap-threaded `applyOp` (existing + 4 category ops).
- **Modify** `src/menu/menu-change-set.service.spec.ts` — temp-ID + category apply tests.
- **Modify** `src/mcp/mcp.service.ts` — staged category tools; `StageCreateMenuItem` mints a tempId.
- **Modify** `src/agent/prompts/menu.prompt.ts` — swap category tools in `MENU_AGENT_TOOLS`; temp-ID guidance.
- **Modify** `src/mcp/mcp.menu-staging.spec.ts` — staged category tool tests + membership.

---

## Task 1: Temp-ID machinery + ref-resolving apply for items

**Files:** Modify `src/menu/menu-change-set.service.ts` + spec.

- [ ] **Step 1: Write the failing tests.** Add to `src/menu/menu-change-set.service.spec.ts` a new describe block (reuses the file's `makeCacheMock`/`makePrismaMock`; wire `$transaction` to call its callback with the prisma mock):

```typescript
describe('MenuChangeSetService — temp-ID machinery', () => {
  let service: MenuChangeSetService;
  let cache: ReturnType<typeof makeCacheMock>;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    cache = makeCacheMock();
    prisma = makePrismaMock();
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

  it('newTempId returns a tmp_-prefixed id', () => {
    expect(service.newTempId()).toMatch(/^tmp_[0-9a-f]+$/);
  });

  it('appendOp persists the tempId on the op', async () => {
    const set = await service.appendOp('org_1', { type: 'createItem', args: { name: 'X', price_in_cents: 1 }, summary: 's', tempId: 'tmp_abc' });
    expect(set.ops[0].tempId).toBe('tmp_abc');
  });

  it('unresolvedTempRefs flags tmp_ ids with no matching create op of the type', async () => {
    const set = await service.appendOp('org_1', { type: 'createItem', args: {}, summary: 's', tempId: 'tmp_item' });
    // a real id and a matching temp id are fine; an unmatched temp id is flagged
    expect(service.unresolvedTempRefs(set, ['real_1', 'tmp_item'], 'createItem')).toEqual([]);
    expect(service.unresolvedTempRefs(set, ['tmp_missing'], 'createItem')).toEqual(['tmp_missing']);
    // matching id but wrong op type is still unresolved
    expect(service.unresolvedTempRefs(set, ['tmp_item'], 'createCategory')).toEqual(['tmp_item']);
  });

  it('confirm resolves a temp item ref across ops (createItem tempId → updateItem item_id)', async () => {
    prisma.menuItem.create.mockResolvedValue({ id: 'item_real' });
    prisma.menuItem.findFirst.mockResolvedValue({ id: 'item_real', name: 'X' });
    prisma.menuItem.update.mockResolvedValue({ id: 'item_real' });
    await service.appendOp('org_1', { type: 'createItem', args: { name: 'X', price_in_cents: 100 }, summary: 's', tempId: 'tmp_x' });
    await service.appendOp('org_1', { type: 'updateItem', args: { item_id: 'tmp_x', price_in_cents: 200 }, summary: 's' });

    await service.confirm('org_1');

    // updateItem looked up the RESOLVED real id, not the temp id
    expect(prisma.menuItem.findFirst).toHaveBeenCalledWith({ where: { id: 'item_real', organizationId: 'org_1' } });
    expect(prisma.menuItem.update).toHaveBeenCalledWith({ where: { id: 'item_real' }, data: { priceInCents: 200 } });
  });
});
```

- [ ] **Step 2: Run → FAIL** (`yarn vitest run src/menu/menu-change-set.service.spec.ts`): `newTempId`/`unresolvedTempRefs` undefined; temp ref not resolved.

- [ ] **Step 3: Implement.** In `src/menu/menu-change-set.service.ts`:

(a) Extend the op-type union and add `tempId` to the op + input:
```typescript
export type MenuChangeOpType =
  | 'createItem'
  | 'updateItem'
  | 'createCategory'
  | 'updateCategory'
  | 'deleteCategory'
  | 'assignItemToCategories';

export interface MenuChangeOp {
  opId: string;
  type: MenuChangeOpType;
  args: Record<string, unknown>;
  summary: string;
  /** For create ops: the temp id later ops reference; resolved to a real id on confirm. */
  tempId?: string;
}

export interface AppendOpInput {
  type: MenuChangeOpType;
  args: Record<string, unknown>;
  summary: string;
  tempId?: string;
}
```

(b) In `appendOp`, persist `tempId`:
```typescript
    set.ops.push({
      opId: this.generateId(),
      type: input.type,
      args: input.args,
      summary: input.summary,
      tempId: input.tempId,
    });
```

(c) Add the import for availability validation (used by category ops in Task 2) and `validateAvailabilityWindow` lives at `./menu-availability`:
```typescript
import { validateAvailabilityWindow } from './menu-availability';
```

(d) Add public helpers + resolver:
```typescript
  /** Mint a temp id a staging create-tool returns for later ops to reference. */
  newTempId(): string {
    return 'tmp_' + randomBytes(6).toString('hex');
  }

  /** The tmp_ ids in `ids` that don't correspond to a staged create op of `type`. */
  unresolvedTempRefs(set: MenuChangeSet | null, ids: string[], type: MenuChangeOpType): string[] {
    return ids.filter(
      (id) => id.startsWith('tmp_') && !(set?.ops.some((o) => o.tempId === id && o.type === type) ?? false),
    );
  }

  private resolveId(idMap: Map<string, string>, id: string): string {
    return idMap.get(id) ?? id;
  }
```

(e) Thread an `idMap` through confirm/applyOp and resolve refs + record tempIds for the existing ops:
```typescript
  async confirm(organizationId: string): Promise<{ applied: number }> {
    const set = await this.getActive(organizationId);
    if (!set || set.ops.length === 0) {
      throw new UnprocessableEntityException('No pending menu changes to confirm');
    }
    await this.prisma.$transaction(async (tx) => {
      const idMap = new Map<string, string>();
      for (const op of set.ops) {
        await this.applyOp(tx, organizationId, op, idMap);
      }
    });
    await this.cache.del(this.key(organizationId));
    return { applied: set.ops.length };
  }

  private async applyOp(
    tx: Prisma.TransactionClient,
    organizationId: string,
    op: MenuChangeOp,
    idMap: Map<string, string>,
  ): Promise<void> {
    const a = op.args;
    if (op.type === 'createItem') {
      const categoryIds = ((a.category_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      const modifierGroupIds = ((a.modifier_group_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      const created = await tx.menuItem.create({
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
      if (op.tempId) idMap.set(op.tempId, created.id);
      return;
    }
    if (op.type === 'updateItem') {
      const itemId = this.resolveId(idMap, a.item_id as string);
      const item = await tx.menuItem.findFirst({ where: { id: itemId, organizationId } });
      if (!item) throw new NotFoundException(`Item ${itemId} no longer exists`);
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
      await tx.menuItem.update({ where: { id: item.id }, data });
      return;
    }
    throw new Error(`Unhandled menu change op type: ${(op as MenuChangeOp).type}`);
  }
```
(The 4 category branches are added in Task 2, before the final `throw`.)

- [ ] **Step 4: Run → PASS** (`yarn vitest run src/menu/menu-change-set.service.spec.ts`) — existing tests + 4 new.
- [ ] **Step 5: Commit** `git -C /Users/vkurup/Desktop/courier/courier-api commit -am "feat(menu): temp-ID machinery + ref-resolving apply for items"`

---

## Task 2: Category apply ops

**Files:** Modify `src/menu/menu-change-set.service.ts` + spec.

- [ ] **Step 1: Write the failing tests.** Add to the spec (new describe block, same beforeEach pattern with `$transaction` wired). Extend `makePrismaMock` so it includes `menuCategory: { create, findFirst, update, delete }`, `menuCategoryItem: { deleteMany, create }`, and `restaurant: { findFirst }` (add these to the shared `makePrismaMock` at the top of the file):

```typescript
describe('MenuChangeSetService — category ops', () => {
  let service: MenuChangeSetService;
  let cache: ReturnType<typeof makeCacheMock>;
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(async () => {
    cache = makeCacheMock();
    prisma = makePrismaMock();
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

  it('createCategory verifies the restaurant belongs to the org and records its tempId', async () => {
    prisma.restaurant.findFirst.mockResolvedValue({ id: 'rest_1' });
    prisma.menuCategory.create.mockResolvedValue({ id: 'cat_real' });
    await service.appendOp('org_1', { type: 'createCategory', args: { restaurant_id: 'rest_1', name: 'Specials' }, summary: 's', tempId: 'tmp_cat' });
    await service.confirm('org_1');
    expect(prisma.restaurant.findFirst).toHaveBeenCalledWith({ where: { id: 'rest_1', organizationId: 'org_1' } });
    expect(prisma.menuCategory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ restaurantId: 'rest_1', name: 'Specials' }),
    });
  });

  it('cross-op: createCategory(tmp) then createItem referencing the temp category', async () => {
    prisma.restaurant.findFirst.mockResolvedValue({ id: 'rest_1' });
    prisma.menuCategory.create.mockResolvedValue({ id: 'cat_real' });
    prisma.menuItem.create.mockResolvedValue({ id: 'item_real' });
    await service.appendOp('org_1', { type: 'createCategory', args: { restaurant_id: 'rest_1', name: 'Pizzas' }, summary: 's', tempId: 'tmp_cat' });
    await service.appendOp('org_1', { type: 'createItem', args: { name: 'Margherita', price_in_cents: 1400, category_ids: ['tmp_cat'] }, summary: 's', tempId: 'tmp_item' });

    await service.confirm('org_1');

    expect(prisma.menuItem.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        categories: { create: [{ categoryId: 'cat_real', sortOrder: 0 }] },
      }),
    });
  });

  it('updateCategory resolves a temp ref and is org-scoped', async () => {
    prisma.restaurant.findFirst.mockResolvedValue({ id: 'rest_1' });
    prisma.menuCategory.create.mockResolvedValue({ id: 'cat_real' });
    prisma.menuCategory.findFirst.mockResolvedValue({ id: 'cat_real', name: 'Old' });
    prisma.menuCategory.update.mockResolvedValue({ id: 'cat_real', name: 'New' });
    await service.appendOp('org_1', { type: 'createCategory', args: { restaurant_id: 'rest_1', name: 'Old' }, summary: 's', tempId: 'tmp_cat' });
    await service.appendOp('org_1', { type: 'updateCategory', args: { category_id: 'tmp_cat', name: 'New' }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.menuCategory.findFirst).toHaveBeenCalledWith({ where: { id: 'cat_real', restaurant: { organizationId: 'org_1' } } });
    expect(prisma.menuCategory.update).toHaveBeenCalledWith({ where: { id: 'cat_real' }, data: { name: 'New' } });
  });

  it('deleteCategory is org-scoped', async () => {
    prisma.menuCategory.findFirst.mockResolvedValue({ id: 'cat_x', name: 'Gone' });
    prisma.menuCategory.delete.mockResolvedValue({ id: 'cat_x' });
    await service.appendOp('org_1', { type: 'deleteCategory', args: { category_id: 'cat_x' }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.menuCategory.delete).toHaveBeenCalledWith({ where: { id: 'cat_x' } });
  });

  it('assignItemToCategories replaces links, resolving temp refs', async () => {
    prisma.menuItem.findFirst.mockResolvedValue({ id: 'item_x', name: 'Pie' });
    prisma.menuCategoryItem.deleteMany.mockResolvedValue({ count: 0 });
    prisma.menuCategoryItem.create.mockResolvedValue({});
    await service.appendOp('org_1', { type: 'assignItemToCategories', args: { item_id: 'item_x', category_ids: ['cat_a', 'cat_b'] }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.menuCategoryItem.deleteMany).toHaveBeenCalledWith({ where: { itemId: 'item_x' } });
    expect(prisma.menuCategoryItem.create).toHaveBeenCalledWith({ data: { categoryId: 'cat_a', itemId: 'item_x', sortOrder: 0 } });
    expect(prisma.menuCategoryItem.create).toHaveBeenCalledWith({ data: { categoryId: 'cat_b', itemId: 'item_x', sortOrder: 1 } });
  });
});
```

Also update the shared `makePrismaMock` at the top of the file to include the new models:
```typescript
function makePrismaMock() {
  return {
    menuItem: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    menuCategory: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn(), delete: vi.fn() },
    menuCategoryItem: { deleteMany: vi.fn(), create: vi.fn() },
    restaurant: { findFirst: vi.fn() },
    $transaction: vi.fn(),
  };
}
```

- [ ] **Step 2: Run → FAIL**: category op types hit the `Unhandled op type` throw.

- [ ] **Step 3: Implement.** In `applyOp`, add these four branches **before** the final `throw`:

```typescript
    if (op.type === 'createCategory') {
      const restaurantId = a.restaurant_id as string;
      const restaurant = await tx.restaurant.findFirst({ where: { id: restaurantId, organizationId } });
      if (!restaurant) throw new NotFoundException(`Restaurant ${restaurantId} not found`);
      const window = validateAvailabilityWindow(
        a.available_from as string | null | undefined,
        a.available_to as string | null | undefined,
      );
      const created = await tx.menuCategory.create({
        data: {
          restaurantId,
          name: a.name as string,
          description: (a.description as string) ?? null,
          sortOrder: Number(a.sort_order) || 0,
          imageUrl: (a.image_url as string) ?? null,
          isOrderable: a.is_orderable === undefined ? true : (a.is_orderable as boolean),
          availableFrom: window.availableFrom,
          availableTo: window.availableTo,
        },
      });
      if (op.tempId) idMap.set(op.tempId, created.id);
      return;
    }
    if (op.type === 'updateCategory') {
      const categoryId = this.resolveId(idMap, a.category_id as string);
      const category = await tx.menuCategory.findFirst({
        where: { id: categoryId, restaurant: { organizationId } },
      });
      if (!category) throw new NotFoundException(`Category ${categoryId} no longer exists`);
      const data: Record<string, unknown> = {};
      if (a.name !== undefined) data.name = a.name;
      if (a.description !== undefined) data.description = a.description;
      if (a.sort_order !== undefined) data.sortOrder = Number(a.sort_order);
      if (a.image_url !== undefined) data.imageUrl = a.image_url;
      if (a.is_active !== undefined) data.isActive = a.is_active;
      if (a.is_orderable !== undefined) data.isOrderable = a.is_orderable;
      if (a.available_from !== undefined || a.available_to !== undefined) {
        const window = validateAvailabilityWindow(
          a.available_from as string | null | undefined,
          a.available_to as string | null | undefined,
        );
        data.availableFrom = window.availableFrom;
        data.availableTo = window.availableTo;
      }
      await tx.menuCategory.update({ where: { id: category.id }, data });
      return;
    }
    if (op.type === 'deleteCategory') {
      const categoryId = this.resolveId(idMap, a.category_id as string);
      const category = await tx.menuCategory.findFirst({
        where: { id: categoryId, restaurant: { organizationId } },
      });
      if (!category) throw new NotFoundException(`Category ${categoryId} no longer exists`);
      await tx.menuCategory.delete({ where: { id: category.id } });
      return;
    }
    if (op.type === 'assignItemToCategories') {
      const itemId = this.resolveId(idMap, a.item_id as string);
      const categoryIds = ((a.category_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      const item = await tx.menuItem.findFirst({ where: { id: itemId, organizationId } });
      if (!item) throw new NotFoundException(`Item ${itemId} no longer exists`);
      await tx.menuCategoryItem.deleteMany({ where: { itemId: item.id } });
      for (let i = 0; i < categoryIds.length; i++) {
        await tx.menuCategoryItem.create({ data: { categoryId: categoryIds[i], itemId: item.id, sortOrder: i } });
      }
      return;
    }
```

- [ ] **Step 4: Run → PASS** (all service tests). **Step 5: Commit** `feat(menu): stage category create/update/delete + assignItemToCategories with temp-ID resolution`

---

## Task 3: Staged category tools + agent wiring

**Files:** Modify `src/mcp/mcp.service.ts`, `src/agent/prompts/menu.prompt.ts`, `src/mcp/mcp.menu-staging.spec.ts`.

- [ ] **Step 1: Write failing tests.** In `src/mcp/mcp.menu-staging.spec.ts`, extend the `changeSet` stub in `buildService()` to also stub `newTempId` and `unresolvedTempRefs`, and add `menuCategory`/`menuItem` to the prisma stub:
```typescript
  const prisma = { menuItem: { findFirst: vi.fn() }, menuCategory: { findFirst: vi.fn() } };
  const changeSet = {
    appendOp: vi.fn(async (_org: string, op: unknown) => ({ changeSetId: 'cs_1', ops: [op] })),
    newTempId: vi.fn(() => 'tmp_new'),
    getActive: vi.fn(async () => ({ ops: [] })),
    unresolvedTempRefs: vi.fn(() => []),
  };
```
Add tests:
```typescript
  it('MENU_AGENT_TOOLS exposes staged category tools, not direct writers', () => {
    expect(MENU_AGENT_TOOLS.has('StageCreateMenuCategory')).toBe(true);
    expect(MENU_AGENT_TOOLS.has('StageUpdateMenuCategory')).toBe(true);
    expect(MENU_AGENT_TOOLS.has('StageDeleteMenuCategory')).toBe(true);
    expect(MENU_AGENT_TOOLS.has('StageAssignItemToCategories')).toBe(true);
    expect(MENU_AGENT_TOOLS.has('CreateMenuCategory')).toBe(false);
    expect(MENU_AGENT_TOOLS.has('UpdateMenuCategory')).toBe(false);
    expect(MENU_AGENT_TOOLS.has('DeleteMenuCategory')).toBe(false);
    expect(MENU_AGENT_TOOLS.has('AssignItemToCategories')).toBe(false);
  });

  it('StageCreateMenuCategory mints a tempId and stages a createCategory op', async () => {
    h.prisma.restaurant = { findFirst: vi.fn().mockResolvedValue({ id: 'rest_1' }) };
    const handler = h.handlers.get('StageCreateMenuCategory')!;
    const res = await handler({ restaurant_id: 'rest_1', name: 'Specials' }, ctx);
    expect(h.changeSet.appendOp).toHaveBeenCalledWith('org_1', expect.objectContaining({ type: 'createCategory', tempId: 'tmp_new' }));
    expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({ tempId: 'tmp_new' });
  });

  it('StageCreateMenuItem now mints a tempId', async () => {
    const handler = h.handlers.get('StageCreateMenuItem')!;
    await handler({ name: 'X', price_in_cents: 100 }, ctx);
    expect(h.changeSet.appendOp).toHaveBeenCalledWith('org_1', expect.objectContaining({ type: 'createItem', tempId: 'tmp_new' }));
  });

  it('StageAssignItemToCategories rejects unknown temp category refs', async () => {
    h.changeSet.unresolvedTempRefs.mockReturnValue(['tmp_missing']);
    h.prisma.menuItem.findFirst.mockResolvedValue({ id: 'item_1', name: 'X' });
    const handler = h.handlers.get('StageAssignItemToCategories')!;
    const res = await handler({ item_id: 'item_1', category_ids: ['tmp_missing'] }, ctx);
    expect(res.isError).toBe(true);
    expect(h.changeSet.appendOp).not.toHaveBeenCalled();
  });
```
(Also add `restaurant: { findFirst: vi.fn() }` to the prisma stub in `buildService` so the category tool's verify lookup works; ensure `buildService` passes the new `changeSet`/`prisma` stubs to `new McpService(...)`.)

- [ ] **Step 2: Run → FAIL.**

- [ ] **Step 3a: Update `StageCreateMenuItem` to mint a tempId** (in `src/mcp/mcp.service.ts`). Change its handler to mint and return the temp id:
```typescript
      async (args, ctx) => {
        const priceInCents = Number(args.price_in_cents);
        const summary = `Add "${args.name as string}" ($${(priceInCents / 100).toFixed(2)})`;
        const tempId = this.menuChangeSetService.newTempId();
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'createItem',
          args,
          summary,
          tempId,
        });
        return this.json({ tempId, set });
      },
```
And append to its description: ` Returns a tempId you can pass to later staged tools (e.g. category_ids on another item, or StageAssignItemToCategories).`

- [ ] **Step 3b: Register four staged category tools** after the `StageUpdateMenuItem` block. Mirror the documented direct tools `CreateMenuCategory`/`UpdateMenuCategory`/`DeleteMenuCategory`/`AssignItemToCategories` (same input schemas) but as staged ops. Use these exact handlers (schemas: copy each direct tool's `properties`/`required` verbatim):

`StageCreateMenuCategory` — schema = CreateMenuCategory's; handler:
```typescript
      async (args, ctx) => {
        const restaurant = await this.prisma.restaurant.findFirst({
          where: { id: args.restaurant_id as string, organizationId: ctx.organization.id },
        });
        if (!restaurant) return this.err('Restaurant not found');
        try {
          validateAvailabilityWindow(args.available_from as string | null | undefined, args.available_to as string | null | undefined);
        } catch (err) {
          return this.err((err as Error).message);
        }
        const tempId = this.menuChangeSetService.newTempId();
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'createCategory',
          args,
          summary: `Add category "${args.name as string}"`,
          tempId,
        });
        return this.json({ tempId, set });
      },
```
Description: `Stage a NEW menu category as a pending change (not saved until Confirm). Returns a tempId you can pass as a category_id to staged item tools.`

`StageUpdateMenuCategory` — schema = UpdateMenuCategory's; handler validates the category exists (real ids only; temp ids are accepted without lookup since the category isn't created yet) for the summary, then stages:
```typescript
      async (args, ctx) => {
        const categoryId = args.category_id as string;
        let name = categoryId;
        if (!categoryId.startsWith('tmp_')) {
          const category = await this.prisma.menuCategory.findFirst({
            where: { id: categoryId, restaurant: { organizationId: ctx.organization.id } },
          });
          if (!category) return this.err('Category not found');
          name = category.name;
        }
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'updateCategory',
          args,
          summary: `Update category "${name}"`,
        });
        return this.json(set);
      },
```
Description: `Stage an UPDATE to a category (not saved until Confirm). category_id may be a real id or a tempId from StageCreateMenuCategory.`

`StageDeleteMenuCategory` — schema = DeleteMenuCategory's; handler mirrors update's real/temp handling and stages `deleteCategory`, summary `Delete category "<name|id>"`.

`StageAssignItemToCategories` — schema = AssignItemToCategories's; handler:
```typescript
      async (args, ctx) => {
        const itemId = args.item_id as string;
        const categoryIds = (args.category_ids as string[]) ?? [];
        const active = await this.menuChangeSetService.getActive(ctx.organization.id);
        const badCats = this.menuChangeSetService.unresolvedTempRefs(active, categoryIds, 'createCategory');
        if (badCats.length) return this.err(`Unknown staged category ref(s): ${badCats.join(', ')}. Stage the category first.`);
        let name = itemId;
        if (!itemId.startsWith('tmp_')) {
          const item = await this.prisma.menuItem.findFirst({ where: { id: itemId, organizationId: ctx.organization.id } });
          if (!item) return this.err('Item not found');
          name = item.name;
        } else if (this.menuChangeSetService.unresolvedTempRefs(active, [itemId], 'createItem').length) {
          return this.err(`Unknown staged item ref: ${itemId}. Stage the item first.`);
        }
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'assignItemToCategories',
          args,
          summary: `Assign "${name}" to ${categoryIds.length} categor${categoryIds.length === 1 ? 'y' : 'ies'}`,
        });
        return this.json(set);
      },
```

- [ ] **Step 3c: Swap `MENU_AGENT_TOOLS`** in `src/agent/prompts/menu.prompt.ts`: replace `'CreateMenuCategory'`, `'UpdateMenuCategory'`, `'DeleteMenuCategory'`, `'AssignItemToCategories'` with `'StageCreateMenuCategory'`, `'StageUpdateMenuCategory'`, `'StageDeleteMenuCategory'`, `'StageAssignItemToCategories'`.

- [ ] **Step 3d: Update the prompt prose.** In `src/agent/prompts/menu.prompt.ts`: (1) in the Tools list (lines ~57-79), rename the Categories tools to the staged names; (2) in the confirm-before-write rule list (~25-33), swap the names; (3) add a temp-ID rule near the staging rules (~122-131):
```
- Building related things in one batch: staged CREATE tools (StageCreateMenuCategory, StageCreateMenuItem) return a `tempId`. To put a new item in a new category in the same batch, pass that tempId as the category_id — e.g. StageCreateMenuCategory → get tempId → StageCreateMenuItem({ ..., category_ids: [tempId] }). Temp ids resolve to real ids when the operator Confirms.
```
(4) update any example patterns (~107-120) that used `CreateMenuCategory`/`AssignItemToCategories` to the staged names + show a tempId example.

- [ ] **Step 4: Run → PASS**: `yarn vitest run src/mcp/mcp.menu-staging.spec.ts` and the full `yarn vitest run`; then `yarn build`.
- [ ] **Step 5: Commit** `feat(menu): staged category tools + temp-ID agent wiring`

---

## Self-Review
- Cross-op temp-IDs: createCategory/createItem mint tempIds (Tasks 1,2,3); applyOp threads idMap and resolves refs; the marquee test (createCategory→createItem) is in Task 2. ✓
- Category create/update/delete + assignItemToCategories all stage (Task 2 apply + Task 3 tools). ✓
- Stage-time validation of temp refs via `unresolvedTempRefs` (Task 3). ✓
- Server-authoritative scoping preserved at apply (restaurant org-verify, category `restaurant.organizationId`, item `organizationId`). ✓
- Direct tools removed from `MENU_AGENT_TOOLS`, still registered for other clients. ✓
- Deferred to 1b-B (stated): modifier group/modifier staged ops + temp refs for groups; 1b-C: frontend overlay/render for pending categories.
