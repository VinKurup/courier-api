import { Test } from '@nestjs/testing';
import { UberDirectService } from './uber-direct.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';

async function build(deps: { prisma: any; loyalty: any; realtime: any }) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      UberDirectService,
      { provide: PrismaService, useValue: deps.prisma },
      { provide: LoyaltyService, useValue: deps.loyalty },
      { provide: RealtimeService, useValue: deps.realtime },
    ],
  }).compile();
  return moduleRef.get(UberDirectService);
}

describe('UberDirectService.handleEvent — loyalty reversal on cancellation', () => {
  it('calls reverseOrderEarn and reverseRedemption when canceled status is received', async () => {
    const prisma = {
      order: {
        findUnique: vi.fn().mockResolvedValue({ id: 'o1', status: 'CONFIRMED', cancelledAt: null }),
        update: vi.fn().mockResolvedValue({}),
      },
    };
    const loyalty = {
      creditOrderEarn: vi.fn(),
      reverseOrderEarn: vi.fn().mockResolvedValue(undefined),
      reverseRedemption: vi.fn().mockResolvedValue(undefined),
    };
    const realtime = { emitOrderCancelledById: vi.fn().mockResolvedValue(undefined) };

    const service = await build({ prisma, loyalty, realtime });

    await service.handleEvent({ data: { status: 'canceled', external_id: 'o1' } } as never);

    expect(loyalty.reverseOrderEarn).toHaveBeenCalledWith('o1');
    expect(loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
  });
});
