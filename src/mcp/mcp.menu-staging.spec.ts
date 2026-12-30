import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpService } from './mcp.service';
import { MENU_AGENT_TOOLS } from '../agent/prompts/menu.prompt';
import type { McpRequestContext } from './mcp.service';

type Handler = (args: Record<string, unknown>, ctx: McpRequestContext) => Promise<CallToolResult>;

const ctx = { organization: { id: 'org_1' } } as unknown as McpRequestContext;

function buildService() {
  const prisma = {
    menuItem: { findFirst: vi.fn() },
    menuCategory: { findFirst: vi.fn() },
    restaurant: { findFirst: vi.fn(), count: vi.fn().mockResolvedValue(0) },
    modifierGroup: { findFirst: vi.fn() },
    modifier: { findFirst: vi.fn() },
  };
  const changeSet = {
    appendOp: vi.fn(async (_org: string, op: unknown) => ({ changeSetId: 'cs_1', ops: [op] })),
    newTempId: vi.fn(() => 'tmp_new'),
    getActive: vi.fn(async () => ({ ops: [] })),
    unresolvedTempRefs: vi.fn((): string[] => []),
  };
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
  it('refuses menu changes when the menu comes from a POS, except photos and descriptions', async () => {
    const { handlers, prisma, changeSet } = buildService();
    prisma.restaurant.count.mockResolvedValue(1);
    prisma.menuItem.findFirst.mockResolvedValue({ id: 'i1', name: 'Pho' });
    const update = handlers.get('StageUpdateMenuItem')!;
    await expect(update({ item_id: 'i1', name: 'Pho 2' }, ctx)).rejects.toThrow("restaurant's POS");
    await expect(handlers.get('CreateMenuItem')!({ name: 'New' }, ctx)).rejects.toThrow("restaurant's POS");
    expect(changeSet.appendOp).not.toHaveBeenCalled();
    await update({ item_id: 'i1', description: 'Slow-cooked broth' }, ctx);
    expect(changeSet.appendOp).toHaveBeenCalledOnce();
  });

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

  it('StageCreateMenuItem appends a createItem op with a price-formatted summary', async () => {
    const handler = h.handlers.get('StageCreateMenuItem')!;
    await handler({ name: 'Margherita Pizza', price_in_cents: 1400 }, ctx);
    expect(h.changeSet.appendOp).toHaveBeenCalledWith(
      'org_1',
      expect.objectContaining({ type: 'createItem', summary: 'Add "Margherita Pizza" ($14.00)' }),
    );
  });

  it('StageCreateMenuItem now mints a tempId', async () => {
    const handler = h.handlers.get('StageCreateMenuItem')!;
    await handler({ name: 'X', price_in_cents: 100 }, ctx);
    expect(h.changeSet.appendOp).toHaveBeenCalledWith(
      'org_1',
      expect.objectContaining({ type: 'createItem', tempId: 'tmp_new' }),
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

  it('StageCreateMenuCategory mints a tempId and stages a createCategory op', async () => {
    h.prisma.restaurant.findFirst.mockResolvedValue({ id: 'rest_1' });
    const handler = h.handlers.get('StageCreateMenuCategory')!;
    const res = await handler({ restaurant_id: 'rest_1', name: 'Specials' }, ctx);
    expect(h.changeSet.appendOp).toHaveBeenCalledWith(
      'org_1',
      expect.objectContaining({ type: 'createCategory', tempId: 'tmp_new' }),
    );
    expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({ tempId: 'tmp_new' });
  });

  it('StageAssignItemToCategories rejects unknown temp category refs', async () => {
    h.changeSet.unresolvedTempRefs.mockReturnValue(['tmp_missing']);
    h.prisma.menuItem.findFirst.mockResolvedValue({ id: 'item_1', name: 'X' });
    const handler = h.handlers.get('StageAssignItemToCategories')!;
    const res = await handler({ item_id: 'item_1', category_ids: ['tmp_missing'] }, ctx);
    expect(res.isError).toBe(true);
    expect(h.changeSet.appendOp).not.toHaveBeenCalled();
  });

  it('MENU_AGENT_TOOLS exposes staged modifier tools, not direct writers', () => {
    for (const t of [
      'StageCreateModifierGroup',
      'StageUpdateModifierGroup',
      'StageDeleteModifierGroup',
      'StageAddModifier',
      'StageUpdateModifier',
      'StageRemoveModifier',
      'StageAttachModifierGroupToItems',
      'StageDetachModifierGroupFromItems',
    ]) {
      expect(MENU_AGENT_TOOLS.has(t)).toBe(true);
    }
    for (const t of [
      'CreateModifierGroup',
      'UpdateModifierGroup',
      'DeleteModifierGroup',
      'AddModifier',
      'UpdateModifier',
      'RemoveModifier',
      'AttachModifierGroupToItems',
      'DetachModifierGroupFromItems',
    ]) {
      expect(MENU_AGENT_TOOLS.has(t)).toBe(false);
    }
  });

  it('StageCreateModifierGroup mints a tempId and stages createModifierGroup', async () => {
    const handler = h.handlers.get('StageCreateModifierGroup')!;
    const res = await handler({ name: 'Size' }, ctx);
    expect(h.changeSet.appendOp).toHaveBeenCalledWith(
      'org_1',
      expect.objectContaining({ type: 'createModifierGroup', tempId: 'tmp_new' }),
    );
    expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({ tempId: 'tmp_new' });
  });

  it('StageAttachModifierGroupToItems rejects an unknown temp group ref', async () => {
    h.changeSet.unresolvedTempRefs.mockReturnValue(['tmp_badgrp']);
    const handler = h.handlers.get('StageAttachModifierGroupToItems')!;
    const res = await handler({ group_id: 'tmp_badgrp', item_ids: ['item_1'] }, ctx);
    expect(res.isError).toBe(true);
    expect(h.changeSet.appendOp).not.toHaveBeenCalled();
  });
});
