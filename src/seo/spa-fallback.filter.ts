import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { SeoService } from './seo.service';

/**
 * Catches the 404 that Nest emits when no controller matches and tries to
 * serve the storefront SPA shell with per-tenant SEO injected. Falls through
 * to a real 404 when the host isn't a live storefront, the request isn't a
 * GET for HTML, or no dist path is configured (e.g. local dev).
 *
 * Why an ExceptionFilter instead of trailing Express middleware: Nest's
 * router emits its own NotFoundException before request flow reaches any
 * `app.use()` middleware registered post-init, so a middleware-based catch-all
 * never fires. Filters run inside that flow and have full access to req/res.
 */
@Catch(NotFoundException)
export class SpaFallbackFilter implements ExceptionFilter {
  private readonly logger = new Logger(SpaFallbackFilter.name);

  constructor(private readonly seo: SeoService) {}

  async catch(exception: HttpException, host: ArgumentsHost): Promise<void> {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();

    if (this.shouldFallThrough(req)) {
      res.status(404).json(exception.getResponse());
      return;
    }

    try {
      // req.hostname resolves to X-Forwarded-Host (the tenant's real host,
      // set by the custom-domain edge worker) when `trust proxy` is on, else
      // the Host header. Without this, custom domains proxied to the API would
      // resolve to api.runyourtable.com and never match a storefront.
      const html = await this.seo.tryRenderTenantHtml(req.hostname, req.path, req.protocol);
      if (!html) {
        res.status(404).json(exception.getResponse());
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.type('html').send(html);
    } catch (err) {
      this.logger.error('SPA fallback render failed', err);
      res.status(500).json({ statusCode: 500, message: 'Internal Server Error' });
    }
  }

  private shouldFallThrough(req: Request): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return true;
    if (!req.accepts('html')) return true;
    return false;
  }
}
