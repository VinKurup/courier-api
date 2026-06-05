import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpService } from './mcp.service';
import type { McpRequestContext } from './mcp.service';

type Handler = (args: Record<string, unknown>, ctx: McpRequestContext) => Promise<CallToolResult>;

const ctx = { organization: { id: 'org_1' } } as unknown as McpRequestContext;

function buildService() {
  const prisma = { loyaltyProgram: { findUnique: vi.fn() } };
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

function payload(res: CallToolResult): Record<string, unknown> {
  return JSON.parse((res.content[0] as { text: string }).text);
}

describe('GetLoyaltyProgram', () => {
  let h: ReturnType<typeof buildService>;
  beforeEach(() => {
    h = buildService();
  });

  it('is org-scoped on organizationId', async () => {
    h.prisma.loyaltyProgram.findUnique.mockResolvedValue(null);
    await h.handlers.get('GetLoyaltyProgram')!({}, ctx);
    const arg = h.prisma.loyaltyProgram.findUnique.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(arg.where).toEqual({ organizationId: 'org_1' });
  });

  it('returns inactive + empty rewards when no program exists', async () => {
    h.prisma.loyaltyProgram.findUnique.mockResolvedValue(null);
    const res = await h.handlers.get('GetLoyaltyProgram')!({}, ctx);
    expect(payload(res)).toEqual({ isActive: false, rewards: [] });
  });

  it('returns program settings and the active-reward catalog with menu item names', async () => {
    h.prisma.loyaltyProgram.findUnique.mockResolvedValue({
      isActive: true,
      earnMode: 'PER_DOLLAR',
      earnRatePointsPerDollar: 2,
      earnPointsPerOrder: 10,
      rewards: [
        { id: 'rw_1', name: 'Free Garlic Bread', pointCost: 200, menuItem: { name: 'Garlic Bread', status: 'ACTIVE' } },
      ],
    });
    const res = await h.handlers.get('GetLoyaltyProgram')!({}, ctx);
    expect(payload(res)).toMatchObject({
      isActive: true,
      earnMode: 'PER_DOLLAR',
      earnRatePointsPerDollar: 2,
      rewards: [
        {
          id: 'rw_1',
          name: 'Free Garlic Bread',
          pointCost: 200,
          menuItemName: 'Garlic Bread',
          menuItemStatus: 'ACTIVE',
        },
      ],
    });
  });
});
