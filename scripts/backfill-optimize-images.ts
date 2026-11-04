/**
 * One-off: shrink existing storefront images in the `assets` bucket.
 *
 * Overwrites each object in place (same path, same format), so every URL that
 * already points at it — menu items, storefront sections, gallery rows — keeps
 * working. Gallery rows get their width/height refreshed.
 *
 *   npx ts-node scripts/backfill-optimize-images.ts          # dry run
 *   npx ts-node scripts/backfill-optimize-images.ts --apply  # write
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { createClient } from '@supabase/supabase-js';
import sharp from 'sharp';
import { Prisma, PrismaClient } from '../src/generated/prisma/client';
import { optimizeImage } from '../src/uploads/optimize-image';

const BUCKET = 'assets';
const ROOT = 'storefront';
const MIN_BYTES = 300 * 1024; // already-small files aren't worth touching
const APPLY = process.argv.includes('--apply');

async function main() {
  const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!);
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DIRECT_URL }) });
  const storage = supabase.storage.from(BUCKET);

  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'} against ${process.env.SUPABASE_URL}`);
  let before = 0;
  let after = 0;
  let changed = 0;

  const { data: orgDirs, error } = await storage.list(ROOT, { limit: 1000 });
  if (error) throw error;

  for (const dir of orgDirs ?? []) {
    const prefix = `${ROOT}/${dir.name}`;
    for (let offset = 0; ; offset += 1000) {
      const { data: files, error: listErr } = await storage.list(prefix, { limit: 1000, offset });
      if (listErr) throw listErr;
      if (!files?.length) break;

      for (const f of files) {
        const size = Number(f.metadata?.size ?? 0);
        const mime = String(f.metadata?.mimetype ?? '');
        if (size < MIN_BYTES) continue;

        const path = `${prefix}/${f.name}`;
        const { data: blob, error: dlErr } = await storage.download(path);
        if (dlErr || !blob) {
          console.warn(`skip ${path}: download failed (${dlErr?.message})`);
          continue;
        }
        const input = Buffer.from(await blob.arrayBuffer());
        const output = await optimizeImage(input, mime);
        if (output === input) continue;

        before += input.length;
        after += output.length;
        changed++;
        console.log(`${path}  ${kb(input.length)} -> ${kb(output.length)}`);
        if (!APPLY) continue;

        const { error: upErr } = await storage.upload(path, output, { contentType: mime, upsert: true });
        if (upErr) {
          console.warn(`  upload failed: ${upErr.message}`);
          continue;
        }

        // Gallery rows store dimensions; the stored URL carries a ?v= suffix.
        const { width, height } = await sharp(output).metadata();
        const publicUrl = storage.getPublicUrl(path).data.publicUrl;
        const rows = await prisma.storefrontAsset.findMany({
          where: { kind: 'IMAGE', payload: { path: ['url'], string_starts_with: publicUrl } },
        });
        for (const row of rows) {
          const payload = { ...(row.payload as Record<string, unknown>), width, height };
          await prisma.storefrontAsset.update({
            where: { id: row.id },
            data: { payload: payload as Prisma.InputJsonValue },
          });
        }
      }
      if (files.length < 1000) break;
    }
  }

  console.log(`\n${changed} images: ${kb(before)} -> ${kb(after)}${APPLY ? '' : ' (dry run, nothing written)'}`);
  await prisma.$disconnect();
}

function kb(n: number) {
  return `${Math.round(n / 1024)} KB`;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
