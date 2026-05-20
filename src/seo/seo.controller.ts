import { Controller, Get, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from 'src/auth/public.decorator';
import { SeoService } from './seo.service';

/**
 * Public crawler-facing endpoints. Mounted at the root (excluded from the
 * /v1 API prefix) so they live where spec-compliant crawlers expect:
 * /robots.txt, /sitemap.xml. The sitemap-index covers every live tenant so
 * the marketing site's robots.txt can point to one URL to bootstrap discovery.
 */
@Controller()
export class SeoController {
  constructor(private readonly seo: SeoService) {}

  @Get('robots.txt')
  @Public()
  async robots(@Req() req: Request, @Res() res: Response) {
    const txt = await this.seo.buildRobotsTxt(req.headers.host ?? '', req.protocol);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('text/plain').send(txt);
  }

  @Get('sitemap.xml')
  @Public()
  async sitemap(@Req() req: Request, @Res() res: Response) {
    const xml = await this.seo.buildSitemap(req.headers.host ?? '', req.protocol);
    if (!xml) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('application/xml').send(xml);
  }

  @Get('sitemap-index.xml')
  @Public()
  async sitemapIndex(@Req() req: Request, @Res() res: Response) {
    const xml = await this.seo.buildSitemapIndex(req.protocol);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('application/xml').send(xml);
  }
}
