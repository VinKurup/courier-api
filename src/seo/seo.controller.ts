import { Controller, Get, Query, Req, Res } from '@nestjs/common';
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
    // req.hostname honors X-Forwarded-Host (set by the custom-domain edge
    // worker) when `trust proxy` is on, falling back to the Host header for
    // subdomains hitting the API directly. See SeoService for why this matters.
    const txt = await this.seo.buildRobotsTxt(req.hostname, req.protocol);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('text/plain').send(txt);
  }

  @Get('sitemap.xml')
  @Public()
  async sitemap(@Req() req: Request, @Res() res: Response) {
    const xml = await this.seo.buildSitemap(req.hostname, req.protocol);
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

  /**
   * Per-tenant <head> fragment for the storefront edge worker. When storefronts
   * are served as a static SPA (no SEO injection at the static host), the worker
   * fetches this for HTML document requests and splices it into the shell's
   * SEO_HEAD marker — giving crawlers per-tenant title/OG/canonical/JSON-LD.
   *
   * Mounted under /v1 (internal, worker-facing). The worker passes ?host= and
   * ?path=; we fall back to req.hostname (X-Forwarded-Host aware) and req.path.
   * 204 means "not a live tenant" — the worker leaves the shell untouched.
   */
  @Get('seo/head')
  @Public()
  async seoHead(
    @Req() req: Request,
    @Res() res: Response,
    @Query('host') hostParam?: string,
    @Query('path') pathParam?: string,
  ) {
    const host = (hostParam ?? req.hostname).toString();
    const path = (pathParam ?? '/').toString();
    const fragment = await this.seo.buildSeoHead(host, path, req.protocol);
    if (fragment === null) {
      res.status(204).end();
      return;
    }
    // Short shared-cache TTL so the edge can cache per host+path; storefront
    // edits surface within the window.
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60');
    res.type('text/html').send(fragment);
  }
}
