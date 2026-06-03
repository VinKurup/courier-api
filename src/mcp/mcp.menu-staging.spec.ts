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
