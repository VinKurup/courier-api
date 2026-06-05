/**
 * End-to-end smoke test for the SEO endpoints + HTML injection.
 *
 * Boots a real NestExpressApplication wired exactly like main.ts (global
 * prefix exclusions, useStaticAssets + catch-all middleware) but with the
 * storefront data layer mocked, so the test runs without a DB.
 *
 * Catches regressions in: route exclusion from /v1 prefix, middleware
 * registration order, dist-path resolution, and the renderer wiring.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { resolve } from 'node:path';
import { PrismaService } from 'src/prisma/prisma.service';
import { StorefrontsService } from 'src/storefronts/storefronts.service';
import { SeoController } from './seo.controller';
import { SeoService } from './seo.service';
import { SpaFallbackFilter } from './spa-fallback.filter';

const TENANT_HOST = 'joes.runyourtable.com';
const CUSTOM_DOMAIN_HOST = 'janesdiner.ca';

const tenantStorefront = {
  id: 'sf_1',
  organizationId: 'org_1',
  subdomain: 'joes',
  customDomain: null,
  seoTitle: "Joe's Burgers",
  seoDescription: 'Hand-pressed burgers in Edmonton.',
  faviconUrl: null,
  theme: { heroImageUrl: 'https://cdn.example.com/hero.jpg' },
  updatedAt: new Date('2026-05-19T00:00:00Z'),
  isLive: true,
};

const tenantRestaurant = {
  id: 'rest_1',
  name: "Joe's Burgers",
  address: '123 Main St',
  address2: null,
  city: 'Edmonton',
  province: 'AB',
  postalCode: 'T5J 0K1',
  country: 'CA',
  lat: 53.5461,
  lng: -113.4938,
  phone: '+17801234567',
  email: null,
  acceptsReservations: true,
};

// A second tenant on its own custom domain (proxied through the edge worker,
// which arrives at the API as X-Forwarded-Host: janesdiner.ca).
const customStorefront = {
  ...tenantStorefront,
  id: 'sf_2',
  organizationId: 'org_2',
  subdomain: 'janes',
  customDomain: CUSTOM_DOMAIN_HOST,
  seoTitle: "Jane's Diner",
  seoDescription: 'Classic diner fare in Calgary.',
};

const customRestaurant = {
  ...tenantRestaurant,
  id: 'rest_2',
  name: "Jane's Diner",
  city: 'Calgary',
};

const tenantMenu = [
  {
    name: 'Burgers',
    description: 'Made fresh',
    items: [
      {
        item: {
          name: 'Classic',
          description: '6oz beef patty',
          priceInCents: 1299,
          imageUrl: null,
        },
      },
    ],
  },
];

const storefrontsMock: Partial<StorefrontsService> = {
  async findByHost(rawHost: string) {
    const host = rawHost.toLowerCase().split(':')[0];
    if (host === TENANT_HOST) {
      return { storefront: tenantStorefront, restaurant: tenantRestaurant, menu: tenantMenu } as never;
    }
    if (host === CUSTOM_DOMAIN_HOST) {
      return { storefront: customStorefront, restaurant: customRestaurant, menu: tenantMenu } as never;
    }
    return null;
  },
};

const prismaMock: Partial<PrismaService> = {
  // Used by buildSitemapIndex + tryRenderTenantHtml.operatingHour lookup.
  // Only the fields/methods touched by SeoService need to exist.
  storefront: {
    findMany: async () => [
      { subdomain: 'joes', customDomain: null, updatedAt: new Date('2026-05-19') },
      { subdomain: 'janes', customDomain: 'janesdiner.ca', updatedAt: new Date('2026-05-18') },
    ],
  } as never,
  operatingHour: {
    findMany: async () => [
      { dayOfWeek: 'MONDAY', openTime: '11:00', closeTime: '22:00' },
      { dayOfWeek: 'SATURDAY', openTime: '10:00', closeTime: '23:00' },
    ],
  } as never,
};

@Module({
  controllers: [SeoController],
  providers: [
    SeoService,
    { provide: PrismaService, useValue: prismaMock },
    { provide: StorefrontsService, useValue: storefrontsMock },
  ],
})
class TestSeoModule {}

describe('SEO endpoints (integration)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    process.env.STOREFRONT_BASE_DOMAIN = 'runyourtable.com';
    // Point at a committed fixture shell, not the real storefront-web/dist —
    // that sibling repo isn't checked out or built in CI, which 404s the
    // catch-all. The fixture honours the same SEO contract (marker + root +
    // hashed asset), so this exercises the same wiring without a cross-repo build.
    process.env.STOREFRONT_DIST_PATH = resolve(__dirname, '__fixtures__/storefront-dist');

    app = await NestFactory.create<NestExpressApplication>(TestSeoModule, { logger: false });
    // Mirror main.ts: trust the first proxy hop so req.hostname / req.protocol
    // read X-Forwarded-Host / X-Forwarded-Proto from the edge.
    app.set('trust proxy', 1);
    app.setGlobalPrefix('v1', {
      exclude: ['robots.txt', 'sitemap.xml', 'sitemap-index.xml'],
    });

    const seo = app.get(SeoService);
    if (seo.hasDistPath()) {
      app.useStaticAssets(process.env.STOREFRONT_DIST_PATH, { index: false });
      app.useGlobalFilters(new SpaFallbackFilter(seo));
    }
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  describe('GET /robots.txt', () => {
    it('returns tenant-friendly robots for a known tenant host', async () => {
      const res = await request(app.getHttpServer()).get('/robots.txt').set('Host', TENANT_HOST);
      expect(res.status).toBe(200);
      expect(res.text).toContain('Allow: /');
      expect(res.text).toContain('Disallow: /sign-in');
      expect(res.text).toContain(`Sitemap: http://${TENANT_HOST}/sitemap.xml`);
    });

    it('disallows everything for unknown hosts', async () => {
      const res = await request(app.getHttpServer()).get('/robots.txt').set('Host', 'api.runyourtable.com');
      expect(res.status).toBe(200);
      expect(res.text).toContain('Disallow: /');
      expect(res.text).not.toContain('Allow: /');
    });
  });

  describe('GET /sitemap.xml', () => {
    it('returns the tenant sitemap with home, menu, and /book when reservations enabled', async () => {
      const res = await request(app.getHttpServer()).get('/sitemap.xml').set('Host', TENANT_HOST);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('xml');
      expect(res.text).toContain(`<loc>http://${TENANT_HOST}/</loc>`);
      expect(res.text).toContain(`<loc>http://${TENANT_HOST}/menu</loc>`);
      expect(res.text).toContain(`<loc>http://${TENANT_HOST}/book</loc>`);
    });

    it('returns 404 for unknown hosts', async () => {
      const res = await request(app.getHttpServer()).get('/sitemap.xml').set('Host', 'api.runyourtable.com');
      expect(res.status).toBe(404);
    });
  });

  describe('GET /sitemap-index.xml', () => {
    it('lists every live tenant with the correct host resolution', async () => {
      const res = await request(app.getHttpServer()).get('/sitemap-index.xml');
      expect(res.status).toBe(200);
      expect(res.text).toContain('<loc>http://joes.runyourtable.com/sitemap.xml</loc>');
      expect(res.text).toContain('<loc>http://janesdiner.ca/sitemap.xml</loc>');
    });
  });

  describe('SPA catch-all (HTML injection)', () => {
    it('serves the SPA shell with injected SEO for a tenant home page', async () => {
      const res = await request(app.getHttpServer()).get('/').set('Host', TENANT_HOST).set('Accept', 'text/html');
      expect(res.status).toBe(200);
      expect(res.text).toContain('<title>Joe&#39;s Burgers</title>');
      expect(res.text).toContain('<meta name="description" content="Hand-pressed burgers in Edmonton."');
      expect(res.text).toContain('<meta property="og:image" content="https://cdn.example.com/hero.jpg"');
      expect(res.text).toContain('"@type":"Restaurant"');
      expect(res.text).toContain('"@type":"BreadcrumbList"');
      // Must still include the SPA's <div id="root"></div> for hydration.
      expect(res.text).toContain('<div id="root"></div>');
      // Marker must be gone (replaced).
      expect(res.text).not.toContain('<!-- SEO_HEAD -->');
    });

    it('emits Menu JSON-LD only on /menu', async () => {
      const home = await request(app.getHttpServer()).get('/').set('Host', TENANT_HOST).set('Accept', 'text/html');
      const menu = await request(app.getHttpServer()).get('/menu').set('Host', TENANT_HOST).set('Accept', 'text/html');
      expect(home.text).not.toContain('"@type":"Menu"');
      expect(menu.text).toContain('"@type":"Menu"');
      expect(menu.text).toContain('"price":"12.99"');
      expect(menu.text).toContain('<title>Order Online — Joe&#39;s Burgers</title>');
    });

    it('falls through to 404 for unknown tenant hosts', async () => {
      const res = await request(app.getHttpServer())
        .get('/')
        .set('Host', 'unknown.runyourtable.com')
        .set('Accept', 'text/html');
      expect(res.status).toBe(404);
    });

    it('serves bundled JS via static middleware (not through HTML injection)', async () => {
      // Pick the JS asset out of the built dist (filename has a content hash).
      const shellRes = await request(app.getHttpServer()).get('/').set('Host', TENANT_HOST).set('Accept', 'text/html');
      const match = shellRes.text.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/);
      expect(match).not.toBeNull();
      const jsPath = `/assets/${match![1]}`;
      const jsRes = await request(app.getHttpServer()).get(jsPath).set('Host', TENANT_HOST);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers['content-type']).toContain('javascript');
    });
  });

  // Custom-domain tenants reach the API through the edge worker, which rewrites
  // the Host to api.runyourtable.com and forwards the real host in
  // X-Forwarded-Host. These assert SEO parity with subdomain tenants on that path.
  describe('custom domain via X-Forwarded-Host', () => {
    const proxied = (path: string) =>
      request(app.getHttpServer())
        .get(path)
        .set('Host', 'api.runyourtable.com')
        .set('X-Forwarded-Host', CUSTOM_DOMAIN_HOST);

    it('serves tenant robots.txt resolved from the forwarded host', async () => {
      const res = await proxied('/robots.txt');
      expect(res.status).toBe(200);
      expect(res.text).toContain('Allow: /');
      expect(res.text).toContain(`Sitemap: http://${CUSTOM_DOMAIN_HOST}/sitemap.xml`);
    });

    it('serves the tenant sitemap on the forwarded host', async () => {
      const res = await proxied('/sitemap.xml');
      expect(res.status).toBe(200);
      expect(res.text).toContain(`<loc>http://${CUSTOM_DOMAIN_HOST}/</loc>`);
      expect(res.text).toContain(`<loc>http://${CUSTOM_DOMAIN_HOST}/menu</loc>`);
    });

    it('injects SEO into the SPA shell with a canonical pointing at the custom domain', async () => {
      const res = await proxied('/').set('Accept', 'text/html');
      expect(res.status).toBe(200);
      expect(res.text).toContain('<title>Jane&#39;s Diner</title>');
      expect(res.text).toContain('"@type":"Restaurant"');
      // Canonical must be the custom domain, never api.runyourtable.com.
      expect(res.text).toContain(`<link rel="canonical" href="http://${CUSTOM_DOMAIN_HOST}/"`);
      expect(res.text).not.toContain('api.runyourtable.com');
      expect(res.text).not.toContain('<!-- SEO_HEAD -->');
    });

    it('does not treat the bare api host (no forwarded host) as a tenant', async () => {
      const res = await request(app.getHttpServer()).get('/robots.txt').set('Host', 'api.runyourtable.com');
      expect(res.status).toBe(200);
      expect(res.text).toContain('Disallow: /');
      expect(res.text).not.toContain('Allow: /');
    });
  });

  // The edge worker (static-host deployment) calls this to enrich the SPA shell.
  describe('GET /v1/seo/head (edge fragment)', () => {
    it('returns the per-tenant <head> fragment for a live tenant', async () => {
      const res = await request(app.getHttpServer()).get('/v1/seo/head').query({ host: TENANT_HOST, path: '/menu' });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('html');
      expect(res.text).toContain('<title>Order Online — Joe&#39;s Burgers</title>');
      expect(res.text).toContain(`<link rel="canonical" href="http://${TENANT_HOST}/menu"`);
      expect(res.text).toContain('"@type":"Menu"');
      // Fragment only — not a full document.
      expect(res.text).not.toContain('<div id="root">');
      expect(res.text).not.toContain('<!-- SEO_HEAD -->');
    });

    it('returns 204 for a non-tenant host', async () => {
      const res = await request(app.getHttpServer())
        .get('/v1/seo/head')
        .query({ host: 'api.runyourtable.com', path: '/' });
      expect(res.status).toBe(204);
      expect(res.text).toBe('');
    });

    it('falls back to X-Forwarded-Host when no ?host= is given', async () => {
      const res = await request(app.getHttpServer())
        .get('/v1/seo/head')
        .set('Host', 'api.runyourtable.com')
        .set('X-Forwarded-Host', CUSTOM_DOMAIN_HOST);
      expect(res.status).toBe(200);
      expect(res.text).toContain(`<link rel="canonical" href="http://${CUSTOM_DOMAIN_HOST}/"`);
    });
  });
});
