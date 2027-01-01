import { PrismaClient } from '../src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import 'dotenv/config';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

async function main() {
  const orgId = process.env.SEED_ORG_ID;
  if (!orgId) {
    throw new Error('SEED_ORG_ID is required — set it to your Clerk organization ID');
  }

  // ── Organization ──
  const org = await prisma.organization.upsert({
    where: { id: orgId },
    update: {},
    create: {
      id: orgId,
      brandProfile: {
        identity: { name: "Joe's Burgers", tagline: 'Best burgers in Edmonton' },
        colors: [
          { name: 'primary', hex: '#B91C1C' },
          { name: 'accent', hex: '#F59E0B' },
          { name: 'background', hex: '#FFF7ED' },
        ],
      },
      assets: { logoUrl: 'https://placehold.co/200x200/B91C1C/white?text=JB' },
    },
  });

  // ── Storefront ──
  await prisma.storefront.upsert({
    where: { organizationId: org.id },
    update: {},
    create: {
      organizationId: org.id,
      subdomain: 'joes-burgers',
      theme: {
        primaryColor: '#B91C1C',
        backgroundColor: '#FFF7ED',
        fontFamily: 'Inter',
      },
      seoTitle: "Joe's Burgers — Order Online",
      seoDescription: 'Best burgers in Edmonton. Order delivery or pickup online.',
      isLive: true,
    },
  });

  // ── Restaurant ──
  const restaurant = await prisma.restaurant.upsert({
    where: { organizationId_slug: { organizationId: org.id, slug: 'joes-burgers' } },
    update: {},
    create: {
      organizationId: org.id,
      name: "Joe's Burgers",
      slug: 'joes-burgers',
      address: '10234 104 Street NW',
      city: 'Edmonton',
      province: 'AB',
      postalCode: 'T5J 1B9',
      lat: 53.5461,
      lng: -113.4937,
      phone: '780-555-0123',
      email: 'joe@example.com',
      deliveryEnabled: true,
      maxDeliveryRadiusKm: 8,
    },
  });

  // Courier config moved to env vars (DoorDash Drive). No CourierPartner row needed.

  // Everything below is created, not upserted, so a second run would duplicate the menu.
  if ((await prisma.menuCategory.count({ where: { restaurantId: restaurant.id } })) > 0) {
    console.log('This restaurant already has a menu. Nothing more to seed.');
    return;
  }

  // ── Menu Categories ──
  const appetizers = await prisma.menuCategory.create({
    data: {
      restaurantId: restaurant.id,
      name: 'Appetizers',
      description: 'Start your meal right',
      sortOrder: 0,
    },
  });

  const burgers = await prisma.menuCategory.create({
    data: {
      restaurantId: restaurant.id,
      name: 'Burgers',
      description: 'Our signature handcrafted burgers',
      sortOrder: 1,
    },
  });

  const sides = await prisma.menuCategory.create({
    data: {
      restaurantId: restaurant.id,
      name: 'Sides',
      sortOrder: 2,
    },
  });

  const drinks = await prisma.menuCategory.create({
    data: {
      restaurantId: restaurant.id,
      name: 'Drinks',
      sortOrder: 3,
    },
  });

  // ── Modifier Groups ──
  const burgerSize = await prisma.modifierGroup.create({
    data: {
      organizationId: org.id,
      name: 'Patty Size',
      minSelections: 1,
      maxSelections: 1,
      modifiers: {
        create: [
          { name: 'Single', priceInCents: 0, isDefault: true, sortOrder: 0 },
          { name: 'Double', priceInCents: 300, sortOrder: 1 },
          { name: 'Triple', priceInCents: 500, sortOrder: 2 },
        ],
      },
    },
  });

  const toppings = await prisma.modifierGroup.create({
    data: {
      organizationId: org.id,
      name: 'Extra Toppings',
      description: 'Add extra toppings to your burger',
      minSelections: 0,
      maxSelections: 4,
      modifiers: {
        create: [
          { name: 'Extra Cheese', priceInCents: 150, sortOrder: 0 },
          { name: 'Bacon', priceInCents: 200, sortOrder: 1 },
          { name: 'Avocado', priceInCents: 200, sortOrder: 2 },
          { name: 'Fried Egg', priceInCents: 150, sortOrder: 3 },
          { name: 'Jalapeños', priceInCents: 100, sortOrder: 4 },
        ],
      },
    },
  });

  const drinkSize = await prisma.modifierGroup.create({
    data: {
      organizationId: org.id,
      name: 'Size',
      minSelections: 1,
      maxSelections: 1,
      modifiers: {
        create: [
          { name: 'Regular', priceInCents: 0, isDefault: true, sortOrder: 0 },
          { name: 'Large', priceInCents: 100, sortOrder: 1 },
        ],
      },
    },
  });

  // ── Menu Items ──
  const wings = await prisma.menuItem.create({
    data: {
      organizationId: org.id,
      name: 'Chicken Wings',
      description: 'Crispy wings tossed in your choice of sauce. Served with ranch.',
      priceInCents: 1299,
      tags: ['gluten-free'],
      calories: 480,
      prepTimeMin: 12,
    },
  });

  const nachos = await prisma.menuItem.create({
    data: {
      organizationId: org.id,
      name: 'Loaded Nachos',
      description: 'Tortilla chips with melted cheese, salsa, sour cream, and jalapeños.',
      priceInCents: 1099,
      tags: ['vegetarian'],
      calories: 650,
      prepTimeMin: 10,
    },
  });

  const classicBurger = await prisma.menuItem.create({
    data: {
      organizationId: org.id,
      name: 'Classic Burger',
      description: 'Angus beef patty, lettuce, tomato, onion, pickles, and our house sauce.',
      priceInCents: 1499,
      calories: 720,
      prepTimeMin: 15,
    },
  });

  const smokehouse = await prisma.menuItem.create({
    data: {
      organizationId: org.id,
      name: 'Smokehouse Burger',
      description: 'BBQ sauce, crispy onion rings, cheddar, bacon, and smoked mayo.',
      priceInCents: 1799,
      calories: 920,
      prepTimeMin: 15,
      tags: ['spicy'],
    },
  });

  const veggieBurger = await prisma.menuItem.create({
    data: {
      organizationId: org.id,
      name: 'Veggie Burger',
      description: 'House-made black bean patty with avocado, sprouts, and chipotle aioli.',
      priceInCents: 1399,
      tags: ['vegetarian'],
      calories: 580,
      prepTimeMin: 15,
    },
  });

  const fries = await prisma.menuItem.create({
    data: {
      organizationId: org.id,
      name: 'French Fries',
      description: 'Hand-cut and twice-fried.',
      priceInCents: 599,
      tags: ['vegetarian', 'gluten-free'],
      calories: 340,
      prepTimeMin: 8,
    },
  });

  const onionRings = await prisma.menuItem.create({
    data: {
      organizationId: org.id,
      name: 'Onion Rings',
      description: 'Beer-battered and golden crispy.',
      priceInCents: 699,
      tags: ['vegetarian'],
      calories: 410,
      prepTimeMin: 8,
    },
  });

  const coke = await prisma.menuItem.create({
    data: {
      organizationId: org.id,
      name: 'Coca-Cola',
      priceInCents: 299,
      calories: 140,
    },
  });

  const lemonade = await prisma.menuItem.create({
    data: {
      organizationId: org.id,
      name: 'Fresh Lemonade',
      description: 'House-squeezed with a hint of mint.',
      priceInCents: 399,
      calories: 120,
    },
  });

  // ── Assign items to categories ──
  const categoryAssignments = [
    { categoryId: appetizers.id, itemId: wings.id, sortOrder: 0 },
    { categoryId: appetizers.id, itemId: nachos.id, sortOrder: 1 },
    { categoryId: burgers.id, itemId: classicBurger.id, sortOrder: 0 },
    { categoryId: burgers.id, itemId: smokehouse.id, sortOrder: 1 },
    { categoryId: burgers.id, itemId: veggieBurger.id, sortOrder: 2 },
    { categoryId: sides.id, itemId: fries.id, sortOrder: 0 },
    { categoryId: sides.id, itemId: onionRings.id, sortOrder: 1 },
    { categoryId: drinks.id, itemId: coke.id, sortOrder: 0 },
    { categoryId: drinks.id, itemId: lemonade.id, sortOrder: 1 },
  ];

  for (const a of categoryAssignments) {
    await prisma.menuCategoryItem.create({ data: a });
  }

  // ── Attach modifier groups to items ──
  // Burgers get patty size + toppings
  for (const burgerId of [classicBurger.id, smokehouse.id, veggieBurger.id]) {
    await prisma.menuItemModifierGroup.create({
      data: { itemId: burgerId, groupId: burgerSize.id, sortOrder: 0 },
    });
    await prisma.menuItemModifierGroup.create({
      data: { itemId: burgerId, groupId: toppings.id, sortOrder: 1 },
    });
  }

  // Drinks get size
  for (const drinkId of [coke.id, lemonade.id]) {
    await prisma.menuItemModifierGroup.create({
      data: { itemId: drinkId, groupId: drinkSize.id, sortOrder: 0 },
    });
  }

  // ── Rewards and promos ──
  // Opening the dashboard's loyalty page creates an empty program, so one may already exist.
  const loyalty = {
    isActive: true,
    rewards: { create: { name: 'French Fries', menuItemId: fries.id, pointCost: 20 } },
  };
  await prisma.loyaltyProgram.upsert({
    where: { organizationId: org.id },
    update: loyalty,
    create: { organizationId: org.id, ...loyalty },
  });
  await prisma.coupon.createMany({
    data: [
      { code: 'SAVE10', discountValue: 10 },
      { code: 'MEMBERS15', discountValue: 15, customerEligibility: { requireMember: true } },
      { code: 'REGULAR20', discountValue: 20, customerEligibility: { minLifetimeOrders: 2 } },
    ].map((coupon) => ({ ...coupon, organizationId: org.id, discountType: 'PERCENTAGE' as const })),
  });

  // ── Operating Hours ──
  const weekdays = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'] as const;
  const weekends = ['SATURDAY', 'SUNDAY'] as const;

  for (const day of weekdays) {
    await prisma.operatingHour.create({
      data: {
        restaurantId: restaurant.id,
        dayOfWeek: day,
        openTime: '11:00',
        closeTime: '22:00',
        isDelivery: true,
        isPickup: true,
      },
    });
  }

  for (const day of weekends) {
    await prisma.operatingHour.create({
      data: {
        restaurantId: restaurant.id,
        dayOfWeek: day,
        openTime: '10:00',
        closeTime: '23:00',
        isDelivery: true,
        isPickup: true,
      },
    });
  }

  console.log('Seed complete:');
  console.log(`  Organization: ${org.id}`);
  console.log(`  Restaurant: ${restaurant.name} (slug: ${restaurant.slug})`);
  console.log(`  Categories: 4 (Appetizers, Burgers, Sides, Drinks)`);
  console.log(`  Menu items: 9`);
  console.log(`  Modifier groups: 3 (Patty Size, Extra Toppings, Drink Size)`);
  console.log(`  Operating hours: 7 days`);
  console.log(`  Reward: free French Fries for 20 points`);
  console.log(`  Promo codes: SAVE10 (anyone), MEMBERS15 (signed in), REGULAR20 (2+ past orders)`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
