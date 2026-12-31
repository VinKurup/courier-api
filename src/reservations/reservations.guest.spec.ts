import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ReservationsService } from './reservations.service';

const FUTURE = new Date(Date.now() + 3 * 24 * 3600_000);
const NEW_TIME = new Date(FUTURE.getTime() + 2 * 3600_000);

function setup(overrides: { status?: string; reservedAt?: Date; acceptsReservations?: boolean } = {}) {
  const existing = {
    id: 'r1',
    restaurantId: 'rest1',
    status: overrides.status ?? 'CONFIRMED',
    reservedAt: overrides.reservedAt ?? FUTURE,
    partySize: 2,
  };
  const tx = {
    restaurant: {
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        acceptsReservations: overrides.acceptsReservations ?? true,
        reservationCutoffMinutes: 0,
      }),
    },
    reservation: { update: vi.fn(({ data }) => Promise.resolve({ ...existing, ...data })) },
  };
  const prisma = {
    reservation: {
      findUnique: vi.fn().mockResolvedValue(existing),
      update: vi.fn(({ data }) => Promise.resolve({ ...existing, ...data })),
    },
    $transaction: vi.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const bucket = { id: 'b1', minPartySize: 1, maxPartySize: 4, capacityPerWindow: 2 };
  const availability = {
    resolveSlotAndBucket: vi.fn().mockResolvedValue({ reservedAt: NEW_TIME, bucket }),
    assertSlotHasCapacity: vi.fn().mockResolvedValue(undefined),
  };
  const email = {
    cancelReservationReminder: vi.fn(),
    scheduleReservationReminder: vi.fn(),
    sendReservationCancelled: vi.fn(),
    sendReservationUpdated: vi.fn(),
    sendRestaurantReservationChange: vi.fn(),
  };
  const realtime = { emitReservationNew: vi.fn() };
  const svc = new ReservationsService(prisma as never, availability as never, email as never, realtime as never);
  return { svc, prisma, tx, availability, email, realtime, bucket };
}

describe('ReservationsService guest self-serve', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reschedule: excludes itself from capacity, clears ack, notifies both sides', async () => {
    const { svc, tx, availability, email, realtime, bucket } = setup();
    await svc.guestReschedule('r1', { reservedAt: NEW_TIME.toISOString(), partySize: 3 });

    expect(availability.assertSlotHasCapacity).toHaveBeenCalledWith('rest1', bucket, NEW_TIME, tx, 'r1');
    const data = tx.reservation.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ reservedAt: NEW_TIME, partySize: 3, acknowledgedAt: null });
    expect(data.guestChangedAt).toBeInstanceOf(Date);
    expect(email.cancelReservationReminder).toHaveBeenCalledWith('r1');
    expect(email.scheduleReservationReminder).toHaveBeenCalledWith('r1', NEW_TIME);
    expect(email.sendReservationUpdated).toHaveBeenCalledWith('r1');
    expect(email.sendRestaurantReservationChange).toHaveBeenCalledWith('r1', 'RESCHEDULED', {
      reservedAt: FUTURE,
      partySize: 2,
    });
    expect(realtime.emitReservationNew).toHaveBeenCalledWith('r1', 'RESCHEDULED');
  });

  it('reschedule: refused when the restaurant turned off reservations', async () => {
    const { svc } = setup({ acceptsReservations: false });
    await expect(svc.guestReschedule('r1', { reservedAt: NEW_TIME.toISOString(), partySize: 2 })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('cancel: marks cancelled, clears ack, notifies both sides', async () => {
    const { svc, prisma, email, realtime } = setup();
    await svc.guestCancel('r1');
    const data = prisma.reservation.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: 'CANCELLED', acknowledgedAt: null });
    expect(email.cancelReservationReminder).toHaveBeenCalledWith('r1');
    expect(email.sendReservationCancelled).toHaveBeenCalledWith('r1');
    expect(email.sendRestaurantReservationChange).toHaveBeenCalledWith('r1', 'CANCELLED');
    expect(realtime.emitReservationNew).toHaveBeenCalledWith('r1', 'CANCELLED');
  });

  it('refuses changes to a non-confirmed reservation', async () => {
    const { svc } = setup({ status: 'CANCELLED' });
    await expect(svc.guestCancel('r1')).rejects.toThrow(BadRequestException);
  });

  it('refuses changes once the slot has started', async () => {
    const { svc } = setup({ reservedAt: new Date(Date.now() - 60_000) });
    await expect(svc.guestCancel('r1')).rejects.toThrow(/already started/);
  });
});

describe('customer row for a booking', () => {
  it("does not put a typed email on another customer's phone-only row", async () => {
    const { svc } = setup();
    const customer = { findUnique: vi.fn().mockResolvedValue({ id: 'c1', email: null }), update: vi.fn() };
    const input = { name: 'Jo', phone: '5551234567', email: 'me@example.com' };
    await expect((svc as any).upsertCustomer({ customer }, 'org_1', input)).resolves.toBe('c1');
    expect(customer.update).not.toHaveBeenCalled();
  });
});
