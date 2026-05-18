import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

const CONFIRM_FLAG = '--yes-i-am-resetting-prod';

async function main() {
  if (!process.argv.includes(CONFIRM_FLAG)) {
    console.error(
      `Refusing to run without ${CONFIRM_FLAG}.\n` +
        `Usage: npx tsx scripts/reset-prod-schema.ts ${CONFIRM_FLAG}\n` +
        `\nThis script will DROP SCHEMA public CASCADE on the database in DIRECT_URL.\n` +
        `All tables, types, and data — including _prisma_migrations — will be destroyed.\n` +
        `Run scripts/check-prod-empty.ts first.`,
    );
    process.exit(1);
  }

  if (!process.env.DIRECT_URL) {
    throw new Error('DIRECT_URL not set');
  }
  console.log('Target:', process.env.DIRECT_URL.replace(/:[^:@/]+@/, ':****@'));

  const adapter = new PrismaPg({ connectionString: process.env.DIRECT_URL });
  const prisma = new PrismaClient({ adapter });

  console.log('Dropping public schema...');
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS public CASCADE`);
  console.log('Recreating public schema...');
  await prisma.$executeRawUnsafe(`CREATE SCHEMA public`);
  await prisma.$executeRawUnsafe(`GRANT ALL ON SCHEMA public TO postgres`);
  await prisma.$executeRawUnsafe(`GRANT ALL ON SCHEMA public TO public`);

  const remaining = await prisma.$queryRawUnsafe<{ table_name: string }[]>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
  );
  console.log(`Done. Public schema now has ${remaining.length} table(s).`);
  console.log('Next: trigger a Render redeploy. The pre-deploy `prisma migrate deploy` will apply all 20 migrations from scratch.');

  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
