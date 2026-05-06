import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

async function main() {
  const adapter = new PrismaPg({ connectionString: process.env.DIRECT_URL });
  const prisma = new PrismaClient({ adapter });
  const r = await prisma.restaurant.findUnique({
    where: { id: 'cmnl3bbub00011alilkvzcwi7' },
    select: {
      name: true,
      address: true,
      city: true,
      province: true,
      postalCode: true,
      country: true,
      lat: true,
      lng: true,
      phone: true,
    },
  });
  console.log(r);
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
