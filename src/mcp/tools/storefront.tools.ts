import type { StorefrontContentPatch } from '../../storefronts/storefronts.service';
import { type McpToolKit, json, ok, err } from './tool-kit';

export function registerStorefrontTools(kit: McpToolKit): void {
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  STOREFRONT
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  kit.register(
    'GetStorefront',
    'Get the storefront configuration for the organization.',
    {
      type: 'object' as const,
      properties: {},
    },
    async (_args, ctx) => {
      // Return the effective working state — draft on top of published —
      // so successive agent edits compound instead of stomping over each
      // other. The operator publishes when they're ready.
      const storefront = await kit.storefrontsService.getEffectiveStorefront(ctx.organization.id);
      if (!storefront) return ok('No storefront configured yet. Use UpdateStorefront to create one.');
      return json(storefront);
    },
  );

  kit.register(
    'UpdateStorefront',
    'Create or update the storefront configuration — subdomain, domain, theme, sections, SEO, live status. Sections define the page layout (hero, about, menu, etc.).',
    {
      type: 'object' as const,
      properties: {
        subdomain: {
          type: 'string',
          description: 'URL-friendly subdomain (e.g., "joes-burgers" → joes-burgers.courier.ca)',
        },
        custom_domain: { type: 'string', description: 'Custom domain (e.g., "order.joesburgers.ca")' },
        theme: {
          type: 'object',
          description: 'Global theme settings applied across all sections.',
          properties: {
            primaryColor: {
              type: 'string',
              description: 'Main brand color (hex). Used for headings, buttons, accents.',
            },
            secondaryColor: { type: 'string', description: 'Secondary brand color (hex).' },
            backgroundColor: { type: 'string', description: 'Page background color (hex).' },
            textColor: { type: 'string', description: 'Body text color (hex).' },
            accentColor: { type: 'string', description: 'Accent color for highlights, badges, CTAs (hex).' },
            headingFont: {
              type: 'string',
              description: 'Google Fonts name for headings (e.g., "Playfair Display").',
            },
            bodyFont: { type: 'string', description: 'Google Fonts name for body text (e.g., "Inter").' },
            heroImageUrl: { type: 'string', description: 'URL for the hero background image.' },
            borderRadius: {
              type: 'string',
              enum: ['none', 'sm', 'md', 'lg', 'full'],
              description: 'Border radius style for cards and buttons.',
            },
            spacing: {
              type: 'string',
              enum: ['compact', 'normal', 'spacious'],
              description: 'Overall spacing density.',
            },
            headingStyle: {
              type: 'string',
              enum: ['editorial', 'modern', 'friendly', 'classic', 'heavy'],
              description:
                'Typography voice preset applied to ALL headings/subheadings/body across every section. Bundles size, weight, case, and tracking. "editorial" = display-scale uppercase headings, dramatic (best for storytelling/heritage restaurants). "modern" = semibold tight tracking, sleek (best for contemporary/upscale). "friendly" = bold rounded (default; best for casual/family). "classic" = lighter weight, wide tracking, italic accents (best for fine dining). "heavy" = maximum-weight (font-black) oversized headings, regular case (best for loud/playful brands that want chunky, high-impact branding — pairs well with Nunito, Archivo Black, Sora). This is a brand-level choice — pick once based on the restaurant\'s identity.',
            },
          },
        },
        sections: {
          type: 'array',
          description:
            'Page sections in display order. Must include exactly one section with type "menu". Each section has a type, unique id, and props object.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Unique section ID (e.g., "hero-1", "about-1").' },
              type: {
                type: 'string',
                enum: [
                  'hero',
                  'about',
                  'featured',
                  'menu',
                  'cta',
                  'gallery',
                  'hours',
                  'footer',
                  'testimonials',
                  'faq',
                  'reservation',
                  'split_hero',
                  'full_bleed_banner',
                  'image_grid',
                  'carousel',
                ],
                description: 'Section type.',
              },
              props: {
                type: 'object',
                description:
                  'Section-specific configuration. See the storefront prompt for the full prop schema per section type (hero, about, featured, menu, cta, gallery, hours, footer, testimonials, faq, reservation, split_hero, full_bleed_banner, image_grid, carousel).',
              },
            },
            required: ['id', 'type', 'props'],
          },
        },
        seo_title: { type: 'string', description: 'Page title for SEO' },
        seo_description: { type: 'string', description: 'Meta description for SEO' },
        favicon_url: { type: 'string' },
        is_live: { type: 'boolean', description: 'Set to true to make the storefront publicly accessible' },
      },
    },
    async (args, ctx) => {
      // Settings (subdomain, customDomain, isLive) bypass the draft and go
      // straight to published — they're configuration, not content. Content
      // fields (theme, sections, seo, favicon) go through the draft so the
      // operator can review before customers see them.
      const settings: Record<string, unknown> = {};
      if (args.subdomain !== undefined) settings.subdomain = args.subdomain;
      if (args.custom_domain !== undefined) settings.customDomain = args.custom_domain;
      if (args.is_live !== undefined) settings.isLive = args.is_live;

      const patch: StorefrontContentPatch = {};
      if (args.theme !== undefined) patch.theme = args.theme;
      if (args.sections !== undefined) patch.sections = args.sections;
      if (args.seo_title !== undefined) patch.seoTitle = args.seo_title;
      if (args.seo_description !== undefined) patch.seoDescription = args.seo_description;
      if (args.favicon_url !== undefined) patch.faviconUrl = args.favicon_url;

      let storefront =
        Object.keys(patch).length > 0
          ? await kit.storefrontsService.applyDraftPatch(ctx.organization.id, patch)
          : await kit.prisma.storefront.findUnique({ where: { organizationId: ctx.organization.id } });

      if (Object.keys(settings).length > 0) {
        storefront = await kit.prisma.storefront.upsert({
          where: { organizationId: ctx.organization.id },
          create: {
            organizationId: ctx.organization.id,
            subdomain: (args.subdomain as string) ?? ctx.organization.id,
            ...settings,
          },
          update: settings,
        });
      }

      const draftPending = Boolean(storefront?.draft);
      return ok(
        `Storefront updated (subdomain: ${storefront?.subdomain}, live: ${storefront?.isLive}, sections: ${Array.isArray(args.sections) ? args.sections.length : 'unchanged'})${draftPending ? '. Saved as draft — operator must click Publish to make changes visible to customers.' : ''}`,
      );
    },
  );

  kit.register(
    'UpdateStorefrontHeader',
    "Set the storefront's sticky header chrome — logo + anchor navigation that floats above the scroll. Header is SEPARATE from the sections array: it persists while customers scroll, so they can jump to the menu without scrolling. Use the IMAGE asset library (ListStorefrontAssets) to pick a logo. Each nav item's `anchor` should match a `section.id` from GetStorefront.",
    {
      type: 'object' as const,
      properties: {
        logoUrl: {
          type: 'string',
          description: 'Direct URL of the logo image. Prefer an IMAGE asset URL from the library.',
        },
        logoAssetId: {
          type: 'string',
          description:
            'Optional: ID of a StorefrontAsset (kind=IMAGE) to use as logo. The renderer resolves it to a URL.',
        },
        navItems: {
          type: 'array',
          description: 'Ordered list of header nav items. Each anchor must match an existing section id.',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              anchor: {
                type: 'string',
                description: 'A section.id from the storefront (the public page uses this as an in-page anchor).',
              },
            },
            required: ['label', 'anchor'],
          },
        },
        sticky: { type: 'boolean', description: 'Whether the header stays pinned while scrolling. Default true.' },
        layout: {
          type: 'string',
          enum: ['split', 'spread'],
          description:
            'How nav items sit relative to the logo. "split" (default): logo left, nav grouped on the right. "spread": nav items spaced evenly across the width after the logo, so there is no empty gap in the middle.',
        },
      },
    },
    async (args, ctx) => {
      // Read working state (draft on top of published) so successive header
      // edits compound, then write the result back into the draft.
      const effective = await kit.storefrontsService.getEffectiveStorefront(ctx.organization.id);
      const currentHeader = (effective?.header as Record<string, unknown>) ?? {};
      const merged: Record<string, unknown> = { ...currentHeader };
      if (args.logoUrl !== undefined) merged.logoUrl = args.logoUrl;
      if (args.logoAssetId !== undefined) merged.logoAssetId = args.logoAssetId;
      if (args.navItems !== undefined) merged.navItems = args.navItems;
      if (args.sticky !== undefined) merged.sticky = args.sticky;
      if (args.layout !== undefined) merged.layout = args.layout;
      await kit.storefrontsService.applyDraftPatch(ctx.organization.id, { header: merged });
      const navCount = Array.isArray(merged.navItems) ? (merged.navItems as unknown[]).length : 0;
      return ok(
        `Header updated (${navCount} nav items, logo: ${merged.logoUrl ? 'set' : 'none'}). Saved as draft — operator must click Publish to make changes visible.`,
      );
    },
  );

  kit.register(
    'UpdateStorefrontFooter',
    "Set the storefront's footer chrome — copyright text, social links, etc. Footer is SEPARATE from the sections array. Use the TEXT asset library (ListStorefrontAssets) to pull copyright/address text from the ingested site.",
    {
      type: 'object' as const,
      properties: {
        text: { type: 'string', description: 'Copyright or footer body text.' },
        socialLinks: {
          type: 'array',
          description: 'Social media links to display in the footer.',
          items: {
            type: 'object',
            properties: {
              platform: { type: 'string', description: 'e.g. "instagram", "facebook", "tiktok".' },
              url: { type: 'string' },
            },
            required: ['platform', 'url'],
          },
        },
        showPoweredBy: { type: 'boolean', description: 'Whether to render the "Powered by Courier" attribution.' },
      },
    },
    async (args, ctx) => {
      const effective = await kit.storefrontsService.getEffectiveStorefront(ctx.organization.id);
      const currentFooter = (effective?.footer as Record<string, unknown>) ?? {};
      const merged: Record<string, unknown> = { ...currentFooter };
      if (args.text !== undefined) merged.text = args.text;
      if (args.socialLinks !== undefined) merged.socialLinks = args.socialLinks;
      if (args.showPoweredBy !== undefined) merged.showPoweredBy = args.showPoweredBy;
      await kit.storefrontsService.applyDraftPatch(ctx.organization.id, { footer: merged });
      return ok('Footer updated. Saved as draft — operator must click Publish to make changes visible.');
    },
  );

  kit.register(
    'ConnectCustomDomain',
    'Connect a custom domain (e.g. order.theirbiz.com) to this storefront via Cloudflare for SaaS. Registers the hostname with Cloudflare, persists the registration, and returns CNAME instructions the restaurant must set at their DNS provider. SSL is provisioned automatically once DNS resolves (usually 5-15 min). Use when a restaurant says they want to use their own domain.',
    {
      type: 'object' as const,
      properties: {
        domain: {
          type: 'string',
          description: 'The custom hostname (e.g. "order.joesburgers.ca"). No protocol, no path.',
        },
      },
      required: ['domain'],
    },
    async (args, ctx) => {
      const domain = (args.domain as string)?.trim().toLowerCase();
      if (!domain) return err('Missing domain');
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
        return err('Invalid domain format');
      }
      if (!kit.customDomainService.isConfigured()) {
        return err(
          'Cloudflare for SaaS is not configured on this server. Ask the operator to set CF_ZONE_ID, CF_API_TOKEN, and CF_FALLBACK_HOSTNAME.',
        );
      }
      try {
        const result = await kit.customDomainService.register(domain);
        await kit.prisma.storefront.upsert({
          where: { organizationId: ctx.organization.id },
          create: {
            organizationId: ctx.organization.id,
            subdomain: ctx.organization.id,
            customDomain: domain,
            customDomainCfHostnameId: result.cfHostnameId,
            customDomainStatus: result.status.phase,
            customDomainCheckedAt: new Date(),
          },
          update: {
            customDomain: domain,
            customDomainCfHostnameId: result.cfHostnameId,
            customDomainStatus: result.status.phase,
            customDomainCheckedAt: new Date(),
          },
        });
        return json({
          domain,
          phase: result.status.phase,
          cnameInstructions: {
            recordType: 'CNAME',
            name: domain,
            target: result.cnameTarget,
            note: `At ${domain}'s DNS provider, add a CNAME record from ${domain} to ${result.cnameTarget}. SSL is auto-provisioned once DNS resolves; allow up to 15 minutes.`,
          },
        });
      } catch (err) {
        return err(`ConnectCustomDomain failed: ${(err as Error).message}`);
      }
    },
  );

  kit.register(
    'CheckCustomDomainStatus',
    "Re-poll Cloudflare for the current status of this storefront's custom domain. Returns one of: pending_dns (CNAME not propagated yet), pending_ssl (DNS resolved, cert being issued), active (live with SSL), error.",
    {
      type: 'object' as const,
      properties: {},
    },
    async (_args, ctx) => {
      const sf = await kit.prisma.storefront.findUnique({
        where: { organizationId: ctx.organization.id },
      });
      if (!sf?.customDomain || !sf.customDomainCfHostnameId) {
        return ok('No custom domain connected. Use ConnectCustomDomain first.');
      }
      if (!kit.customDomainService.isConfigured()) {
        return json({
          domain: sf.customDomain,
          phase: sf.customDomainStatus,
          note: 'Cloudflare for SaaS not configured on server; returning last-known status.',
        });
      }
      try {
        const status = await kit.customDomainService.getStatus(sf.customDomainCfHostnameId);
        if (status.phase !== sf.customDomainStatus) {
          await kit.prisma.storefront.update({
            where: { organizationId: ctx.organization.id },
            data: { customDomainStatus: status.phase, customDomainCheckedAt: new Date() },
          });
        }
        return json({ domain: sf.customDomain, ...status });
      } catch (err) {
        return err(`Status check failed: ${(err as Error).message}`);
      }
    },
  );

  kit.register(
    'DisconnectCustomDomain',
    'Remove the custom domain registration from Cloudflare and clear the local record. The restaurant can still reach the storefront on their *.runyourtable.com subdomain.',
    {
      type: 'object' as const,
      properties: {},
    },
    async (_args, ctx) => {
      const sf = await kit.prisma.storefront.findUnique({
        where: { organizationId: ctx.organization.id },
      });
      if (!sf?.customDomainCfHostnameId) return ok('No custom domain to disconnect.');
      if (kit.customDomainService.isConfigured()) {
        try {
          await kit.customDomainService.unregister(sf.customDomainCfHostnameId);
        } catch {
          // Continue clearing local state even if CF cleanup fails — operator can retry.
        }
      }
      await kit.prisma.storefront.update({
        where: { organizationId: ctx.organization.id },
        data: {
          customDomain: null,
          customDomainCfHostnameId: null,
          customDomainStatus: null,
          customDomainCheckedAt: null,
        },
      });
      return ok('Custom domain disconnected.');
    },
  );

  kit.register(
    'IngestSiteFromUrl',
    "Crawl a restaurant's existing website and extract reusable assets into this org's asset library: images, theme tokens (colors, fonts), and text snippets. Does NOT build or modify the storefront — the developer composes the storefront in the dashboard by picking from the library. Returns a jobId; call GetIngestionJob once to wait for completion (it long-polls ~25s). Total runtime 30-90 seconds. Menu items are NOT extracted here (the menu agent handles that). Use this when a user wants to onboard from an existing site.",
    {
      type: 'object' as const,
      properties: {
        url: {
          type: 'string',
          description: "The restaurant's existing site URL (e.g. https://joesburgers.ca). Homepage works best.",
        },
      },
      required: ['url'],
    },
    async (args, ctx) => {
      const url = args.url as string;
      if (!url) return err('Missing url');
      try {
        const job = await kit.ingestionService.start(ctx.organization.id, url);
        return json({
          jobId: job.id,
          status: job.status,
          pollWith: 'GetIngestionJob',
          note: 'Call GetIngestionJob with this jobId. Assets land in the asset library on completion; tell the user to open the storefront builder to compose the page.',
        });
      } catch (err) {
        return err(`Ingestion failed: ${(err as Error).message}`);
      }
    },
  );

  kit.register(
    'GetIngestionJob',
    "Wait for and return the result of a storefront ingestion job started by IngestSiteFromUrl. By default this LONG-POLLS: the call blocks server-side for up to ~25 seconds, returning the moment the job reaches a terminal state (ready / failed / applied). On 'ready', assets are already persisted to the org's StorefrontAsset library — query with ListStorefrontAssets. Sections are NOT proposed; composition is the developer's job. For a typical ingestion you only need to call this once or twice total.",
    {
      type: 'object' as const,
      properties: {
        jobId: { type: 'string', description: 'ID returned by IngestSiteFromUrl.' },
      },
      required: ['jobId'],
    },
    async (args, ctx) => {
      const jobId = args.jobId as string;
      if (!jobId) return err('Missing jobId');
      try {
        const job = await kit.ingestionService.getJob(ctx.organization.id, jobId, {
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
          const counts = await kit.prisma.storefrontAsset.groupBy({
            by: ['kind'],
            where: { organizationId: ctx.organization.id, ingestionJobId: jobId },
            _count: { _all: true },
          });
          const summary: Record<string, number> = { IMAGE: 0, COLOR: 0, FONT: 0, TEXT: 0 };
          for (const c of counts) summary[c.kind] = c._count._all;
          return json({
            jobId: job.id,
            status: job.status,
            theme: job.proposedTheme,
            assets: summary,
            note: 'Assets are now in the StorefrontAsset library. The developer composes the storefront in the dashboard UI; you do NOT need to call ApplyIngestedDraft or UpdateStorefront here.',
          });
        }
        // Still crawling / extracting after the server-side wait elapsed.
        // Agent should call this tool again to continue waiting.
        return json({
          jobId: job.id,
          status: job.status,
          note: 'Still working after the server-side wait. Call GetIngestionJob again with the same jobId to continue waiting.',
        });
      } catch (err) {
        return err(`GetIngestionJob failed: ${(err as Error).message}`);
      }
    },
  );

  kit.register(
    'ApplyIngestedDraft',
    "DEPRECATED for URL-onboarding. Assets from IngestSiteFromUrl are persisted to the asset library on completion — no apply step is needed; the developer composes the storefront from the library in the dashboard. This tool now just marks the job 'applied' for record-keeping. Do NOT call this when onboarding from a URL.",
    {
      type: 'object' as const,
      properties: {
        jobId: { type: 'string', description: 'ID returned by IngestSiteFromUrl.' },
      },
      required: ['jobId'],
    },
    async (args, ctx) => {
      const jobId = args.jobId as string;
      if (!jobId) return err('Missing jobId');
      try {
        await kit.ingestionService.apply(ctx.organization.id, jobId);
        return ok(
          'Job marked applied. Assets are in the library; the developer composes the storefront in the dashboard.',
        );
      } catch (err) {
        return err(`Apply failed: ${(err as Error).message}`);
      }
    },
  );

  kit.register(
    'ListStorefrontAssets',
    "List assets in this org's storefront asset library (images, theme colors/fonts, text snippets). Use this BEFORE inventing image URLs, copy, or theme values when adding or editing a storefront section — prefer real assets from the library over generation. Filterable by kind. Returns up to 200 assets per call by default.",
    {
      type: 'object' as const,
      properties: {
        kind: {
          type: 'string',
          enum: ['IMAGE', 'COLOR', 'FONT', 'TEXT'],
          description: 'Optional: filter to one asset kind.',
        },
        includeHidden: {
          type: 'boolean',
          description: 'Optional: include hidden/soft-deleted assets. Default false.',
        },
        limit: { type: 'number', description: 'Optional: max results, default 200.' },
      },
    },
    async (args, ctx) => {
      const kind = args.kind as 'IMAGE' | 'COLOR' | 'FONT' | 'TEXT' | undefined;
      const includeHidden = Boolean(args.includeHidden);
      const limit = Math.min(Math.max(Number(args.limit) || 200, 1), 500);
      const assets = await kit.prisma.storefrontAsset.findMany({
        where: {
          organizationId: ctx.organization.id,
          ...(kind ? { kind } : {}),
          ...(includeHidden ? {} : { hidden: false }),
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
      });
      return json({ count: assets.length, assets });
    },
  );

  kit.register(
    'GetStorefrontAsset',
    'Fetch a single storefront asset by ID. Returns the full payload (image URL, color hex, font family, or text content depending on kind).',
    {
      type: 'object' as const,
      properties: {
        assetId: { type: 'string', description: 'StorefrontAsset row ID.' },
      },
      required: ['assetId'],
    },
    async (args, ctx) => {
      const assetId = args.assetId as string;
      if (!assetId) return err('Missing assetId');
      const asset = await kit.prisma.storefrontAsset.findUnique({ where: { id: assetId } });
      if (!asset || asset.organizationId !== ctx.organization.id) {
        return err('Asset not found');
      }
      return json(asset);
    },
  );

  kit.register(
    'UploadImageFromUrl',
    'Download an image from a public URL and re-host it on our CDN. Returns { url, width, height } — pass all three into the storefront section props (e.g. gallery/image_grid images[].url/width/height) so the renderer can lay images out by their natural aspect ratio without cropping. Use this for any image the user pastes a URL for so the storefront does not depend on third-party CDNs.',
    {
      type: 'object' as const,
      properties: {
        url: {
          type: 'string',
          description: 'Public http(s) URL of the source image. Max 5 MB; must be JPEG/PNG/WebP/GIF/SVG.',
        },
      },
      required: ['url'],
    },
    async (args, ctx) => {
      const sourceUrl = args.url as string;
      if (!sourceUrl) return err('Missing url');
      try {
        const { url, width, height } = await kit.uploadsService.uploadFromUrl(ctx.organization.id, sourceUrl);
        return json({ url, width, height });
      } catch (err) {
        return err(`Upload failed: ${(err as Error).message}`);
      }
    },
  );
}
