import {
  Controller,
  Get,
  Patch,
  Post,
  Delete,
  Param,
  Body,
  Query,
  Req,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiProperty, ApiResponse } from '@nestjs/swagger';
import type { Request } from 'express';
import { Prisma, StorefrontAssetKind } from 'src/generated/prisma/client';
import { Roles } from 'src/auth/roles.decorator';
import { OrganizationsService } from './organizations.service';
import { StorageService } from 'src/storage/storage.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { CustomDomainService } from 'src/storefronts/custom-domain.service';
import { IngestionService } from 'src/storefronts/ingestion/ingestion.service';
import { StorefrontsService, type StorefrontContentPatch } from 'src/storefronts/storefronts.service';
import { resolveThemeFonts } from 'src/storefronts/fonts/font-catalog';

class BrandResponse {
  @ApiProperty({ type: Object, nullable: true })
  brandProfile: unknown;
  @ApiProperty({ type: Object, nullable: true })
  assets: unknown;
  @ApiProperty({ type: String, nullable: true })
  agentRules: string | null;
}

class BrandProfileResponse {
  @ApiProperty({ type: Object })
  brandProfile: unknown;
}

class AgentRulesResponse {
  @ApiProperty({ type: String, nullable: true })
  agentRules: string | null;
}

class AssetsResponse {
  @ApiProperty({ type: Object })
  assets: unknown;
}

@Controller('brand')
export class BrandController {
  constructor(
    private readonly organizationsService: OrganizationsService,
    private readonly storageService: StorageService,
    private readonly prisma: PrismaService,
    private readonly customDomainService: CustomDomainService,
    private readonly ingestionService: IngestionService,
    private readonly storefrontsService: StorefrontsService,
  ) {}

  /** Get the org's brand settings */
  @Get()
  @ApiResponse({ status: 200, type: BrandResponse })
  async getBrand(@Req() req: Request): Promise<BrandResponse> {
    const org = await this.organizationsService.findOne({ id: req.organization!.id });
    return {
      brandProfile: org?.brandProfile ?? null,
      assets: org?.assets ?? null,
      agentRules: org?.agentRules ?? null,
    };
  }

  /** Update brand profile (theme, colors, font) */
  @Patch('profile')
  @Roles('org:admin')
  @ApiResponse({ status: 200, type: BrandProfileResponse })
  async updateProfile(
    @Req() req: Request,
    @Body() body: { brandProfile: Record<string, unknown> },
  ): Promise<BrandProfileResponse> {
    const org = await this.organizationsService.update({
      where: { id: req.organization!.id },
      data: { brandProfile: body.brandProfile as unknown as Prisma.InputJsonValue },
    });
    return { brandProfile: org.brandProfile };
  }

  /** Update agent rules (free text) */
  @Patch('rules')
  @Roles('org:admin')
  @ApiResponse({ status: 200, type: AgentRulesResponse })
  async updateRules(@Req() req: Request, @Body() body: { agentRules: string | null }): Promise<AgentRulesResponse> {
    const org = await this.organizationsService.update({
      where: { id: req.organization!.id },
      data: { agentRules: body.agentRules },
    });
    return { agentRules: org.agentRules };
  }

  private static readonly MAX_LOGO_SIZE = 2 * 1024 * 1024; // 2 MB
  private static readonly ALLOWED_MIMES = ['image/png', 'image/jpeg', 'image/svg+xml', 'image/webp'];
  private static readonly LOGO_SHAPES = ['square', 'wide'];
  private static readonly LOGO_MODES = ['dark', 'light'];

  /** Validate variant key is shape-mode format, e.g. "default-dark" */
  private static isValidLogoVariant(variant: string): boolean {
    const parts = variant.split('-');
    return (
      parts.length === 2 &&
      BrandController.LOGO_SHAPES.includes(parts[0]) &&
      BrandController.LOGO_MODES.includes(parts[1])
    );
  }

  /** Upload logo — variant is shape-mode, e.g. "square-dark", "wide-light" */
  @Post('logo')
  @Roles('org:admin')
  @UseInterceptors(FileInterceptor('file'))
  @ApiResponse({ status: 201, type: AssetsResponse })
  async uploadLogo(
    @Req() req: Request,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: { variant?: string },
  ): Promise<AssetsResponse> {
    if (!file) throw new BadRequestException('No file uploaded');
    if (file.size > BrandController.MAX_LOGO_SIZE) {
      throw new BadRequestException('Logo must be under 2 MB');
    }
    if (!BrandController.ALLOWED_MIMES.includes(file.mimetype)) {
      throw new BadRequestException('Logo must be PNG, JPEG, SVG, or WebP');
    }

    const variant = body.variant ?? 'default-dark';
    if (!BrandController.isValidLogoVariant(variant)) {
      throw new BadRequestException('Invalid variant. Use shape-mode format, e.g. "default-dark", "square-light"');
    }

    const orgId = req.organization!.id;
    const fileName = `brand/${orgId}/logo-${variant}${this.getExtension(file.originalname)}`;
    const url = await this.storageService.upload('assets', fileName, file.buffer, file.mimetype);

    const org = await this.organizationsService.findOne({ id: orgId });
    const currentAssets = (org?.assets as Record<string, unknown>) ?? {};
    const logos = { ...((currentAssets.logos as Record<string, string>) ?? {}), [variant]: url };

    const updatedOrg = await this.organizationsService.update({
      where: { id: orgId },
      data: { assets: { ...currentAssets, logos } as unknown as Prisma.InputJsonValue },
    });

    return { assets: updatedOrg.assets };
  }

  /** Delete a logo variant */
  @Delete('logo/:variant')
  @Roles('org:admin')
  @ApiResponse({ status: 200, type: AssetsResponse })
  async deleteLogo(@Req() req: Request, @Param('variant') variant: string): Promise<AssetsResponse> {
    if (!BrandController.isValidLogoVariant(variant)) {
      throw new BadRequestException('Invalid variant. Use shape-mode format, e.g. "default-dark", "square-light"');
    }

    const orgId = req.organization!.id;
    const org = await this.organizationsService.findOne({ id: orgId });
    const currentAssets = (org?.assets as Record<string, unknown>) ?? {};
    const logos = { ...((currentAssets.logos as Record<string, string>) ?? {}) };
    delete logos[variant];

    const updatedOrg = await this.organizationsService.update({
      where: { id: orgId },
      data: { assets: { ...currentAssets, logos } as unknown as Prisma.InputJsonValue },
    });

    return { assets: updatedOrg.assets };
  }

  /**
   * Get the org's storefront config. The response merges any pending draft
   * over published values so the dashboard always renders the working state.
   * `hasDraft` / `draftUpdatedAt` drive the "Unpublished changes" banner.
   */
  @Get('storefront')
  async getStorefront(@Req() req: Request) {
    const orgId = req.organization!.id;
    const sf = await this.prisma.storefront.findUnique({ where: { organizationId: orgId } });
    if (!sf) return { isLive: false, subdomain: null, theme: null, hasDraft: false };
    const merged = await this.storefrontsService.getEffectiveStorefront(orgId);
    // Attach the server's font verdict so the builder can warn when a stored
    // font (e.g. an imported Adobe Font) isn't one the platform can render.
    const theme = merged?.theme
      ? { ...(merged.theme as Record<string, unknown>), resolvedFonts: resolveThemeFonts(merged.theme) }
      : merged?.theme;
    return {
      ...merged,
      theme,
      hasDraft: sf.draft !== null,
      draftUpdatedAt: sf.draftUpdatedAt,
    };
  }

  /**
   * Update storefront config. Content fields (theme, sections, header, footer,
   * seo, favicon) flow through the draft. Settings (subdomain, customDomain,
   * isLive) update published directly because they're configuration, not
   * content the operator needs to review before customers see it.
   */
  @Patch('storefront')
  @Roles('org:admin')
  async updateStorefront(
    @Req() req: Request,
    @Body()
    body: {
      subdomain?: string;
      customDomain?: string;
      theme?: Record<string, unknown>;
      sections?: Array<{ id: string; type: string; props: Record<string, unknown> }>;
      header?: Record<string, unknown> | null;
      footer?: Record<string, unknown> | null;
      seoTitle?: string;
      seoDescription?: string;
      faviconUrl?: string;
      isLive?: boolean;
    },
  ) {
    const orgId = req.organization!.id;

    const patch: StorefrontContentPatch = {};
    if (body.theme !== undefined) patch.theme = body.theme;
    if (body.sections !== undefined) patch.sections = body.sections;
    if (body.header !== undefined) patch.header = body.header;
    if (body.footer !== undefined) patch.footer = body.footer;
    if (body.seoTitle !== undefined) patch.seoTitle = body.seoTitle;
    if (body.seoDescription !== undefined) patch.seoDescription = body.seoDescription;
    if (body.faviconUrl !== undefined) patch.faviconUrl = body.faviconUrl;

    if (Object.keys(patch).length > 0) {
      await this.storefrontsService.applyDraftPatch(orgId, patch);
    }

    const settings: Record<string, unknown> = {};
    if (body.subdomain !== undefined) settings.subdomain = body.subdomain;
    if (body.customDomain !== undefined) settings.customDomain = body.customDomain;
    if (body.isLive !== undefined) settings.isLive = body.isLive;

    if (Object.keys(settings).length > 0) {
      await this.prisma.storefront.upsert({
        where: { organizationId: orgId },
        create: {
          organizationId: orgId,
          subdomain: (body.subdomain as string) ?? orgId,
          ...settings,
        },
        update: settings,
      });
    }

    return this.getStorefront(req);
  }

  /** Promote the storefront's draft to published. Idempotent if no draft. */
  @Post('storefront/publish')
  @Roles('org:admin')
  async publishStorefront(@Req() req: Request) {
    const orgId = req.organization!.id;
    await this.storefrontsService.publishDraft(orgId);
    return this.getStorefront(req);
  }

  /** Drop any pending draft and snap the operator preview back to published. */
  @Post('storefront/discard')
  @Roles('org:admin')
  async discardStorefrontDraft(@Req() req: Request) {
    const orgId = req.organization!.id;
    await this.storefrontsService.discardDraft(orgId);
    return this.getStorefront(req);
  }

  /**
   * Mint a short-lived preview token for embedding the org's draft storefront
   * in an iframe on the tenant subdomain. The dashboard navigates the iframe
   * to `<tenant-host>/preview?token=<token>`; the public preview endpoint
   * resolves the token back to this org and returns the draft data.
   */
  @Post('storefront/preview-token')
  async mintStorefrontPreviewToken(@Req() req: Request): Promise<{ token: string; ttlSeconds: number }> {
    const orgId = req.organization!.id;
    const token = await this.storefrontsService.mintPreviewToken(orgId);
    return { token, ttlSeconds: 60 * 60 };
  }

  // ─── Storefront asset library ────────────────────────────────────────────
  // Populated by IngestSiteFromUrl. The dev picks from these in the storefront
  // builder UI to compose sections; the agent reads from here when adding
  // sections post-onboarding.

  private static readonly VALID_ASSET_KINDS = ['IMAGE', 'COLOR', 'FONT', 'TEXT'] as const;

  /** List storefront assets in this org's library. */
  @Get('storefront/assets')
  async listStorefrontAssets(
    @Req() req: Request,
    @Query('kind') kind?: string,
    @Query('includeHidden') includeHidden?: string,
    @Query('limit') limit?: string,
  ) {
    const orgId = req.organization!.id;
    if (kind && !BrandController.VALID_ASSET_KINDS.includes(kind as StorefrontAssetKind)) {
      throw new BadRequestException(`Invalid kind. Use one of: ${BrandController.VALID_ASSET_KINDS.join(', ')}`);
    }
    const take = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const assets = await this.prisma.storefrontAsset.findMany({
      where: {
        organizationId: orgId,
        ...(kind ? { kind: kind as StorefrontAssetKind } : {}),
        ...(includeHidden === 'true' ? {} : { hidden: false }),
      },
      orderBy: { createdAt: 'desc' },
      take,
    });
    return { count: assets.length, assets };
  }

  /** Update a storefront asset — toggle hidden, edit payload (alt text, role tag, etc). */
  @Patch('storefront/assets/:id')
  @Roles('org:admin')
  async updateStorefrontAsset(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: { hidden?: boolean; payload?: Record<string, unknown>; contextHint?: string },
  ) {
    const orgId = req.organization!.id;
    const existing = await this.prisma.storefrontAsset.findUnique({ where: { id } });
    if (!existing || existing.organizationId !== orgId) {
      throw new BadRequestException('Asset not found');
    }
    const data: Prisma.StorefrontAssetUpdateInput = {};
    if (body.hidden !== undefined) data.hidden = body.hidden;
    if (body.payload !== undefined) data.payload = body.payload as Prisma.InputJsonValue;
    if (body.contextHint !== undefined) data.contextHint = body.contextHint;
    return this.prisma.storefrontAsset.update({ where: { id }, data });
  }

  /** Hard-delete a storefront asset. Prefer PATCH { hidden: true } unless the user explicitly wants to remove it. */
  @Delete('storefront/assets/:id')
  @Roles('org:admin')
  async deleteStorefrontAsset(@Req() req: Request, @Param('id') id: string) {
    const orgId = req.organization!.id;
    const existing = await this.prisma.storefrontAsset.findUnique({ where: { id } });
    if (!existing || existing.organizationId !== orgId) {
      throw new BadRequestException('Asset not found');
    }
    await this.prisma.storefrontAsset.delete({ where: { id } });
    return { deleted: true };
  }

  // ─── Storefront ingestion (URL onboarding) ───────────────────────────────
  // The frontend kicks off an ingest job here and polls for status. Assets
  // are persisted to the library during the job's run; no apply step needed.

  /** Start an ingestion job. Returns the job row immediately; poll the status endpoint. */
  @Post('storefront/ingest')
  @Roles('org:admin')
  async startStorefrontIngest(@Req() req: Request, @Body() body: { url?: string }) {
    const url = body.url?.trim();
    if (!url) throw new BadRequestException('Missing "url"');
    try {
      // Throws if URL is invalid; cheaper than letting the crawler fail.
      new URL(url);
    } catch {
      throw new BadRequestException('Invalid URL');
    }
    const orgId = req.organization!.id;
    return this.ingestionService.start(orgId, url);
  }

  /** Get the status of an ingestion job. Returns immediately (frontend polls). */
  @Get('storefront/ingest/:jobId')
  async getStorefrontIngestJob(@Req() req: Request, @Param('jobId') jobId: string) {
    const orgId = req.organization!.id;
    return this.ingestionService.getJob(orgId, jobId);
  }

  // ─── Custom domain (Cloudflare for SaaS) ─────────────────────────────────

  /**
   * Connect a custom domain to this org's storefront. Registers the hostname
   * with Cloudflare for SaaS and persists the CF hostname ID + status. Returns
   * the CNAME instructions the restaurant needs to set at their DNS provider.
   */
  @Post('storefront/custom-domain')
  @Roles('org:admin')
  async connectCustomDomain(@Req() req: Request, @Body() body: { domain?: string }) {
    const domain = body.domain?.trim().toLowerCase();
    if (!domain) throw new BadRequestException('Missing "domain"');
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
      throw new BadRequestException('Invalid domain format');
    }
    if (!this.customDomainService.isConfigured()) {
      throw new BadRequestException(
        'Cloudflare for SaaS is not configured on this server (CF_ZONE_ID, CF_API_TOKEN, CF_FALLBACK_HOSTNAME).',
      );
    }

    const orgId = req.organization!.id;
    const result = await this.customDomainService.register(domain);

    await this.prisma.storefront.upsert({
      where: { organizationId: orgId },
      create: {
        organizationId: orgId,
        subdomain: orgId,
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

    return {
      domain,
      status: result.status,
      instructions: {
        recordType: 'CNAME',
        name: domain,
        target: result.cnameTarget,
        ttl: 'Auto',
        note: `At your DNS provider, add a CNAME record from ${domain} to ${result.cnameTarget}. SSL is provisioned automatically once DNS resolves; allow up to 15 minutes.`,
      },
    };
  }

  /** Re-poll Cloudflare for current cert status; persist if it changed. */
  @Get('storefront/custom-domain/status')
  async getCustomDomainStatus(@Req() req: Request) {
    const orgId = req.organization!.id;
    const sf = await this.prisma.storefront.findUnique({ where: { organizationId: orgId } });
    if (!sf?.customDomain || !sf.customDomainCfHostnameId) {
      return { connected: false };
    }
    if (!this.customDomainService.isConfigured()) {
      return { connected: true, domain: sf.customDomain, status: { phase: sf.customDomainStatus } };
    }

    const status = await this.customDomainService.getStatus(sf.customDomainCfHostnameId);
    if (status.phase !== sf.customDomainStatus) {
      await this.prisma.storefront.update({
        where: { organizationId: orgId },
        data: { customDomainStatus: status.phase, customDomainCheckedAt: new Date() },
      });
    }
    return {
      connected: true,
      domain: sf.customDomain,
      status,
      cnameTarget: this.customDomainService.cnameTarget(),
    };
  }

  /** Remove the CF hostname registration and clear the local fields. */
  @Delete('storefront/custom-domain')
  @Roles('org:admin')
  async disconnectCustomDomain(@Req() req: Request) {
    const orgId = req.organization!.id;
    const sf = await this.prisma.storefront.findUnique({ where: { organizationId: orgId } });
    if (!sf?.customDomainCfHostnameId) return { disconnected: false };

    if (this.customDomainService.isConfigured()) {
      try {
        await this.customDomainService.unregister(sf.customDomainCfHostnameId);
      } catch {
        // Continue clearing local state even if CF cleanup fails — operator can retry.
      }
    }

    await this.prisma.storefront.update({
      where: { organizationId: orgId },
      data: {
        customDomain: null,
        customDomainCfHostnameId: null,
        customDomainStatus: null,
        customDomainCheckedAt: null,
      },
    });
    return { disconnected: true };
  }

  private getExtension(filename: string): string {
    const ext = filename.split('.').pop()?.toLowerCase();
    if (ext && ['png', 'jpg', 'jpeg', 'svg', 'webp'].includes(ext)) return `.${ext}`;
    return '.png';
  }
}
