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

describe('order emails to an address the customer row does not have', () => {
  const load = (addressOwner: object | null) => {
    const order = {
      customerEmail: 'other@example.com',
      customerName: 'Jo',
      customer: { id: 'c1', firstName: 'Jo', email: 'me@example.com', emailOptOut: false, accountId: null },
      restaurant: { name: 'Pho', organizationId: 'org_1' },
      items: [],
    };
    const service = Object.create(EmailService.prototype);
    service.logger = { debug: vi.fn(), warn: vi.fn() };
    service.prisma = {
      order: { findUnique: vi.fn().mockResolvedValue(order) },
      customer: { findUnique: vi.fn().mockResolvedValue(addressOwner) },
    };
    return service.loadOrderContext('o1');
  };

  it('skips the email when the owner of that address opted out', async () => {
    await expect(load({ id: 'c2', emailOptOut: true })).resolves.toBeNull();
  });

  it.each([null, { id: 'c2', emailOptOut: false }])('sends it otherwise: %o', async (owner) => {
    await expect(load(owner)).resolves.toMatchObject({ toEmail: 'other@example.com' });
  });
});

describe('the name an email greets', () => {
  const customer = { id: 'c1', firstName: 'Owner', email: 'me@example.com', emailOptOut: false, accountId: null };
  const booking = {
    customerEmail: 'me@example.com',
    customerName: ' Guest Person',
    customer,
    restaurant: { name: 'Pho', organizationId: 'org_1' },
    items: [],
    reservedAt: new Date(),
  };
  const service = Object.create(EmailService.prototype);
  service.logger = { debug: vi.fn(), warn: vi.fn() };
  service.prisma = {
    order: { findUnique: vi.fn().mockResolvedValue(booking) },
    reservation: { findUnique: vi.fn().mockResolvedValue(booking) },
  };

  it.each(['loadOrderContext', 'loadReservationContext'])('%s uses the typed name, not the customer row', async (load) => {
    await expect(service[load]('id_1')).resolves.toMatchObject({ firstName: 'Guest' });
  });
});
