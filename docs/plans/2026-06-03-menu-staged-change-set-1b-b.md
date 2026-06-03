# Menu Staged Change-Set 1b-B: Modifier Group / Modifier Staging

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. TDD, checkbox steps. Branch: `command-bar-1b` (continues 1b-A).

**Goal:** Stage modifier-group and modifier ops (create/update/delete group, add/update/remove modifier, attach/detach group↔items), reusing 1b-A's temp-ID machinery so a group created in a batch can be referenced by attach ops and item modifier_group_ids.

**Architecture:** Add 8 op types + apply branches to `applyOp` (mirror the direct modifier tools with `tx` + `resolveId`), and 8 staged tools in mcp.service.ts. `StageCreateModifierGroup` mints a tempId (referenced by attach/addModifier/createItem). Stage-time temp-ref validation via `unresolvedTempRefs`.

**Scope:** modifier group + modifier ops. Builds directly on 1b-A (temp-IDs, categories already done). Frontend is 1b-C.

---

## File Structure
- **Modify** `src/menu/menu-change-set.service.ts` — 8 op types + 8 apply branches.
- **Modify** `src/menu/menu-change-set.service.spec.ts` — modifier apply tests (extend `makePrismaMock` with `modifierGroup`, `modifier`, `menuItemModifierGroup`).
- **Modify** `src/mcp/mcp.service.ts` — 8 staged modifier tools.
- **Modify** `src/agent/prompts/menu.prompt.ts` — swap modifier tools in `MENU_AGENT_TOOLS` + prose.
- **Modify** `src/mcp/mcp.menu-staging.spec.ts` — staged modifier tool tests + membership.

---

## Task 1: Modifier apply branches

**Files:** Modify `src/menu/menu-change-set.service.ts` + spec.

- [ ] **Step 1: Extend the op-type union** in the source (add to `MenuChangeOpType`):
```typescript
  | 'createModifierGroup'
  | 'updateModifierGroup'
  | 'deleteModifierGroup'
  | 'addModifier'
  | 'updateModifier'
  | 'removeModifier'
  | 'attachModifierGroupToItems'
  | 'detachModifierGroupFromItems';
```

- [ ] **Step 2: Add failing tests.** Extend the shared `makePrismaMock()` to add:
```typescript
    modifierGroup: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn(), delete: vi.fn() },
    modifier: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn(), delete: vi.fn(), aggregate: vi.fn() },
    menuItemModifierGroup: { findUnique: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
```
Add a `describe('MenuChangeSetService — modifier ops', ...)` block (same beforeEach with `$transaction` wired) with these tests:
```typescript
  it('createModifierGroup creates org-scoped with nested modifiers + item attaches, records tempId', async () => {
    prisma.modifierGroup.create.mockResolvedValue({ id: 'grp_real' });
    await service.appendOp('org_1', { type: 'createModifierGroup', args: { name: 'Size', min_selections: 1, max_selections: 1, modifiers: [{ name: 'Large', price_in_cents: 200, is_default: true }], item_ids: ['item_1'] }, summary: 's', tempId: 'tmp_grp' });
    await service.confirm('org_1');
    expect(prisma.modifierGroup.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org_1',
        name: 'Size',
        minSelections: 1,
        maxSelections: 1,
        modifiers: { create: [{ name: 'Large', priceInCents: 200, isDefault: true, sortOrder: 0 }] },
        items: { create: [{ itemId: 'item_1', sortOrder: 0 }] },
      }),
    });
  });

  it('cross-op: createModifierGroup(tmp) then attach resolves the temp group id', async () => {
    prisma.modifierGroup.create.mockResolvedValue({ id: 'grp_real' });
    prisma.modifierGroup.findFirst.mockResolvedValue({ id: 'grp_real', name: 'Size' });
    prisma.menuItemModifierGroup.findUnique.mockResolvedValue(null);
    prisma.menuItemModifierGroup.create.mockResolvedValue({});
    await service.appendOp('org_1', { type: 'createModifierGroup', args: { name: 'Size' }, summary: 's', tempId: 'tmp_grp' });
    await service.appendOp('org_1', { type: 'attachModifierGroupToItems', args: { group_id: 'tmp_grp', item_ids: ['item_9'] }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.modifierGroup.findFirst).toHaveBeenCalledWith({ where: { id: 'grp_real', organizationId: 'org_1' } });
    expect(prisma.menuItemModifierGroup.create).toHaveBeenCalledWith({ data: { itemId: 'item_9', groupId: 'grp_real', sortOrder: 0 } });
  });

  it('addModifier appends with sortOrder = max+1, org-scoped via group', async () => {
    prisma.modifierGroup.findFirst.mockResolvedValue({ id: 'grp_1', name: 'Size' });
    prisma.modifier.aggregate.mockResolvedValue({ _max: { sortOrder: 2 } });
    prisma.modifier.create.mockResolvedValue({ id: 'mod_1' });
    await service.appendOp('org_1', { type: 'addModifier', args: { group_id: 'grp_1', name: 'XL', price_in_cents: 300 }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.modifier.create).toHaveBeenCalledWith({ data: { groupId: 'grp_1', name: 'XL', priceInCents: 300, isDefault: false, sortOrder: 3 } });
  });

  it('updateModifier is scoped via group.organizationId', async () => {
    prisma.modifier.findFirst.mockResolvedValue({ id: 'mod_1', name: 'L' });
    prisma.modifier.update.mockResolvedValue({ id: 'mod_1' });
    await service.appendOp('org_1', { type: 'updateModifier', args: { modifier_id: 'mod_1', price_in_cents: 250, is_available: false }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.modifier.findFirst).toHaveBeenCalledWith({ where: { id: 'mod_1', group: { organizationId: 'org_1' } } });
    expect(prisma.modifier.update).toHaveBeenCalledWith({ where: { id: 'mod_1' }, data: { priceInCents: 250, isAvailable: false } });
  });

  it('removeModifier deletes scoped via group', async () => {
    prisma.modifier.findFirst.mockResolvedValue({ id: 'mod_1', name: 'L' });
    prisma.modifier.delete.mockResolvedValue({ id: 'mod_1' });
    await service.appendOp('org_1', { type: 'removeModifier', args: { modifier_id: 'mod_1' }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.modifier.delete).toHaveBeenCalledWith({ where: { id: 'mod_1' } });
  });

  it('updateModifierGroup + deleteModifierGroup are org-scoped', async () => {
    prisma.modifierGroup.findFirst.mockResolvedValue({ id: 'grp_1', name: 'Size' });
    prisma.modifierGroup.update.mockResolvedValue({ id: 'grp_1' });
    prisma.modifierGroup.delete.mockResolvedValue({ id: 'grp_1' });
    await service.appendOp('org_1', { type: 'updateModifierGroup', args: { group_id: 'grp_1', name: 'Sizes' }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.modifierGroup.update).toHaveBeenCalledWith({ where: { id: 'grp_1' }, data: { name: 'Sizes' } });
    await service.appendOp('org_1', { type: 'deleteModifierGroup', args: { group_id: 'grp_1' }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.modifierGroup.delete).toHaveBeenCalledWith({ where: { id: 'grp_1' } });
  });

  it('detachModifierGroupFromItems deletes the links', async () => {
    prisma.modifierGroup.findFirst.mockResolvedValue({ id: 'grp_1', name: 'Size' });
    prisma.menuItemModifierGroup.deleteMany.mockResolvedValue({ count: 2 });
    await service.appendOp('org_1', { type: 'detachModifierGroupFromItems', args: { group_id: 'grp_1', item_ids: ['i1', 'i2'] }, summary: 's' });
    await service.confirm('org_1');
    expect(prisma.menuItemModifierGroup.deleteMany).toHaveBeenCalledWith({ where: { groupId: 'grp_1', itemId: { in: ['i1', 'i2'] } } });
  });
```

- [ ] **Step 3: Implement** — add these 8 branches to `applyOp` before the final `throw`:
```typescript
    if (op.type === 'createModifierGroup') {
      const modifiers = (a.modifiers as Array<{ name: string; price_in_cents?: number; is_default?: boolean }>) ?? [];
      const itemIds = ((a.item_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      const created = await tx.modifierGroup.create({
        data: {
          organizationId,
          name: a.name as string,
          description: (a.description as string) ?? null,
          minSelections: Number(a.min_selections) || 0,
          maxSelections: Number(a.max_selections) || 1,
          modifiers: { create: modifiers.map((m, i) => ({ name: m.name, priceInCents: Number(m.price_in_cents) || 0, isDefault: m.is_default ?? false, sortOrder: i })) },
          items: { create: itemIds.map((id, i) => ({ itemId: id, sortOrder: i })) },
        },
      });
      if (op.tempId) idMap.set(op.tempId, created.id);
      return;
    }
    if (op.type === 'updateModifierGroup') {
      const groupId = this.resolveId(idMap, a.group_id as string);
      const group = await tx.modifierGroup.findFirst({ where: { id: groupId, organizationId } });
      if (!group) throw new NotFoundException(`Modifier group ${groupId} no longer exists`);
      const data: Record<string, unknown> = {};
      if (a.name !== undefined) data.name = a.name;
      if (a.description !== undefined) data.description = a.description;
      if (a.min_selections !== undefined) data.minSelections = Number(a.min_selections);
      if (a.max_selections !== undefined) data.maxSelections = Number(a.max_selections);
      await tx.modifierGroup.update({ where: { id: group.id }, data });
      return;
    }
    if (op.type === 'deleteModifierGroup') {
      const groupId = this.resolveId(idMap, a.group_id as string);
      const group = await tx.modifierGroup.findFirst({ where: { id: groupId, organizationId } });
      if (!group) throw new NotFoundException(`Modifier group ${groupId} no longer exists`);
      await tx.modifierGroup.delete({ where: { id: group.id } });
      return;
    }
    if (op.type === 'addModifier') {
      const groupId = this.resolveId(idMap, a.group_id as string);
      const group = await tx.modifierGroup.findFirst({ where: { id: groupId, organizationId } });
      if (!group) throw new NotFoundException(`Modifier group ${groupId} no longer exists`);
      const maxSort = await tx.modifier.aggregate({ where: { groupId: group.id }, _max: { sortOrder: true } });
      await tx.modifier.create({
        data: {
          groupId: group.id,
          name: a.name as string,
          priceInCents: Number(a.price_in_cents) || 0,
          isDefault: (a.is_default as boolean) ?? false,
          sortOrder: (maxSort._max.sortOrder ?? -1) + 1,
        },
      });
      return;
    }
    if (op.type === 'updateModifier') {
      const modifierId = this.resolveId(idMap, a.modifier_id as string);
      const modifier = await tx.modifier.findFirst({ where: { id: modifierId, group: { organizationId } } });
      if (!modifier) throw new NotFoundException(`Modifier ${modifierId} no longer exists`);
      const data: Record<string, unknown> = {};
      if (a.name !== undefined) data.name = a.name;
      if (a.price_in_cents !== undefined) data.priceInCents = Number(a.price_in_cents);
      if (a.is_default !== undefined) data.isDefault = a.is_default;
      if (a.is_available !== undefined) data.isAvailable = a.is_available;
      await tx.modifier.update({ where: { id: modifier.id }, data });
      return;
    }
    if (op.type === 'removeModifier') {
      const modifierId = this.resolveId(idMap, a.modifier_id as string);
      const modifier = await tx.modifier.findFirst({ where: { id: modifierId, group: { organizationId } } });
      if (!modifier) throw new NotFoundException(`Modifier ${modifierId} no longer exists`);
      await tx.modifier.delete({ where: { id: modifier.id } });
      return;
    }
    if (op.type === 'attachModifierGroupToItems') {
      const groupId = this.resolveId(idMap, a.group_id as string);
      const group = await tx.modifierGroup.findFirst({ where: { id: groupId, organizationId } });
      if (!group) throw new NotFoundException(`Modifier group ${groupId} no longer exists`);
      const itemIds = ((a.item_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      for (const itemId of itemIds) {
        const exists = await tx.menuItemModifierGroup.findUnique({ where: { itemId_groupId: { itemId, groupId: group.id } } });
        if (!exists) await tx.menuItemModifierGroup.create({ data: { itemId, groupId: group.id, sortOrder: 0 } });
      }
      return;
    }
    if (op.type === 'detachModifierGroupFromItems') {
      const groupId = this.resolveId(idMap, a.group_id as string);
      const group = await tx.modifierGroup.findFirst({ where: { id: groupId, organizationId } });
      if (!group) throw new NotFoundException(`Modifier group ${groupId} no longer exists`);
      const itemIds = ((a.item_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      await tx.menuItemModifierGroup.deleteMany({ where: { groupId: group.id, itemId: { in: itemIds } } });
      return;
    }
```

- [ ] **Step 4: Run → PASS** (service spec + full `yarn vitest run`) + `yarn build`. **Step 5: Commit** `feat(menu): stage modifier group/modifier ops with temp-ID resolution`

---

## Task 2: Staged modifier tools + agent wiring

**Files:** Modify `src/mcp/mcp.service.ts`, `src/agent/prompts/menu.prompt.ts`, `src/mcp/mcp.menu-staging.spec.ts`.

Register 8 staged tools after the staged category tools. For each, COPY the input schema verbatim from the corresponding direct tool (`CreateModifierGroup`/`UpdateModifierGroup`/`DeleteModifierGroup`/`AddModifier`/`UpdateModifier`/`RemoveModifier`/`AttachModifierGroupToItems`/`DetachModifierGroupFromItems`). Follow the SAME staged-tool pattern proven in 1b-A:

- **StageCreateModifierGroup** — validate any temp `item_ids` via `unresolvedTempRefs(active, item_ids, 'createItem')` → `this.err` if bad; mint tempId; `appendOp({ type:'createModifierGroup', args, summary: \`Add modifier group "${name}"\`, tempId })`; return `this.json({ tempId, set })`. Append to description: `Returns a tempId you can pass to StageAttachModifierGroupToItems or as a modifier_group_id.`
- **StageUpdateModifierGroup** — if `group_id` is real (not tmp_), look up org-scoped for the name (`this.err` if missing); `appendOp({ type:'updateModifierGroup', args, summary: \`Update modifier group "${name|id}"\` })`; return `this.json(set)`.
- **StageDeleteModifierGroup** — same real/temp name handling; `appendOp({ type:'deleteModifierGroup', ... })`.
- **StageAddModifier** — validate temp `group_id` via `unresolvedTempRefs(active, [group_id], 'createModifierGroup')` (only if it starts with `tmp_`); if real, look up the group org-scoped (`this.err` if missing) for the summary; `appendOp({ type:'addModifier', args, summary: \`Add modifier "${name}"\` })`.
- **StageUpdateModifier** — `modifier_id` must be real (modifiers don't get temp ids); look up org-scoped via `this.prisma.modifier.findFirst({ where: { id, group: { organizationId } } })` (`this.err` if missing); `appendOp({ type:'updateModifier', args, summary: \`Update modifier "${name}"\` })`.
- **StageRemoveModifier** — same real lookup; `appendOp({ type:'removeModifier', ... })`.
- **StageAttachModifierGroupToItems** — validate temp `group_id` (`createModifierGroup`) and temp `item_ids` (`createItem`) via `unresolvedTempRefs`; if real group, look up org-scoped for name; `appendOp({ type:'attachModifierGroupToItems', args, summary: \`Attach "${groupName|id}" to ${item_ids.length} items\` })`.
- **StageDetachModifierGroupFromItems** — same validation; `appendOp({ type:'detachModifierGroupFromItems', ... })`.

Then:
- **Swap `MENU_AGENT_TOOLS`** in `src/agent/prompts/menu.prompt.ts`: replace `CreateModifierGroup`/`UpdateModifierGroup`/`DeleteModifierGroup`/`AddModifier`/`UpdateModifier`/`RemoveModifier`/`AttachModifierGroupToItems`/`DetachModifierGroupFromItems` with their `Stage…` names.
- **Prompt prose:** swap modifier tool names in the Tools list + confirm-before-write list + any examples. WATCH the substring trap (`AddModifier` is a substring of nothing problematic, but `UpdateModifier`/`RemoveModifier` — ensure no `StageStage`). Grep after.

**Tests** in `src/mcp/mcp.menu-staging.spec.ts`: add membership assertions (all 8 staged modifier tools present, all 8 direct ones absent) + one behavior test that `StageCreateModifierGroup` mints a tempId (`appendOp` called with `type:'createModifierGroup', tempId:'tmp_new'`) + one that `StageAttachModifierGroupToItems` rejects an unknown temp group ref (set `unresolvedTempRefs` mock to return a bad ref → `isError`, `appendOp` not called). Extend the prisma/changeSet stubs in `buildService` as needed (`modifierGroup.findFirst`, `modifier.findFirst`).

- [ ] Run full `yarn vitest run` + `yarn build`; grep menu.prompt.ts for bare modifier-tool names + `StageStage` (expect none). **Commit** `feat(menu): staged modifier tools + agent wiring`

---

## Self-Review
- All 8 modifier ops stage + apply with temp-ID resolution (group refs resolve in attach/addModifier/createItem). ✓
- Org scoping preserved (group `organizationId`; modifier `group.organizationId`). ✓
- Cross-op test: createModifierGroup(tmp) → attach resolves it. ✓
- Direct tools removed from `MENU_AGENT_TOOLS`, still registered. ✓
- Deferred to 1b-C: frontend overlay/render for pending categories + modifiers.
