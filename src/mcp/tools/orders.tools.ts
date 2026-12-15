import { type McpToolKit, json, err } from './tool-kit';

export function registerOrderTools(kit: McpToolKit): void {
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  ORDERS — Read
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  kit.register(
    'ListOrders',
    'List orders (summary rows, newest first). Call GetOrder(order_id) for full line items + modifiers. The result has a truncated flag — raise the limit or filter if true.',
    {
      type: 'object' as const,
      properties: {
        restaurant_id: { type: 'string', description: 'Restaurant ID' },
        status: { type: 'string', description: 'Filter by order status (optional)' },
        limit: { type: 'number', description: 'Max orders to return (default 50)' },
      },
      required: ['restaurant_id'],
    },
    async (args, ctx) => {
      await kit.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
      const where: Record<string, unknown> = { restaurantId: args.restaurant_id };
      if (args.status) where.status = args.status;
      const take = Number(args.limit) || 50;
      const rows = await kit.prisma.order.findMany({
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
      return json({ orders, count: orders.length, truncated });
    },
  );

  kit.register(
    'GetOrder',
    'Get a single order by ID with full details.',
    {
      type: 'object' as const,
      properties: {
        order_id: { type: 'string', description: 'Order ID' },
      },
      required: ['order_id'],
    },
    async (args, ctx) => {
      const order = await kit.prisma.order.findFirst({
        where: {
          id: args.order_id as string,
          restaurant: { organizationId: ctx.organization.id },
        },
        include: {
          items: { include: { modifiers: true } },
          restaurant: true,
          customer: true,
          couponUsages: { include: { coupon: true } },
        },
      });
      if (!order) return err('Order not found');
      return json(order);
    },
  );

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  COURIER — Read-only (DoorDash). Agent does NOT autonomously create or
  //  cancel deliveries; those have customer-facing side effects.
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  kit.register(
    'GetDeliveryQuote',
    'Get a DoorDash delivery quote (courier cost + customer-facing fee after restaurant offset). Read-only.',
    {
      type: 'object' as const,
      properties: {
        restaurant_id: { type: 'string' },
        delivery_address: { type: 'string', description: 'Single-line dropoff address' },
        delivery_lat: { type: 'number' },
        delivery_lng: { type: 'number' },
        subtotal_in_cents: { type: 'number' },
        dropoff_phone: { type: 'string' },
      },
      required: [
        'restaurant_id',
        'delivery_address',
        'delivery_lat',
        'delivery_lng',
        'subtotal_in_cents',
        'dropoff_phone',
      ],
    },
    async (args, ctx) => {
      await kit.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
      const quote = await kit.dispatchService.getDeliveryQuote(
        args.restaurant_id as string,
        args.delivery_address as string,
        args.delivery_lat as number,
        args.delivery_lng as number,
        args.subtotal_in_cents as number,
        args.dropoff_phone as string,
      );
      return json(quote);
    },
  );

  kit.register(
    'GetDelivery',
    "Get the courier delivery status and tracking URL for an order. Returns null if the order hasn't been dispatched yet.",
    {
      type: 'object' as const,
      properties: {
        order_id: { type: 'string' },
      },
      required: ['order_id'],
    },
    async (args, ctx) => {
      const order = await kit.prisma.order.findFirst({
        where: { id: args.order_id as string, restaurant: { organizationId: ctx.organization.id } },
        select: {
          id: true,
          status: true,
          courierExternalId: true,
          courierTrackingUrl: true,
          courierCostInCents: true,
          deliveryFeeInCents: true,
          pickedUpAt: true,
          deliveredAt: true,
        },
      });
      if (!order) return err('Order not found');
      return json(order);
    },
  );
}
