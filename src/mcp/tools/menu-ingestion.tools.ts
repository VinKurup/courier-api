import { type McpToolKit, json, ok, err } from './tool-kit';

export function registerMenuIngestionTools(kit: McpToolKit): void {
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  MENU INGESTION — Bootstrap a menu from URL, PDF, or photo
  //  Three explicit tools so the agent can pick based on source; all
  //  return a job ID with a draft, applied via ApplyMenuIngestionDraft.
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  kit.register(
    'IngestMenuFromUrl',
    "Bootstrap a restaurant's menu by crawling a URL — typically a /menu page on the restaurant's existing website. Returns a jobId immediately (status: 'extracting'); the crawl + LLM extraction runs in the background and takes 30-180s. Call GetMenuIngestionJob with the jobId to wait for completion (long-polls ~25s). After it returns 'ready', call ApplyMenuIngestionDraft to write the categories + items.",
    {
      type: 'object' as const,
      properties: {
        restaurant_id: { type: 'string', description: 'Restaurant ID to bootstrap the menu into.' },
        url: { type: 'string', description: 'URL of the page containing the menu (e.g. https://example.com/menu).' },
      },
      required: ['restaurant_id', 'url'],
    },
    async (args, ctx) => {
      const restaurantId = args.restaurant_id as string;
      const url = args.url as string;
      if (!restaurantId) return err('Missing restaurant_id');
      if (!url) return err('Missing url');
      try {
        const job = await kit.menuIngestionService.ingestFromUrl(ctx.organization.id, restaurantId, url);
        return json({
          jobId: job.id,
          status: job.status,
          pollWith: 'GetMenuIngestionJob',
          note: 'Call GetMenuIngestionJob with this jobId to wait for extraction to finish.',
        });
      } catch (err) {
        return err(`Menu ingestion failed: ${(err as Error).message}`);
      }
    },
  );

  kit.register(
    'IngestMenuFromPdf',
    "Bootstrap a restaurant's menu from a PDF file. Pass the public URL of the uploaded PDF (e.g. from /v1/uploads/menu-source). The PDF is sent directly to a vision-capable LLM that extracts categories, items, descriptions, and prices. Returns a jobId immediately (status: 'extracting'); extraction runs in the background. Call GetMenuIngestionJob with the jobId to wait for completion. After 'ready', call ApplyMenuIngestionDraft.",
    {
      type: 'object' as const,
      properties: {
        restaurant_id: { type: 'string', description: 'Restaurant ID to bootstrap the menu into.' },
        pdf_url: { type: 'string', description: 'Public URL of the uploaded PDF menu.' },
      },
      required: ['restaurant_id', 'pdf_url'],
    },
    async (args, ctx) => {
      const restaurantId = args.restaurant_id as string;
      const pdfUrl = args.pdf_url as string;
      if (!restaurantId) return err('Missing restaurant_id');
      if (!pdfUrl) return err('Missing pdf_url');
      try {
        const job = await kit.menuIngestionService.ingestFromPdf(ctx.organization.id, restaurantId, pdfUrl);
        return json({
          jobId: job.id,
          status: job.status,
          pollWith: 'GetMenuIngestionJob',
          note: 'Call GetMenuIngestionJob with this jobId to wait for extraction to finish.',
        });
      } catch (err) {
        return err(`Menu ingestion failed: ${(err as Error).message}`);
      }
    },
  );

  kit.register(
    'IngestMenuFromImage',
    "Bootstrap a restaurant's menu from a photo or image of the menu (e.g. phone photo, screenshot). Pass the public URL of the uploaded image. The image is sent to a vision LLM that reads the menu and extracts categories, items, and prices. Returns a jobId immediately (status: 'extracting'); extraction runs in the background. Call GetMenuIngestionJob with the jobId to wait for completion. After 'ready', call ApplyMenuIngestionDraft.",
    {
      type: 'object' as const,
      properties: {
        restaurant_id: { type: 'string', description: 'Restaurant ID to bootstrap the menu into.' },
        image_url: { type: 'string', description: 'Public URL of the uploaded menu image.' },
      },
      required: ['restaurant_id', 'image_url'],
    },
    async (args, ctx) => {
      const restaurantId = args.restaurant_id as string;
      const imageUrl = args.image_url as string;
      if (!restaurantId) return err('Missing restaurant_id');
      if (!imageUrl) return err('Missing image_url');
      try {
        const job = await kit.menuIngestionService.ingestFromImage(ctx.organization.id, restaurantId, imageUrl);
        return json({
          jobId: job.id,
          status: job.status,
          pollWith: 'GetMenuIngestionJob',
          note: 'Call GetMenuIngestionJob with this jobId to wait for extraction to finish.',
        });
      } catch (err) {
        return err(`Menu ingestion failed: ${(err as Error).message}`);
      }
    },
  );

  kit.register(
    'GetMenuIngestionJob',
    "Wait for and return the result of a menu ingestion job started by IngestMenuFrom*. LONG-POLLS: the call blocks server-side for up to ~25 seconds, returning the moment the job reaches a terminal state (ready / failed / applied). On 'ready', returns the proposed categories so you can summarize them for the user before calling ApplyMenuIngestionDraft. If still extracting when the wait elapses, call this tool again with the same jobId to continue waiting.",
    {
      type: 'object' as const,
      properties: {
        jobId: { type: 'string', description: 'ID returned by IngestMenuFromUrl / Pdf / Image.' },
      },
      required: ['jobId'],
    },
    async (args, ctx) => {
      const jobId = args.jobId as string;
      if (!jobId) return err('Missing jobId');
      try {
        const job = await kit.menuIngestionService.getJob(ctx.organization.id, jobId, {
          waitForCompletion: true,
        });
        if (job.status === 'failed') {
          return json({
            jobId: job.id,
            status: 'failed',
            error: job.errorMessage ?? 'unknown error',
          });
        }
        if (job.status === 'ready' || job.status === 'applied') {
          return json({
            jobId: job.id,
            status: job.status,
            categories: job.proposedCategories,
          });
        }
        return json({
          jobId: job.id,
          status: job.status,
          note: 'Still extracting after the server-side wait. Call GetMenuIngestionJob again with the same jobId to continue waiting.',
        });
      } catch (err) {
        return err(`GetMenuIngestionJob failed: ${(err as Error).message}`);
      }
    },
  );

  kit.register(
    'ApplyMenuIngestionDraft',
    "Apply a ready menu ingestion draft to the restaurant — writes proposed categories and items to the database. Categories matching an existing name (case-insensitive) are reused; new ones are created. Items are always created (re-running creates duplicates, by design). Call this after IngestMenuFromUrl/Pdf/Image returns 'ready' and the user confirms.",
    {
      type: 'object' as const,
      properties: {
        jobId: { type: 'string', description: 'ID returned by an IngestMenuFrom* call.' },
      },
      required: ['jobId'],
    },
    async (args, ctx) => {
      const jobId = args.jobId as string;
      if (!jobId) return err('Missing jobId');
      try {
        const result = await kit.menuIngestionService.apply(ctx.organization.id, jobId);
        return ok(
          `Applied menu draft: created ${result.createdCategories} categor${result.createdCategories === 1 ? 'y' : 'ies'} and ${result.createdItems} item${result.createdItems === 1 ? '' : 's'}. Items with no extracted price were set to $0 — confirm prices with the restaurant before going live.`,
        );
      } catch (err) {
        return err(`Apply failed: ${(err as Error).message}`);
      }
    },
  );
}
