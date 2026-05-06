import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

const MIGRATION = '20260506175303_customer_accounts_and_operator_rename';

async function main() {
  const adapter = new PrismaPg({ connectionString: process.env.DIRECT_URL });
  const prisma = new PrismaClient({ adapter });

  const before = await prisma.$queryRawUnsafe<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }[]>(
    `SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name = $1`,
    MIGRATION,
  );
  console.log('Row before delete:', before);

  if (before.length === 0) {
    console.log('Nothing to delete — migration row not found.');
  } else {
    const result = await prisma.$executeRawUnsafe(
      `DELETE FROM _prisma_migrations WHERE migration_name = $1`,
      MIGRATION,
    );
    console.log(`Deleted ${result} row(s).`);
  }

  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
