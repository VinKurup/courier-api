import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpService } from './mcp.service';
import type { McpRequestContext } from './mcp.service';

type Handler = (args: Record<string, unknown>, ctx: McpRequestContext) => Promise<CallToolResult>;

const ctx = { organization: { id: 'org_1' } } as unknown as McpRequestContext;

function buildService() {
  const prisma = { modifierGroup: { findMany: vi.fn(), findFirst: vi.fn() } };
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

describe('ListModifierGroups + GetModifierGroup', () => {
  let h: ReturnType<typeof buildService>;
  beforeEach(() => {
    h = buildService();
  });

  it('ListModifierGroups returns slim rows with modifierCount, no nested modifiers', async () => {
    h.prisma.modifierGroup.findMany.mockResolvedValue([
      { id: 'g1', name: 'Size', description: null, minSelections: 1, maxSelections: 1, _count: { modifiers: 3 } },
    ]);
    const res = await h.handlers.get('ListModifierGroups')!({}, ctx);
    const findArg = h.prisma.modifierGroup.findMany.mock.calls[0][0] as { select?: unknown; include?: unknown };
    expect(findArg.select).toBeDefined();
    expect(findArg.include).toBeUndefined();
    const p = JSON.parse((res.content[0] as { text: string }).text) as {
      groups: Array<Record<string, unknown>>;
      truncated: boolean;
    };
    expect(p.groups[0]).toMatchObject({ id: 'g1', name: 'Size', minSelections: 1, maxSelections: 1, modifierCount: 3 });
    expect(p.groups[0]).not.toHaveProperty('modifiers');
  });

  it('GetModifierGroup returns one group with all modifiers, org-scoped', async () => {
    h.prisma.modifierGroup.findFirst.mockResolvedValue({
      id: 'g1',
      name: 'Size',
      modifiers: [{ id: 'm1', name: 'L' }],
    });
    const res = await h.handlers.get('GetModifierGroup')!({ modifier_group_id: 'g1' }, ctx);
    expect(h.prisma.modifierGroup.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'g1', organizationId: 'org_1' },
      }),
    );
    expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({
      id: 'g1',
      modifiers: [{ id: 'm1', name: 'L' }],
    });
  });
});
