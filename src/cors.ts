import { Logger } from '@nestjs/common';
import type { PrismaService } from './prisma/prisma.service';

const logger = new Logger('CORS');

/**
 * Build a dynamic CORS origin checker.
 *
 * Allowed origins:
 *  1. Any subdomain of STOREFRONT_BASE_DOMAIN (e.g. *.runyourtable.com)
 *  2. Any customDomain registered in the Storefront table
 *  3. Explicit extra origins from CORS_ALLOWED_ORIGINS env var (comma-separated)
 *  4. In non-production, localhost on any port
 *
 * Custom domains are cached and refreshed every 60 seconds so the
 * per-request check is a Set lookup, not a DB query.
 */
export function buildCorsOriginChecker(prisma: PrismaService) {
  const baseDomain = process.env.STOREFRONT_BASE_DOMAIN ?? 'runyourtable.com';
  const escapedBase = baseDomain.replace(/\./g, '\\.');
  // Allow the apex (`runyourtable.com`) and any subdomain (`<sub>.runyourtable.com`),
  // with optional port for dev/preview setups.
  const subdomainPattern = new RegExp(`^https?://([\\w-]+\\.)?${escapedBase}(:\\d+)?$`);
  // Dev-only: any `<sub>.localhost[:port]`. macOS/most browsers resolve
  // `*.localhost` to 127.0.0.1 automatically, so this is the lowest-friction
  // way to exercise subdomain routing locally — no hosts file edit required.
  const localhostSubdomainPattern = /^https?:\/\/[\w-]+\.localhost(:\d+)?$/;

  const extraOrigins = new Set(
    (process.env.CORS_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

  let customDomains = new Set<string>();
  let lastRefresh = 0;
  const REFRESH_INTERVAL_MS = 60_000;

  async function refreshCustomDomains() {
    const now = Date.now();
    if (now - lastRefresh < REFRESH_INTERVAL_MS) return;
    lastRefresh = now;
    try {
      const storefronts = await prisma.storefront.findMany({
        where: { customDomain: { not: null } },
        select: { customDomain: true },
      });
      // Accept both apex and www. variants regardless of which form the operator
      // stored — browsers send Origin based on the host the customer loaded, not
      // the host we provisioned.
      customDomains = new Set(
        storefronts.flatMap((s) => {
          const apex = s.customDomain!.replace(/^www\./, '');
          const www = `www.${apex}`;
          return [`https://${apex}`, `http://${apex}`, `https://${www}`, `http://${www}`];
        }),
      );
    } catch (err) {
      logger.warn(`Failed to refresh custom domains: ${err}`);
    }
  }

  // Warm the cache at startup
  void refreshCustomDomains();

  // The cors library expects a void-returning callback, so the outer function
  // must not be async. The async work (DB refresh) runs in a fire-and-forget
  // IIFE that still awaits before invoking the node-style callback.
  return (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    void (async () => {
      // Non-browser requests (curl, mobile apps, server-to-server)
      if (!origin) return callback(null, true);

      // Localhost in development
      if (
        process.env.ALLOW_LOCALHOST_CORS === 'true' &&
        (/^https?:\/\/localhost(:\d+)?$/.test(origin) || localhostSubdomainPattern.test(origin))
      ) {
        return callback(null, true);
      }

      // Subdomain of our base domain
      if (subdomainPattern.test(origin)) {
        return callback(null, true);
      }

      // Explicit extra origins (e.g. relay-web dashboard URL)
      if (extraOrigins.has(origin)) {
        return callback(null, true);
      }

      // Custom restaurant domains from the DB
      await refreshCustomDomains();
      if (customDomains.has(origin)) {
        return callback(null, true);
      }

      logger.warn(`Blocked CORS request from origin: ${origin}`);
      callback(new Error('Not allowed by CORS'));
    })();
  };
}
