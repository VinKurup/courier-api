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

describe('EmailService.sendNewsletterToRecipient — tracked CTA injection', () => {
  function makeRecipient(campaignKey: string | null) {
    return {
      id: 'nr_1',
      status: 'QUEUED',
      email: 'a@x.com',
      customerId: 'cus_1',
      newsletterId: 'nl_1',
      customer: { id: 'cus_1', emailOptOut: false, marketingOptIn: true },
      newsletter: {
        subject: 'Hi',
        bodyHtml: '<p>Come in.</p>',
        bodyText: 'Come in.',
        campaignKey,
        organizationId: 'org_1',
        organization: { restaurants: [{ name: 'Pho 99', email: 'pho@x.com' }] },
      },
    };
  }

  async function buildFull(campaignKey: string | null) {
    const prisma = {
      newsletterRecipient: {
        findUnique: vi.fn().mockResolvedValue(makeRecipient(campaignKey)),
        update: vi.fn().mockResolvedValue({}),
        count: vi.fn().mockResolvedValue(0),
      },
      newsletter: { updateMany: vi.fn().mockResolvedValue({}) },
      storefront: { findUnique: vi.fn().mockResolvedValue({ subdomain: 'pho99', customDomain: null }) },
    };
    const resend = { send: vi.fn().mockResolvedValue({ id: 'res_1' }) };
    const attribution = { buildLink: vi.fn().mockReturnValue('https://pho99.runyourtable.com/?t=TRACKED') };
    const moduleRef = await Test.createTestingModule({
      providers: [
        EmailService,
        { provide: PrismaService, useValue: prisma },
        { provide: ResendClient, useValue: resend },
        { provide: LoyaltyService, useValue: {} },
        { provide: AttributionService, useValue: attribution },
        { provide: getQueueToken(NOTIFICATION_QUEUE), useValue: { add: vi.fn() } },
      ],
    }).compile();
    return { service: moduleRef.get(EmailService), resend, attribution };
  }

  it('injects a tracked CTA when the newsletter has a campaignKey', async () => {
    const { service, resend, attribution } = await buildFull('heartbeat-hb_1');
    await service.sendNewsletterToRecipient('nr_1');
    expect(attribution.buildLink).toHaveBeenCalledWith('pho99.runyourtable.com', {
      organizationId: 'org_1',
      campaignKey: 'heartbeat-hb_1',
      customerId: 'cus_1',
    });
    const sent = resend.send.mock.calls[0][0];
    expect(sent.html).toContain('https://pho99.runyourtable.com/?t=TRACKED');
    expect(sent.html).toContain('Order now');
    expect(sent.text).toContain('Order now: https://pho99.runyourtable.com/?t=TRACKED');
  });

  it('leaves a normal newsletter (no campaignKey) untouched', async () => {
    const { service, resend, attribution } = await buildFull(null);
    await service.sendNewsletterToRecipient('nr_1');
    expect(attribution.buildLink).not.toHaveBeenCalled();
    const sent = resend.send.mock.calls[0][0];
    expect(sent.html).not.toContain('Order now');
  });
});
