import { Test } from '@nestjs/testing';
import { DoorDashService } from './doordash.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { EmailService } from '../notifications/email.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';

async function build(deps: { prisma: any; loyalty: any; email: any; realtime: any }) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      DoorDashService,
      { provide: PrismaService, useValue: deps.prisma },
      { provide: LoyaltyService, useValue: deps.loyalty },
      { provide: EmailService, useValue: deps.email },
      { provide: RealtimeService, useValue: deps.realtime },
    ],
  }).compile();
  return moduleRef.get(DoorDashService);
}

describe('DoorDashService.handleEvent — loyalty reversal on cancellation', () => {
  it('calls reverseOrderEarn and reverseRedemption when delivery_cancelled event is received', async () => {
    const prisma = {
      order: {
        findFirst: vi.fn().mockResolvedValue({ id: 'o1', status: 'CONFIRMED', cancelledAt: null }),
        update: vi.fn().mockResolvedValue({}),
      },
    };
    const loyalty = {
      creditOrderEarn: vi.fn(),
      reverseOrderEarn: vi.fn().mockResolvedValue(undefined),
      reverseRedemption: vi.fn().mockResolvedValue(undefined),
    };
    const email = { sendOrderCancelled: vi.fn().mockResolvedValue(undefined) };
    const realtime = { emitOrderCancelledById: vi.fn().mockResolvedValue(undefined) };

    const service = await build({ prisma, loyalty, email, realtime });

    await service.handleEvent({ event_name: 'delivery_cancelled', external_delivery_id: 'dd_1' } as never);

    expect(loyalty.reverseOrderEarn).toHaveBeenCalledWith('o1');
    expect(loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
  });
});
