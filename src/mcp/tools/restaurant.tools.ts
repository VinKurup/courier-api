import { type McpToolKit, json, ok } from './tool-kit';

export function registerRestaurantTools(kit: McpToolKit): void {
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  RESTAURANT — Read & Write
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  kit.register(
    'ListRestaurants',
    'List all restaurants/locations for the organization.',
    {
      type: 'object' as const,
      properties: {},
    },
    async (_args, ctx) => {
      const restaurants = await kit.prisma.restaurant.findMany({
        where: { organizationId: ctx.organization.id },
        include: {
          _count: { select: { orders: true, menuCategories: true } },
        },
        orderBy: { name: 'asc' },
      });
      return json(restaurants);
    },
  );

  kit.register(
    'UpdateRestaurant',
    'Update restaurant details — name, contact info, address, delivery settings.',
    {
      type: 'object' as const,
      properties: {
        restaurant_id: { type: 'string', description: 'Restaurant ID' },
        name: { type: 'string' },
        phone: { type: 'string' },
        email: { type: 'string' },
        address: { type: 'string' },
        city: { type: 'string' },
        province: { type: 'string' },
        postal_code: { type: 'string' },
        timezone: { type: 'string' },
        is_active: { type: 'boolean' },
        delivery_enabled: { type: 'boolean' },
        delivery_offset_mode: {
          type: 'string',
          enum: ['PASSTHROUGH', 'ABSORB_ALL', 'FIXED_OFFSET', 'FREE_OVER_THRESHOLD'],
          description: 'How to apply restaurant offset to DoorDash delivery quote.',
        },
        delivery_offset_amount_in_cents: {
          type: 'number',
          description:
            'For FIXED_OFFSET: amount restaurant absorbs. For FREE_OVER_THRESHOLD: subtotal threshold for free delivery.',
        },
      },
      required: ['restaurant_id'],
    },
    async (args, ctx) => {
      await kit.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
      const data: Record<string, unknown> = {};
      if (args.name !== undefined) data.name = args.name;
      if (args.phone !== undefined) data.phone = args.phone;
      if (args.email !== undefined) data.email = args.email;
      if (args.address !== undefined) data.address = args.address;
      if (args.city !== undefined) data.city = args.city;
      if (args.province !== undefined) data.province = args.province;
      if (args.postal_code !== undefined) data.postalCode = args.postal_code;
      if (args.timezone !== undefined) data.timezone = args.timezone;
      if (args.is_active !== undefined) data.isActive = args.is_active;
      if (args.delivery_enabled !== undefined) data.deliveryEnabled = args.delivery_enabled;
      if (args.delivery_offset_mode !== undefined) data.deliveryOffsetMode = args.delivery_offset_mode;
      if (args.delivery_offset_amount_in_cents !== undefined)
        data.deliveryOffsetAmountInCents = args.delivery_offset_amount_in_cents;
      const updated = await kit.prisma.restaurant.update({ where: { id: args.restaurant_id as string }, data });
      return ok(`Restaurant "${updated.name}" updated`);
    },
  );

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  OPERATING HOURS
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  kit.register(
    'ListOperatingHours',
    'List operating hours for a restaurant.',
    {
      type: 'object' as const,
      properties: {
        restaurant_id: { type: 'string', description: 'Restaurant ID' },
      },
      required: ['restaurant_id'],
    },
    async (args, ctx) => {
      await kit.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
      const hours = await kit.prisma.operatingHour.findMany({
        where: { restaurantId: args.restaurant_id as string },
        orderBy: { dayOfWeek: 'asc' },
      });
      return json(hours);
    },
  );

  kit.register(
    'SetOperatingHours',
    'Set operating hours for a restaurant. Provide all days — this replaces existing hours.',
    {
      type: 'object' as const,
      properties: {
        restaurant_id: { type: 'string', description: 'Restaurant ID' },
        hours: {
          type: 'array',
          description: 'Operating hours per day',
          items: {
            type: 'object',
            properties: {
              day: {
                type: 'string',
                enum: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'],
              },
              open_time: { type: 'string', description: 'Opening time in 24h format (e.g., "09:00")' },
              close_time: { type: 'string', description: 'Closing time in 24h format (e.g., "22:00")' },
              is_delivery: { type: 'boolean', description: 'Delivery available? Default true.' },
              is_pickup: { type: 'boolean', description: 'Pickup available? Default true.' },
              is_dine_in: { type: 'boolean', description: 'Dine-in available? Default false.' },
            },
            required: ['day', 'open_time', 'close_time'],
          },
        },
      },
      required: ['restaurant_id', 'hours'],
    },
    async (args, ctx) => {
      await kit.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
      const hours = args.hours as Array<{
        day: string;
        open_time: string;
        close_time: string;
        is_delivery?: boolean;
        is_pickup?: boolean;
        is_dine_in?: boolean;
      }>;
      await kit.prisma.$transaction([
        kit.prisma.operatingHour.deleteMany({ where: { restaurantId: args.restaurant_id as string } }),
        ...hours.map((h) =>
          kit.prisma.operatingHour.create({
            data: {
              restaurantId: args.restaurant_id as string,
              dayOfWeek: h.day as any,
              openTime: h.open_time,
              closeTime: h.close_time,
              isDelivery: h.is_delivery ?? true,
              isPickup: h.is_pickup ?? true,
              isDineIn: h.is_dine_in ?? false,
            },
          }),
        ),
      ]);
      return ok(`Operating hours set for ${hours.length} days`);
    },
  );
}
