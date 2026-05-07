import {
  Controller,
  Get,
  Patch,
  Post,
  Delete,
  Param,
  Body,
  Req,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiProperty, ApiResponse } from '@nestjs/swagger';
import type { Request } from 'express';
import { Prisma } from 'src/generated/prisma/client';
import { Roles } from 'src/auth/roles.decorator';
import { OrganizationsService } from './organizations.service';
import { StorageService } from 'src/storage/storage.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { CustomDomainService } from 'src/storefronts/custom-domain.service';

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
  async updateProfile(@Req() req: Request, @Body() body: { brandProfile: Record<string, unknown> }): Promise<BrandProfileResponse> {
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
    return parts.length === 2
      && BrandController.LOGO_SHAPES.includes(parts[0])
      && BrandController.LOGO_MODES.includes(parts[1]);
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

  /** Get the org's storefront config */
  @Get('storefront')
  async getStorefront(@Req() req: Request) {
    const storefront = await this.prisma.storefront.findUnique({
      where: { organizationId: req.organization!.id },
    });
    return storefront ?? { isLive: false, subdomain: null, theme: null };
  }

  /** Update storefront config */
  @Patch('storefront')
  @Roles('org:admin')
  async updateStorefront(
    @Req() req: Request,
    @Body() body: {
      subdomain?: string
      customDomain?: string
      theme?: Record<string, unknown>
      seoTitle?: string
      seoDescription?: string
      faviconUrl?: string
      isLive?: boolean
    },
  ) {
    const orgId = req.organization!.id;
    const data: Record<string, unknown> = {};
    if (body.subdomain !== undefined) data.subdomain = body.subdomain;
    if (body.customDomain !== undefined) data.customDomain = body.customDomain;
    if (body.theme !== undefined) data.theme = body.theme;
    if (body.seoTitle !== undefined) data.seoTitle = body.seoTitle;
    if (body.seoDescription !== undefined) data.seoDescription = body.seoDescription;
    if (body.faviconUrl !== undefined) data.faviconUrl = body.faviconUrl;
    if (body.isLive !== undefined) data.isLive = body.isLive;

    return this.prisma.storefront.upsert({
      where: { organizationId: orgId },
      create: {
        organizationId: orgId,
        subdomain: (body.subdomain as string) ?? orgId,
        ...data,
      },
      update: data,
    });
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
