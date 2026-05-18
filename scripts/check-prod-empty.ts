import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

async function main() {
  if (!process.env.DIRECT_URL) {
    throw new Error('DIRECT_URL not set');
  }
  console.log('Connecting to:', process.env.DIRECT_URL.replace(/:[^:@/]+@/, ':****@'));

  const adapter = new PrismaPg({ connectionString: process.env.DIRECT_URL });
  const prisma = new PrismaClient({ adapter });

  const tables = await prisma.$queryRawUnsafe<{ table_name: string }[]>(
    `SELECT table_name
       FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
  );

  if (tables.length === 0) {
    console.log('No tables in public schema. Nothing to count.');
    await prisma.$disconnect();
    return;
  }

  console.log(`Found ${tables.length} table(s). Counting rows:\n`);

  const results: { table: string; rows: number }[] = [];
  for (const { table_name } of tables) {
    const rows = await prisma.$queryRawUnsafe<{ c: bigint }[]>(
      `SELECT count(*)::bigint AS c FROM public."${table_name.replace(/"/g, '""')}"`,
    );
    results.push({ table: table_name, rows: Number(rows[0].c) });
  }

  const maxName = Math.max(...results.map((r) => r.table.length));
  for (const { table, rows } of results) {
    console.log(`  ${table.padEnd(maxName)}  ${rows}`);
  }

  const total = results.reduce((acc, r) => acc + r.rows, 0);
  console.log(`\nTotal rows across all tables: ${total}`);
  if (total > 0) {
    console.log('\n⚠️  Non-zero rows found. Do NOT run reset-prod-schema.ts without reviewing.');
  } else {
    console.log('\n✅ Prod is empty. Safe to proceed to reset-prod-schema.ts.');
  }

  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
