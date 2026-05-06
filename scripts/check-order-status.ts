import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

async function main() {
  const adapter = new PrismaPg({ connectionString: process.env.DIRECT_URL });
  const prisma = new PrismaClient({ adapter });
  const rows = await prisma.$queryRawUnsafe<{ status: string; count: bigint }[]>(
    'SELECT status::text AS status, COUNT(*)::bigint AS count FROM "Order" GROUP BY status',
  );
  console.log(rows);
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
