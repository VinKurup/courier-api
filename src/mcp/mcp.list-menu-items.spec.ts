import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpService } from './mcp.service';
import type { McpRequestContext } from './mcp.service';

type Handler = (args: Record<string, unknown>, ctx: McpRequestContext) => Promise<CallToolResult>;

const ctx = { organization: { id: 'org_1' } } as unknown as McpRequestContext;

function buildService() {
  const prisma = { menuItem: { findMany: vi.fn(), findFirst: vi.fn() } };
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

function payload(res: CallToolResult): { items: unknown[]; count: number; truncated: boolean } {
  return JSON.parse((res.content[0] as { text: string }).text);
}

describe('ListMenuItems — no silent truncation', () => {
  let h: ReturnType<typeof buildService>;
  beforeEach(() => {
    h = buildService();
  });

  it('defaults to a high limit so large (50+) menus are not silently truncated', async () => {
    h.prisma.menuItem.findMany.mockResolvedValue([]);
    await h.handlers.get('ListMenuItems')!({}, ctx);
    const arg = h.prisma.menuItem.findMany.mock.calls[0][0] as { take: number };
    // 200 default + 1 to detect truncation
    expect(arg.take).toBeGreaterThanOrEqual(201);
  });

  it('supports name_contains lookup (case-insensitive) so a specific item is findable', async () => {
    h.prisma.menuItem.findMany.mockResolvedValue([]);
    await h.handlers.get('ListMenuItems')!({ name_contains: 'Banh Mi Pizza' }, ctx);
    const arg = h.prisma.menuItem.findMany.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(arg.where).toMatchObject({
      organizationId: 'org_1',
      name: { contains: 'Banh Mi Pizza', mode: 'insensitive' },
    });
  });

  it('flags truncation and trims the extra row when results exceed the limit', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({ id: `i${i}`, name: `n${i}` }));
    h.prisma.menuItem.findMany.mockResolvedValue(rows); // take=limit+1=6 returns 6
    const res = await h.handlers.get('ListMenuItems')!({ limit: 5 }, ctx);
    const p = payload(res);
    expect(p.truncated).toBe(true);
    expect(p.items).toHaveLength(5);
    expect(p.count).toBe(5);
  });

  it('does not flag truncation when results fit within the limit', async () => {
    h.prisma.menuItem.findMany.mockResolvedValue([{ id: 'i0', name: 'n0' }]);
    const res = await h.handlers.get('ListMenuItems')!({ limit: 5 }, ctx);
    const p = payload(res);
    expect(p.truncated).toBe(false);
    expect(p.items).toHaveLength(1);
  });

  it('ListMenuItems returns slim rows (select, flattened category/group names, no nested modifiers)', async () => {
    h.prisma.menuItem.findMany.mockResolvedValue([
      {
        id: 'i1',
        name: 'Pho',
        priceInCents: 1500,
        status: 'ACTIVE',
        tags: [],
        categories: [{ category: { id: 'c1', name: 'Soups' } }],
        modifierGroups: [{ group: { id: 'g1', name: 'Size' } }],
      },
    ]);
    const res = await h.handlers.get('ListMenuItems')!({}, ctx);
    const findArg = h.prisma.menuItem.findMany.mock.calls[0][0] as { select?: unknown; include?: unknown };
    expect(findArg.select).toBeDefined();
    expect(findArg.include).toBeUndefined();
    const p = JSON.parse((res.content[0] as { text: string }).text) as { items: Array<Record<string, unknown>> };
    expect(p.items[0]).toMatchObject({
      id: 'i1',
      name: 'Pho',
      priceInCents: 1500,
      categories: [{ id: 'c1', name: 'Soups' }],
      modifierGroups: [{ id: 'g1', name: 'Size' }],
    });
  });

  it('GetMenuItem returns one item with full modifier detail, org-scoped', async () => {
    h.prisma.menuItem.findFirst.mockResolvedValue({ id: 'i1', name: 'Pho', modifierGroups: [] });
    const res = await h.handlers.get('GetMenuItem')!({ item_id: 'i1' }, ctx);
    expect(h.prisma.menuItem.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'i1', organizationId: 'org_1' },
      }),
    );
    expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({ id: 'i1' });
  });

  it('GetMenuItem errors when the item is missing', async () => {
    h.prisma.menuItem.findFirst.mockResolvedValue(null);
    const res = await h.handlers.get('GetMenuItem')!({ item_id: 'gone' }, ctx);
    expect(res.isError).toBe(true);
  });
});
