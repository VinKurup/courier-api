import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpService } from './mcp.service';
import type { McpRequestContext } from './mcp.service';

type Handler = (args: Record<string, unknown>, ctx: McpRequestContext) => Promise<CallToolResult>;

const ctx = { organization: { id: 'org_1' } } as unknown as McpRequestContext;

function buildService() {
  const prisma = {
    order: { findMany: vi.fn() },
    restaurant: { findFirst: vi.fn() },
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
    stub, // menuChangeSetService
  );
  service.onModuleInit();
  const handlers = (service as unknown as { toolHandlers: Map<string, Handler> }).toolHandlers;
  return { handlers, prisma };
}

describe('ListOrders', () => {
  let h: ReturnType<typeof buildService>;
  beforeEach(() => {
    h = buildService();
  });

  it('ListOrders returns slim rows (no nested items/modifiers) with a truncated flag', async () => {
    h.prisma.restaurant.findFirst.mockResolvedValue({ id: 'r1' });
    h.prisma.order.findMany.mockResolvedValue([
      {
        id: 'o1',
        orderNumber: 5,
        status: 'PENDING',
        type: 'DELIVERY',
        totalInCents: 2000,
        customerName: 'A',
        createdAt: 't',
        _count: { items: 3 },
      },
    ]);
    const res = await h.handlers.get('ListOrders')!({ restaurant_id: 'r1' }, ctx);
    const findArg = h.prisma.order.findMany.mock.calls[0][0] as { select?: unknown; include?: unknown; take: number };
    expect(findArg.select).toBeDefined();
    expect(findArg.include).toBeUndefined();
    expect(findArg.take).toBeGreaterThanOrEqual(51); // 50 default + 1
    const p = JSON.parse((res.content[0] as { text: string }).text) as {
      orders: Array<Record<string, unknown>>;
      truncated: boolean;
    };
    expect(p.orders[0]).toMatchObject({
      id: 'o1',
      orderNumber: 5,
      status: 'PENDING',
      totalInCents: 2000,
      itemCount: 3,
    });
    expect(p.orders[0]).not.toHaveProperty('items');
    expect(p.truncated).toBe(false);
  });
});
