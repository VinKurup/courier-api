import { RestaurantAvailabilityService } from './restaurant-availability.service';

describe('RestaurantAvailabilityService.isOpenAt — POS offline', () => {
  const now = new Date('2026-12-30T18:00:00Z');
  const isOpen = (posEnabled: boolean, secondsAgo: number | null) =>
    new RestaurantAvailabilityService({
      restaurant: {
        findUnique: vi.fn().mockResolvedValue({
          timezone: 'UTC',
          posEnabled,
          posLastSeenAt: secondsAgo === null ? null : new Date(now.getTime() - secondsAgo * 1000),
        }),
      },
      operatingException: { findUnique: vi.fn().mockResolvedValue(null) },
      operatingHour: { findFirst: vi.fn().mockResolvedValue({ openTime: '09:00', closeTime: '21:00' }) },
    } as never).isOpenAt('r1', now);

  it('pauses after 2 minutes without a check', async () => {
    expect((await isOpen(true, 119)).isOpen).toBe(true);
    expect(await isOpen(true, 121)).toMatchObject({ isOpen: false, paused: true });
    expect(await isOpen(true, null)).toMatchObject({ isOpen: false, paused: true });
  });

  it('ignores the POS when it is not enabled', async () => {
    expect((await isOpen(false, null)).isOpen).toBe(true);
  });
});
