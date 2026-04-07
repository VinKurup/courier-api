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

  private getExtension(filename: string): string {
    const ext = filename.split('.').pop()?.toLowerCase();
    if (ext && ['png', 'jpg', 'jpeg', 'svg', 'webp'].includes(ext)) return `.${ext}`;
    return '.png';
  }
}
