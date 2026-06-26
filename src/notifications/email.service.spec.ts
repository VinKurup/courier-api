import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { EmailService } from './email.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { ResendClient } from './resend.client';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
import { AttributionService } from 'src/attribution/attribution.service';
import { NOTIFICATION_QUEUE } from 'src/queues/queues.module';

function makePrismaMock() {
  return { storefront: { findUnique: vi.fn() } };
}

async function buildService(prisma: ReturnType<typeof makePrismaMock>) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      EmailService,
      { provide: PrismaService, useValue: prisma },
      { provide: ResendClient, useValue: { send: vi.fn() } },
      { provide: LoyaltyService, useValue: {} },
      { provide: AttributionService, useValue: { buildLink: vi.fn() } },
      { provide: getQueueToken(NOTIFICATION_QUEUE), useValue: { add: vi.fn() } },
    ],
  }).compile();
  return moduleRef.get(EmailService);
}

describe('EmailService.buildReviewUrl', () => {
  const ORIG = { ...process.env };
  afterEach(() => { process.env = { ...ORIG }; });

  it('dev: injects the subdomain into STOREFRONT_PUBLIC_BASE (scheme + port preserved)', async () => {
    process.env.STOREFRONT_PUBLIC_BASE = 'http://localhost:5174';
    delete process.env.REVIEW_TOKEN_SECRET;
    const prisma = makePrismaMock();
    prisma.storefront.findUnique.mockResolvedValue({ subdomain: 'saigon-taste', customDomain: null });
    const service = await buildService(prisma);
    const url = await (service as any).buildReviewUrl('org_1', 'order_1');
    expect(url).toBe('http://saigon-taste.localhost:5174/review');
  });

  it('prod: subdomain on the prod base, with a token when the secret is set', async () => {
    process.env.STOREFRONT_PUBLIC_BASE = 'https://runyourtable.com';
    process.env.REVIEW_TOKEN_SECRET = 'test-secret';
    const prisma = makePrismaMock();
    prisma.storefront.findUnique.mockResolvedValue({ subdomain: 'joes', customDomain: null });
    const service = await buildService(prisma);
    const url = await (service as any).buildReviewUrl('org_1', 'order_1');
    expect(url).toMatch(/^https:\/\/joes\.runyourtable\.com\/review\?t=.+/);
  });

  it('prefers a custom domain (always https), omitting the token when unset', async () => {
    process.env.STOREFRONT_PUBLIC_BASE = 'http://localhost:5174';
    delete process.env.REVIEW_TOKEN_SECRET;
    const prisma = makePrismaMock();
    prisma.storefront.findUnique.mockResolvedValue({ subdomain: 'joes', customDomain: 'joesburgers.ca' });
    const service = await buildService(prisma);
    const url = await (service as any).buildReviewUrl('org_1', 'order_1');
    expect(url).toBe('https://joesburgers.ca/review');
  });

  it('returns null when the org has no storefront', async () => {
    const prisma = makePrismaMock();
    prisma.storefront.findUnique.mockResolvedValue(null);
    const service = await buildService(prisma);
    expect(await (service as any).buildReviewUrl('org_1', 'order_1')).toBeNull();
  });
});
