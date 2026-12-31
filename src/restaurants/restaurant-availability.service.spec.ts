import { RestaurantAvailabilityService } from './restaurant-availability.service';

describe('RestaurantAvailabilityService.isOpenAt — POS', () => {
  const now = new Date('2026-12-30T18:00:00Z');
  const isOpen = (posEnabled: boolean, secondsAgo: number | null, posAccepting = true) =>
    new RestaurantAvailabilityService({
      restaurant: {
        findUnique: vi.fn().mockResolvedValue({
          timezone: 'UTC',
          posEnabled,
          posAccepting,
          posMinPickupMinutes: 45,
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

  it('pauses when the POS says so, even while it is online', async () => {
    expect(await isOpen(true, 1, false)).toMatchObject({ isOpen: false, paused: true });
  });

  it("passes on the POS's shortest time to pickup", async () => {
    expect((await isOpen(true, 1)).minPickupMinutes).toBe(45);
  });

  it('ignores the POS when it is not enabled', async () => {
    const open = await isOpen(false, null, false);
    expect(open.isOpen).toBe(true);
    expect(open.minPickupMinutes).toBeUndefined();
  });
});
