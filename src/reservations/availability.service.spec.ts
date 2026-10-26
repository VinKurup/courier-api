import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AvailabilityService } from './availability.service';

// Open 17:00–23:00 UTC, 15-min slots, 60-min turn time.
const openUtc = new Date('2026-10-25T17:00:00Z');
const closeUtc = new Date('2026-10-25T23:00:00Z');

function makeService(cutoffMinutes: number) {
  const prisma = {
    restaurant: {
      findUnique: vi.fn().mockResolvedValue({
        timezone: 'UTC',
        reservationWindowMinutes: 15,
        defaultTurnTimeMinutes: 60,
        reservationCutoffMinutes: cutoffMinutes,
      }),
    },
    reservationBucket: {
      findMany: vi.fn().mockResolvedValue([{ id: 'b', minPartySize: 1, maxPartySize: 12, capacityPerWindow: 2 }]),
    },
    reservation: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const restaurantAvailability = {
    resolveOpenWindow: vi.fn().mockResolvedValue({ openUtc, closeUtc }),
  };
  return new AvailabilityService(prisma as never, restaurantAvailability as never);
}

function availableAt(slots: { time: string; available: boolean }[], hhmm: string) {
  return slots.find((s) => s.time === `2026-10-25T${hhmm}:00.000Z`)?.available;
}

describe('AvailabilityService booking cutoff', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-25T19:20:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('blocks slots inside the cutoff and allows the next one', async () => {
    const { slots } = await makeService(45).getAvailability('r', '2026-10-25', 12);
    expect(availableAt(slots, '20:00')).toBe(false);
    expect(availableAt(slots, '20:15')).toBe(true);
  });

  it('with no cutoff, only past slots are blocked', async () => {
    const { slots } = await makeService(0).getAvailability('r', '2026-10-25', 12);
    expect(availableAt(slots, '19:15')).toBe(false);
    expect(availableAt(slots, '19:30')).toBe(true);
  });
});
