# Context-Efficient Agent Read Tools

> **For agentic workers:** superpowers:subagent-driven-development. TDD, checkbox steps. Branch: `command-bar-1b` (builds on the ListMenuItems truncation fix already there).

**Goal:** Cut the tokens the agent spends on menu reads. List tools return **lightweight rows** (no deep modifier/line-item nesting); new **detail-on-demand** tools return full nesting for a single record. This shrinks the per-turn context (results are re-sent across the 20-message window, and `ListMenuItems`/`ListOrders` are kept in full via `KEEP_ALL_INSTANCES`).

**Architecture:** Use Prisma `select` (not deep `include`) for list tools → flatten to compact JSON + keep the `{ …, count, truncated }` envelope. Add `GetMenuItem(item_id)` and `GetModifierGroup(modifier_group_id)` (full detail). `GetOrder` already exists. Wire new tools into the agent sets + prompts so the agent does list → detail.

**Scope:** `ListMenuItems`, `ListModifierGroups`, `ListOrders` (slim), + `GetMenuItem`, `GetModifierGroup` (new). All in `src/mcp/mcp.service.ts`. Agent sets + prompts updated. `ListOrders` is currently unreachable by any agent — slim it for hygiene but it's not an active win.

---

## Task 1: Slim ListMenuItems + add GetMenuItem

**Files:** `src/mcp/mcp.service.ts`, `src/mcp/mcp.list-menu-items.spec.ts`, `src/agent/prompts/menu.prompt.ts`, `src/agent/prompts/storefront.prompt.ts`.

- [ ] **Step 1: Update tests** in `src/mcp/mcp.list-menu-items.spec.ts`. Keep the existing truncation/name_contains tests, and add assertions that the list is now SLIM (uses `select`, flattens categories/modifierGroups to `{id,name}`, no nested modifiers) and that `GetMenuItem` returns full detail. Add to the prisma stub `menuItem.findFirst: vi.fn()`. New tests:
```typescript
  it('ListMenuItems returns slim rows (select, flattened category/group names, no nested modifiers)', async () => {
    h.prisma.menuItem.findMany.mockResolvedValue([
      { id: 'i1', name: 'Pho', priceInCents: 1500, status: 'ACTIVE', tags: [],
        categories: [{ category: { id: 'c1', name: 'Soups' } }],
        modifierGroups: [{ group: { id: 'g1', name: 'Size' } }] },
    ]);
    const res = await h.handlers.get('ListMenuItems')!({}, ctx);
    const findArg = h.prisma.menuItem.findMany.mock.calls[0][0] as { select?: unknown; include?: unknown };
    expect(findArg.select).toBeDefined();
    expect(findArg.include).toBeUndefined();
    const p = JSON.parse((res.content[0] as { text: string }).text) as { items: Array<Record<string, unknown>> };
    expect(p.items[0]).toMatchObject({ id: 'i1', name: 'Pho', priceInCents: 1500, categories: [{ id: 'c1', name: 'Soups' }], modifierGroups: [{ id: 'g1', name: 'Size' }] });
  });

  it('GetMenuItem returns one item with full modifier detail, org-scoped', async () => {
    h.prisma.menuItem.findFirst.mockResolvedValue({ id: 'i1', name: 'Pho', modifierGroups: [] });
    const res = await h.handlers.get('GetMenuItem')!({ item_id: 'i1' }, ctx);
    expect(h.prisma.menuItem.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'i1', organizationId: 'org_1' },
    }));
    expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({ id: 'i1' });
  });

  it('GetMenuItem errors when the item is missing', async () => {
    h.prisma.menuItem.findFirst.mockResolvedValue(null);
    const res = await h.handlers.get('GetMenuItem')!({ item_id: 'gone' }, ctx);
    expect(res.isError).toBe(true);
  });
```

- [ ] **Step 2: Run → FAIL.**

- [ ] **Step 3a: Slim ListMenuItems.** Replace the `findMany` include + return in the ListMenuItems handler with a `select` projection + flatten:
```typescript
        const take = Number(args.limit) || 200;
        const rows = await this.prisma.menuItem.findMany({
          where,
          select: {
            id: true,
            name: true,
            priceInCents: true,
            status: true,
            tags: true,
            categories: { select: { category: { select: { id: true, name: true } } } },
            modifierGroups: { select: { group: { select: { id: true, name: true } } } },
          },
          orderBy: { name: 'asc' },
          take: take + 1,
        });
        const truncated = rows.length > take;
        const items = (truncated ? rows.slice(0, take) : rows).map((r) => ({
          id: r.id,
          name: r.name,
          priceInCents: r.priceInCents,
          status: r.status,
          tags: r.tags,
          categories: r.categories.map((c) => c.category),
          modifierGroups: r.modifierGroups.map((m) => m.group),
        }));
        return this.json({ items, count: items.length, truncated });
```
Update the tool description to add: ` Rows are a summary (no descriptions/images/modifier details) — call GetMenuItem(item_id) for an item's full detail.`

- [ ] **Step 3b: Add GetMenuItem** right after the ListMenuItems registration:
```typescript
    this.register(
      'GetMenuItem',
      'Get one menu item with full detail: description, image, tags, the categories it belongs to, and all its modifier groups + modifiers. Use after ListMenuItems when you need an item\'s modifiers or full fields.',
      {
        type: 'object' as const,
        properties: { item_id: { type: 'string', description: 'Menu item ID' } },
        required: ['item_id'],
      },
      async (args, ctx) => {
        const item = await this.prisma.menuItem.findFirst({
          where: { id: args.item_id as string, organizationId: ctx.organization.id },
          include: {
            categories: { include: { category: { select: { id: true, name: true } } } },
            modifierGroups: { include: { group: { include: { modifiers: { orderBy: { sortOrder: 'asc' } } } } } },
          },
        });
        if (!item) return this.err('Item not found');
        return this.json(item);
      },
    );
```

- [ ] **Step 3c: Wire into agent sets.** In `src/agent/prompts/menu.prompt.ts` `MENU_AGENT_TOOLS`, add `'GetMenuItem'` (right after `'ListMenuItems'`). In `src/agent/prompts/storefront.prompt.ts` `STOREFRONT_AGENT_TOOLS`, add `'GetMenuItem'` after `'ListMenuItems'`.

- [ ] **Step 3d: Prompt guidance.** In `menu.prompt.ts`, add a rule: `- ListMenuItems returns summaries (name, price, category & modifier-group names). To see an item's modifiers or full fields, call GetMenuItem({ item_id }).` In `storefront.prompt.ts` near its ListMenuItems mentions, add: `Call GetMenuItem(item_id) if you need an item's full detail.`

- [ ] **Step 4: Run → PASS** (`yarn vitest run src/mcp/mcp.list-menu-items.spec.ts`); full `yarn vitest run`; `yarn build`.
- [ ] **Step 5: Commit** `perf(menu): slim ListMenuItems rows + add GetMenuItem detail tool`

---

## Task 2: Slim ListModifierGroups + add GetModifierGroup

**Files:** `src/mcp/mcp.service.ts`, new `src/mcp/mcp.modifier-groups.spec.ts`, `src/agent/prompts/menu.prompt.ts`.

- [ ] **Step 1: Failing tests** in a new `src/mcp/mcp.modifier-groups.spec.ts` (mirror the buildService pattern from `mcp.list-menu-items.spec.ts`; prisma stub needs `modifierGroup: { findMany: vi.fn(), findFirst: vi.fn() }`):
```typescript
  it('ListModifierGroups returns slim rows with modifierCount, no nested modifiers', async () => {
    h.prisma.modifierGroup.findMany.mockResolvedValue([
      { id: 'g1', name: 'Size', description: null, minSelections: 1, maxSelections: 1, _count: { modifiers: 3 } },
    ]);
    const res = await h.handlers.get('ListModifierGroups')!({}, ctx);
    const findArg = h.prisma.modifierGroup.findMany.mock.calls[0][0] as { select?: unknown; include?: unknown };
    expect(findArg.select).toBeDefined();
    expect(findArg.include).toBeUndefined();
    const p = JSON.parse((res.content[0] as { text: string }).text) as { groups: Array<Record<string, unknown>>; truncated: boolean };
    expect(p.groups[0]).toMatchObject({ id: 'g1', name: 'Size', minSelections: 1, maxSelections: 1, modifierCount: 3 });
    expect(p.groups[0]).not.toHaveProperty('modifiers');
  });

  it('GetModifierGroup returns one group with all modifiers, org-scoped', async () => {
    h.prisma.modifierGroup.findFirst.mockResolvedValue({ id: 'g1', name: 'Size', modifiers: [{ id: 'm1', name: 'L' }] });
    const res = await h.handlers.get('GetModifierGroup')!({ modifier_group_id: 'g1' }, ctx);
    expect(h.prisma.modifierGroup.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'g1', organizationId: 'org_1' },
    }));
    expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({ id: 'g1', modifiers: [{ id: 'm1', name: 'L' }] });
  });
```

- [ ] **Step 2: Run → FAIL.**

- [ ] **Step 3a: Slim ListModifierGroups.** Replace its handler:
```typescript
      async (args, ctx) => {
        const take = Number(args.limit) || 200;
        const rows = await this.prisma.modifierGroup.findMany({
          where: { organizationId: ctx.organization.id },
          select: {
            id: true,
            name: true,
            description: true,
            minSelections: true,
            maxSelections: true,
            _count: { select: { modifiers: true } },
          },
          orderBy: { name: 'asc' },
          take: take + 1,
        });
        const truncated = rows.length > take;
        const groups = (truncated ? rows.slice(0, take) : rows).map((g) => ({
          id: g.id,
          name: g.name,
          description: g.description,
          minSelections: g.minSelections,
          maxSelections: g.maxSelections,
          modifierCount: g._count.modifiers,
        }));
        return this.json({ groups, count: groups.length, truncated });
      },
```
Add a `limit` property to its inputSchema (`{ type: 'number', description: 'Max groups to return (default 200)' }`). Update description: `List modifier groups (summary: name, selection rules, modifier count). Call GetModifierGroup(modifier_group_id) for the full modifier list.`

- [ ] **Step 3b: Add GetModifierGroup** after it:
```typescript
    this.register(
      'GetModifierGroup',
      'Get one modifier group with all its modifiers (name, price, default/availability).',
      {
        type: 'object' as const,
        properties: { modifier_group_id: { type: 'string', description: 'Modifier group ID' } },
        required: ['modifier_group_id'],
      },
      async (args, ctx) => {
        const group = await this.prisma.modifierGroup.findFirst({
          where: { id: args.modifier_group_id as string, organizationId: ctx.organization.id },
          include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
        });
        if (!group) return this.err('Modifier group not found');
        return this.json(group);
      },
    );
```

- [ ] **Step 3c:** Add `'GetModifierGroup'` to `MENU_AGENT_TOOLS` (after `'ListModifierGroups'`). Add a prompt rule in menu.prompt.ts: `- ListModifierGroups returns summaries (selection rules + modifier count). Call GetModifierGroup({ modifier_group_id }) to see the actual modifiers.`

- [ ] **Step 4: Run → PASS**; full suite; build. **Step 5: Commit** `perf(menu): slim ListModifierGroups + add GetModifierGroup detail tool`

---

## Task 3: Slim ListOrders (+ truncated flag)

**Files:** `src/mcp/mcp.service.ts`, new `src/mcp/mcp.list-orders.spec.ts`.

Note: `ListOrders` is in no agent set today (unreachable) and `GetOrder` already exists for detail. This is hygiene + fixing the silent cap for when it's wired up.

- [ ] **Step 1: Failing tests** (`src/mcp/mcp.list-orders.spec.ts`, buildService pattern; prisma stub `order: { findMany: vi.fn() }`, `restaurant: { findFirst: vi.fn() }`; note ListOrders calls `verifyRestaurant` so stub `restaurant.findFirst` to return a restaurant):
```typescript
  it('ListOrders returns slim rows (no nested items/modifiers) with a truncated flag', async () => {
    h.prisma.restaurant.findFirst.mockResolvedValue({ id: 'r1' });
    h.prisma.order.findMany.mockResolvedValue([
      { id: 'o1', orderNumber: 5, status: 'PENDING', type: 'DELIVERY', totalInCents: 2000, customerName: 'A', createdAt: 't', _count: { items: 3 } },
    ]);
    const res = await h.handlers.get('ListOrders')!({ restaurant_id: 'r1' }, ctx);
    const findArg = h.prisma.order.findMany.mock.calls[0][0] as { select?: unknown; include?: unknown; take: number };
    expect(findArg.select).toBeDefined();
    expect(findArg.include).toBeUndefined();
    expect(findArg.take).toBeGreaterThanOrEqual(51); // 50 default + 1
    const p = JSON.parse((res.content[0] as { text: string }).text) as { orders: Array<Record<string, unknown>>; truncated: boolean };
    expect(p.orders[0]).toMatchObject({ id: 'o1', orderNumber: 5, status: 'PENDING', totalInCents: 2000, itemCount: 3 });
    expect(p.orders[0]).not.toHaveProperty('items');
    expect(p.truncated).toBe(false);
  });
```

- [ ] **Step 2: Run → FAIL. Step 3: Implement** — replace the ListOrders query/return:
```typescript
        const take = Number(args.limit) || 50;
        const rows = await this.prisma.order.findMany({
          where,
          select: {
            id: true,
            orderNumber: true,
            status: true,
            type: true,
            totalInCents: true,
            customerName: true,
            createdAt: true,
            _count: { select: { items: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: take + 1,
        });
        const truncated = rows.length > take;
        const orders = (truncated ? rows.slice(0, take) : rows).map((o) => ({
          id: o.id,
          orderNumber: o.orderNumber,
          status: o.status,
          type: o.type,
          totalInCents: o.totalInCents,
          customerName: o.customerName,
          createdAt: o.createdAt,
          itemCount: o._count.items,
        }));
        return this.json({ orders, count: orders.length, truncated });
```
Update description: `List orders (summary rows, newest first). Call GetOrder(order_id) for full line items + modifiers. The result has a truncated flag — raise the limit or filter if true.` Add `limit` desc "(default 50)".

- [ ] **Step 4: Run → PASS**; full suite; build. **Step 5: Commit** `perf(orders): slim ListOrders rows + truncated flag (GetOrder for detail)`

---

## Self-Review
- List tools return compact rows (select, flattened, counts) — big token cut for the re-sent context window. ✓
- Detail-on-demand: GetMenuItem + GetModifierGroup added; GetOrder already existed. ✓
- Agent reachability: GetMenuItem/GetModifierGroup added to MENU set; GetMenuItem to STOREFRONT set; prompts tell the agent list→detail. ✓
- `truncated`/`count` envelope preserved everywhere; no silent caps. ✓
- KEEP_ALL_INSTANCES ({ListMenuItems, ListOrders}) now cheap (rows are slim) — no change needed. ✓
- Note: ListOrders still unreachable by agents (no agent set) — slimming is future-proofing; wiring an ops agent is out of scope.
