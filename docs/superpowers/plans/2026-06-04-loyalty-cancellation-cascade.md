# Loyalty Cancellation Cascade Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use `- [ ]` checkboxes.

**Goal:** Return loyalty points (reverse both the redemption debit and any earn) whenever a captured order reaches a terminal `CANCELLED` state, independent of whether a money refund was issued — closing four paths where points are currently stranded.

**Architecture:** `reverseOrderEarn` and `reverseRedemption` are both already idempotent (partial unique indexes / read-guards) and no-op when there's nothing to reverse. The fix is to call BOTH at each terminal-cancel site, mirroring the existing refund-path idiom. No new schema, no new method — just wiring the existing reversals into the cancel paths.

**Tech Stack:** NestJS, Prisma, Vitest. Package manager: **yarn**. Branch: `loyalty-redemption` (extends the redemption work). NO `Co-Authored-By` in commits.

**Why:** Redemption debits at capture (early); earn credits at fulfillment (late). A cancel-after-capture spends points but, on three of four paths, never returns them. Decision: always return on cancel (reverse earn + redemption), idempotently.

---

### Task A: Operator cancel reverses loyalty (live path)

**Files:**
- Modify: `src/dispatch/dispatch.service.ts` — `cancelOrder` (around line 566-574, after the status→CANCELLED update)
- Test: `src/dispatch/dispatch.service.spec.ts`

The operator `cancelOrder` issues a refund only when `refundMode !== 'none'` AND the order is Stripe-refundable. When it skips the refund, `reverseRedemption` never runs. Add the idempotent reversals after the CANCELLED update so points return regardless of the refund decision. (When a refund WAS issued, these are idempotent no-ops — the refund path already reversed.)

- [ ] **Step 1: Write the failing test.** Append to `src/dispatch/dispatch.service.spec.ts` a new top-level describe (reuse the file's existing `build` helper and imports; if `build`/mocks aren't shaped for `cancelOrder`, add the needed provider mocks — `PaymentsService.refundOrder`, `EmailService.sendOrderCancelled`, `RealtimeService.emitOrderCancelledById`, `OrderEventsService.record`, and a courier mock — minimally):

```ts
describe('DispatchService.cancelOrder — loyalty cascade', () => {
  it('reverses earn and redemption on cancel even with refundMode none', async () => {
    const prisma = {
      order: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'o1',
          status: 'CONFIRMED',
          restaurant: { organizationId: 'org_1' },
          paymentMethod: 'ONLINE',
          paymentStatus: 'CAPTURED',
          stripePaymentIntentId: 'pi_1',
          totalInCents: 1500,
          refundedInCents: 0,
          courierExternalId: null,
        }),
        update: vi.fn().mockResolvedValue({ id: 'o1', status: 'CANCELLED' }),
      },
    };
    const loyalty = { reverseOrderEarn: vi.fn(), reverseRedemption: vi.fn() };
    const payments = { refundOrder: vi.fn() };
    const email = { sendOrderCancelled: vi.fn() };
    const realtime = { emitOrderCancelledById: vi.fn() };
    const events = { record: vi.fn() };

    const { Test } = await import('@nestjs/testing');
    const { DispatchService } = await import('./dispatch.service.js');
    const { PrismaService } = await import('../prisma/prisma.service.js');
    const { LoyaltyService } = await import('../loyalty/loyalty.service.js');
    const { CouponRedemptionService } = await import('../coupons/coupon-redemption.service.js');
    const { EmailService } = await import('../notifications/email.service.js');
    const { RealtimeService } = await import('../realtime/realtime.service.js');
    const { OrderEventsService } = await import('../order-events/order-events.service.js');
    const { PaymentsService } = await import('../payments/payments.service.js');
    const { DoorDashService } = await import('../doordash/doordash.service.js');
    const { UberDirectService } = await import('../uber-direct/uber-direct.service.js');
    const { DISPATCH_QUEUE } = await import('../queues/queues.module.js');
    const { getQueueToken } = await import('@nestjs/bullmq');

    const moduleRef = await Test.createTestingModule({
      providers: [
        DispatchService,
        { provide: PrismaService, useValue: prisma },
        { provide: LoyaltyService, useValue: loyalty },
        { provide: CouponRedemptionService, useValue: {} },
        { provide: EmailService, useValue: email },
        { provide: RealtimeService, useValue: realtime },
        { provide: OrderEventsService, useValue: events },
        { provide: PaymentsService, useValue: payments },
        { provide: DoorDashService, useValue: {} },
        { provide: UberDirectService, useValue: {} },
        { provide: getQueueToken(DISPATCH_QUEUE), useValue: { add: vi.fn() } },
      ],
    }).compile();
    const service = moduleRef.get(DispatchService);

    await service.cancelOrder('o1', 'org_1', { reason: 'test', refundMode: 'none' });

    expect(payments.refundOrder).not.toHaveBeenCalled();
    expect(loyalty.reverseOrderEarn).toHaveBeenCalledWith('o1');
    expect(loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
  });
});
```

(Use whatever module-build pattern already exists in the file if it's cleaner; the key assertions are the two `reverse*` calls when `refundMode: 'none'`.)

- [ ] **Step 2:** Run `yarn test src/dispatch/dispatch.service.spec.ts` → the new case FAILS (reversals not called on the none path).

- [ ] **Step 3: Implement.** In `cancelOrder`, immediately AFTER the `const updated = await this.prisma.order.update({ ... status: CANCELLED ... })` block (line ~574) and before the `await this.events.record(...)`, insert:

```ts
    // Always return loyalty on a terminal cancel, independent of the refund
    // decision — points are a separate ledger from the money. Both are
    // idempotent: when a refund was also issued, these are no-ops (the refund
    // path already reversed).
    await this.loyalty.reverseOrderEarn(orderId);
    await this.loyalty.reverseRedemption(orderId);
```

- [ ] **Step 4:** Run `yarn test src/dispatch/dispatch.service.spec.ts` → PASS.

- [ ] **Step 5: Commit:**
```bash
git add src/dispatch/dispatch.service.ts src/dispatch/dispatch.service.spec.ts
git commit -m "fix(loyalty): reverse points on operator cancel regardless of refund mode"
```

---

### Task B: Courier cancel webhooks reverse loyalty (DoorDash + Uber Direct)

**Files:**
- Modify: `src/doordash/doordash.service.ts` — `handleEvent`, the `else if (orderStatus === OrderStatus.CANCELLED)` branch (~line 146-151)
- Modify: `src/uber-direct/uber-direct.service.ts` — `handleEvent`, the `if (orderStatus === OrderStatus.CANCELLED)` branch (~line 170-171)
- Test: `src/doordash/doordash.service.spec.ts` (create), `src/uber-direct/uber-direct.service.spec.ts` (create)

Both services already inject `LoyaltyService` as `this.loyalty` (they call `this.loyalty.creditOrderEarn` via `creditLoyaltyOnDelivery`). A `delivery_cancelled` / `canceled` / `returned` event sets `CANCELLED` directly with no refund and no loyalty reversal. Add the idempotent reversals in the CANCELLED branch.

- [ ] **Step 1 (DoorDash test): create `src/doordash/doordash.service.spec.ts`.** Build `DoorDashService` with mocked deps and drive a cancelled event. The constructor injects (read the actual constructor to confirm) `PrismaService`, `LoyaltyService`, `EmailService`, `RealtimeService`, and likely config/http — provide minimal mocks; if a dependency is missing at compile, read the constructor and add a `{ provide: X, useValue: {} }`. Core of the test:

```ts
// after building `service` with:
//   prisma.order.findFirst -> { id: 'o1', status: 'CONFIRMED', cancelledAt: null }
//   loyalty = { creditOrderEarn: vi.fn(), reverseOrderEarn: vi.fn(), reverseRedemption: vi.fn() }
//   email/realtime mocks with the methods used in the cancelled branch
await service.handleEvent({ event_name: 'delivery_cancelled', external_delivery_id: 'dd_1' } as never);
expect(loyalty.reverseOrderEarn).toHaveBeenCalledWith('o1');
expect(loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
```

First READ `src/doordash/doordash.service.ts`'s constructor and `creditLoyaltyOnDelivery` to mirror the exact dependency tokens and the `this.loyalty` property name. Provide `prisma.order.update` and `prisma.order.findFirst` mocks. Report the exact provider list you used.

- [ ] **Step 2:** Run `yarn test src/doordash/doordash.service.spec.ts` → FAIL (reversals not called).

- [ ] **Step 3 (DoorDash impl):** In `doordash.service.ts` `handleEvent`, in the `else if (orderStatus === OrderStatus.CANCELLED) {` branch, add the reversals before/after the existing email + realtime calls:
```ts
    } else if (orderStatus === OrderStatus.CANCELLED) {
      await this.loyalty.reverseOrderEarn(order.id);
      await this.loyalty.reverseRedemption(order.id);
      await this.email.sendOrderCancelled(order.id);
      await this.realtime.emitOrderCancelledById(order.id);
    }
```

- [ ] **Step 4:** Run `yarn test src/doordash/doordash.service.spec.ts` → PASS.

- [ ] **Step 5 (Uber test): create `src/uber-direct/uber-direct.service.spec.ts`** mirroring the DoorDash test. Read the `UberDirectService` constructor for exact deps. Drive a cancelled event:
```ts
await service.handleEvent({ data: { status: 'canceled', external_id: 'o1' } } as never);
expect(loyalty.reverseOrderEarn).toHaveBeenCalledWith('o1');
expect(loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
```
(`prisma.order.findUnique` returns `{ id: 'o1', status: 'CONFIRMED', cancelledAt: null }`.)

- [ ] **Step 6:** Run it → FAIL.

- [ ] **Step 7 (Uber impl):** In `uber-direct.service.ts` `handleEvent`, the `if (orderStatus === OrderStatus.CANCELLED) {` branch becomes:
```ts
    if (orderStatus === OrderStatus.CANCELLED) {
      await this.loyalty.reverseOrderEarn(order.id);
      await this.loyalty.reverseRedemption(order.id);
      await this.realtime.emitOrderCancelledById(order.id);
    } else {
      await this.realtime.emitOrderStatusById(order.id, orderStatus);
    }
```

- [ ] **Step 8:** Run both courier specs → PASS.

- [ ] **Step 9: Commit:**
```bash
git add src/doordash/doordash.service.ts src/doordash/doordash.service.spec.ts src/uber-direct/uber-direct.service.ts src/uber-direct/uber-direct.service.spec.ts
git commit -m "fix(loyalty): reverse points on courier-initiated cancellations"
```

---

### Task C: Courier dispatch failure (4xx auto-cancel) reverses loyalty

**Files:**
- Modify: `src/dispatch/dispatch.service.ts` — `createCourierDelivery`, the 4xx catch branch (~line 899-913)
- Test: `src/dispatch/dispatch.service.spec.ts`

When the courier rejects delivery with a 4xx, the order is auto-cancelled with no refund. Add the reversals there too.

- [ ] **Step 1:** In `createCourierDelivery`'s `catch`, inside the `if (status && status >= 400 && status < 500) {` block, after the `prisma.order.update({ ... status: CANCELLED ... })` and before/after the email + realtime calls, add:
```ts
        await this.loyalty.reverseOrderEarn(order.id);
        await this.loyalty.reverseRedemption(order.id);
```

- [ ] **Step 2: Test.** This path is harder to unit-test (it requires the courier client to throw a 4xx). Add a focused test to `dispatch.service.spec.ts` only if the courier provider is cleanly mockable; otherwise rely on the shared idempotent reversal logic already tested in Task A and note the coverage gap with a `log`-style comment in the test file. If you can mock the courier to throw `{ status: 422 }`, assert both reversals fire. Report which you did.

- [ ] **Step 3:** Run `yarn test src/dispatch/dispatch.service.spec.ts` → PASS.

- [ ] **Step 4: Commit:**
```bash
git add src/dispatch/dispatch.service.ts src/dispatch/dispatch.service.spec.ts
git commit -m "fix(loyalty): reverse points when courier dispatch fails and auto-cancels"
```

---

### Task D: Full suite + build green

- [ ] `yarn test` → all pass. `yarn build` → clean. Commit any incidental fix with a clear message (no Co-Authored-By).

---

## Self-review
- Coverage: all four cancel-after-capture paths now call `reverseOrderEarn` + `reverseRedemption` (Task A operator, Task B DoorDash + Uber, Task C dispatch-4xx). Both reversals idempotent → safe double-call when a refund also reversed.
- Earn symmetry: included per the "always return on cancel" decision; no-op for pre-fulfillment cancels (no ORDER_EARN row).
- No schema change; reuses the indexes/methods from the redemption work.
