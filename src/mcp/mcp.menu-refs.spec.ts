import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpService } from './mcp.service';
import type { McpRequestContext } from './mcp.service';

type Handler = (args: Record<string, unknown>, ctx: McpRequestContext) => Promise<CallToolResult>;

const ctx = { organization: { id: 'org_1' } } as unknown as McpRequestContext;

function buildService() {
  const own = (ids: string[]) =>
    vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.filter((id) => ids.includes(id)).map((id) => ({ id })),
    );
  const writes = {
    createItem: vi.fn().mockResolvedValue({ id: 'i_new', name: 'Pho', priceInCents: 1400 }),
    createGroup: vi.fn().mockResolvedValue({ id: 'g_new', name: 'Size', modifiers: [] }),
    unassign: vi.fn(),
    assign: vi.fn(),
    attach: vi.fn(),
  };
  const prisma = {
    restaurant: { count: vi.fn().mockResolvedValue(0) },
    menuItem: {
      findFirst: vi.fn().mockResolvedValue({ id: 'item_1', name: 'Pho' }),
      findMany: own(['item_1']),
      create: writes.createItem,
    },
    menuCategory: { findMany: own(['cat_1']) },
    modifierGroup: {
      findFirst: vi.fn().mockResolvedValue({ id: 'grp_1', name: 'Size' }),
      findMany: own(['grp_1']),
      create: writes.createGroup,
    },
    menuCategoryItem: { deleteMany: writes.unassign, create: writes.assign },
    menuItemModifierGroup: { findUnique: vi.fn().mockResolvedValue(null), create: writes.attach },
    $transaction: vi.fn(),
  };
  const stub = {} as never;
  const service = new McpService(stub, prisma as never, stub, stub, stub, stub, stub, stub, stub, stub);
  service.onModuleInit();
  const handlers = (service as unknown as { toolHandlers: Map<string, Handler> }).toolHandlers;
  return { handlers, writes, prisma };
}

describe('menu tools that link records', () => {
  it.each([
    ['CreateMenuItem', { name: 'Pho', price_in_cents: 1400, category_ids: ['cat_1', 'other'] }],
    ['CreateMenuItem', { name: 'Pho', price_in_cents: 1400, modifier_group_ids: ['other'] }],
    ['AssignItemToCategories', { item_id: 'item_1', category_ids: ['other'] }],
    ['CreateModifierGroup', { name: 'Size', item_ids: ['other'] }],
    ['AttachModifierGroupToItems', { group_id: 'grp_1', item_ids: ['item_1', 'other'] }],
  ])("%s refuses another organization's ids before it writes", async (tool, args) => {
    const { handlers, writes } = buildService();
    await expect(handlers.get(tool)!(args, ctx)).rejects.toThrow('not found: other');
    for (const write of Object.values(writes)) expect(write).not.toHaveBeenCalled();
  });

  it("links the organization's own records, looked up by organization", async () => {
    const { handlers, writes, prisma } = buildService();
    await handlers.get('CreateMenuItem')!(
      { name: 'Pho', price_in_cents: 1400, category_ids: ['cat_1'], modifier_group_ids: ['grp_1'] },
      ctx,
    );
    await handlers.get('CreateModifierGroup')!({ name: 'Size', item_ids: ['item_1'] }, ctx);
    expect(writes.createItem).toHaveBeenCalledOnce();
    expect(writes.createGroup).toHaveBeenCalledOnce();
    const where = (model: { findMany: { mock: { calls: unknown[][] } } }) => model.findMany.mock.calls[0][0];
    expect(where(prisma.menuCategory)).toMatchObject({ where: { restaurant: { organizationId: 'org_1' } } });
    expect(where(prisma.modifierGroup)).toMatchObject({ where: { organizationId: 'org_1' } });
    expect(where(prisma.menuItem)).toMatchObject({ where: { organizationId: 'org_1' } });
  });
});
