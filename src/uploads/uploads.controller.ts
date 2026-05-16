import {
  BadRequestException,
  Body,
  Controller,
  Post,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import { Roles } from 'src/auth/roles.decorator';
import { UploadsService } from './uploads.service';

@Controller('uploads')
export class UploadsController {
  constructor(private readonly uploads: UploadsService) {}

  /**
   * Upload an image file for use in storefront sections (hero backgrounds,
   * gallery photos, about images, etc).
   */
  @Post('storefront-image')
  @Roles('org:admin')
  @UseInterceptors(FileInterceptor('file'))
  async uploadFile(
    @Req() req: Request,
    @UploadedFile() file: Express.Multer.File,
  ): Promise<{ url: string; width?: number; height?: number }> {
    if (!file) throw new BadRequestException('No file uploaded');
    const { url, width, height } = await this.uploads.uploadBuffer(
      req.organization!.id,
      file.buffer,
      file.mimetype,
    );
    return { url, width, height };
  }

  /**
   * Upload an image or PDF as a menu source — used by the AgentChat paperclip
   * attach UI to bootstrap a menu via the IngestMenuFrom* tools. Accepts
   * JPEG/PNG/WebP up to 20 MB and PDFs up to 20 MB.
   */
  @Post('menu-source')
  @Roles('org:admin')
  @UseInterceptors(FileInterceptor('file'))
  async uploadMenuSource(
    @Req() req: Request,
    @UploadedFile() file: Express.Multer.File,
  ): Promise<{ url: string; kind: 'pdf' | 'image' }> {
    if (!file) throw new BadRequestException('No file uploaded');
    const url = await this.uploads.uploadMenuSource(
      req.organization!.id,
      file.buffer,
      file.mimetype,
    );
    const kind = file.mimetype === 'application/pdf' ? 'pdf' : 'image';
    return { url, kind };
  }

  /**
   * Server-side fetch of a remote image URL. The image is downloaded, validated,
   * and re-hosted in our bucket so the storefront never references third-party
   * CDNs. Used by the agent and the site-ingestion pipeline.
   */
  @Post('from-url')
  @Roles('org:admin')
  async uploadFromUrl(
    @Req() req: Request,
    @Body() body: { url?: string },
  ): Promise<{ url: string; width?: number; height?: number }> {
    if (!body.url) throw new BadRequestException('Missing "url"');
    const { url, width, height } = await this.uploads.uploadFromUrl(
      req.organization!.id,
      body.url,
    );
    return { url, width, height };
  }
}
