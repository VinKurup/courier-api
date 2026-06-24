import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { EmailService } from './email.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { ResendClient } from './resend.client';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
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
      { provide: getQueueToken(NOTIFICATION_QUEUE), useValue: { add: vi.fn() } },
    ],
  }).compile();
  return moduleRef.get(EmailService);
}

describe('EmailService.buildReviewUrl', () => {
  const ORIG = { ...process.env };
  afterEach(() => {
    process.env = { ...ORIG };
  });

  it('builds a subdomain URL with a token when the secret is set', async () => {
    process.env.STOREFRONT_BASE_DOMAIN = 'runyourtable.com';
    process.env.REVIEW_TOKEN_SECRET = 'test-secret';
    const prisma = makePrismaMock();
    prisma.storefront.findUnique.mockResolvedValue({ subdomain: 'joes', customDomain: null });
    const service = await buildService(prisma);
    const url = await (service as any).buildReviewUrl('org_1', 'order_1');
    expect(url).toMatch(/^https:\/\/joes\.runyourtable\.com\/review\?t=.+/);
  });

  it('prefers a custom domain and omits the token when the secret is unset', async () => {
    delete process.env.REVIEW_TOKEN_SECRET;
    process.env.STOREFRONT_BASE_DOMAIN = 'runyourtable.com';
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
