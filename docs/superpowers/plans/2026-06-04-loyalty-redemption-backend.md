# Loyalty Redemption (Backend + Payment Hardening) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a signed-in shopper redeem loyalty points for a free menu item at checkout — debited exactly-once on payment capture, reversed on full refund — and harden the two payment-idempotency gaps the redemption rides on.

**Architecture:** Redemption intent is recorded at order creation (a $0 untaxed reward line + `Order.loyaltyRewardId`/`loyaltyPointsSpent`); the points debit commits on the `payment_intent.succeeded` webhook and is made exactly-once by a Postgres partial unique index on the `REDEMPTION` ledger row (not by trusting the webhook). Full refund / cancel-after-capture credits the points back via a distinct `REDEMPTION_REVERSAL` ledger row. Two hardening fixes — an atomic capture compare-and-swap and removal of a second un-deduped webhook endpoint — make the capture webhook's side effects fire exactly once.

**Tech Stack:** NestJS, Prisma 7 (Postgres), Stripe, Vitest. Package manager: **yarn** (never npm).

**Scope:** Backend + payment hardening + a read endpoint for the checkout UI to list redeemable rewards. The storefront checkout UI that consumes these is a separate follow-on plan (Plan 2).

**Spec:** `docs/superpowers/specs/2026-06-04-loyalty-redemption-design.md`

---

### Task 1: Harden the capture webhook with an atomic compare-and-swap

**Files:**
- Modify: `src/payments/payments.service.ts:384-413` (`handlePaymentIntentSucceeded`)
- Test: `src/payments/payments.service.spec.ts` (create)

The current handler does `findUnique` → `if CAPTURED return` → `update` — a non-atomic check-then-act. Two concurrent deliveries can both pass the guard and both call `dispatchOrder` (duplicate email + duplicate dispatch). Replace with a single `updateMany` guarded on `paymentStatus = PENDING`; only the winner (count === 1) proceeds.

- [ ] **Step 1: Write the failing test**

Create `src/payments/payments.service.spec.ts`:

```ts
import { Test } from '@nestjs/testing';
import { PaymentsService } from './payments.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DispatchService } from '../dispatch/dispatch.service.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { OrderEventsService } from '../order-events/order-events.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { STRIPE_CLIENT } from '../stripe/stripe.module.js';

function makeDeps() {
  const prisma = {
    order: {
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      findFirst: vi.fn(),
    },
  };
  const dispatch = { dispatchOrder: vi.fn().mockResolvedValue(undefined) };
  const loyalty = {
    reverseOrderEarn: vi.fn().mockResolvedValue(undefined),
    reverseRedemption: vi.fn().mockResolvedValue(undefined),
    applyRedemption: vi.fn().mockResolvedValue(undefined),
  };
  const events = { record: vi.fn().mockResolvedValue(undefined) };
  const realtime = { emitOrderStatusById: vi.fn().mockResolvedValue(undefined) };
  const stripe = {};
  return { prisma, dispatch, loyalty, events, realtime, stripe };
}

async function build(deps: ReturnType<typeof makeDeps>) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      PaymentsService,
      { provide: PrismaService, useValue: deps.prisma },
      { provide: DispatchService, useValue: deps.dispatch },
      { provide: LoyaltyService, useValue: deps.loyalty },
      { provide: OrderEventsService, useValue: deps.events },
      { provide: RealtimeService, useValue: deps.realtime },
      { provide: STRIPE_CLIENT, useValue: deps.stripe },
    ],
  }).compile();
  return moduleRef.get(PaymentsService);
}

// Reach the private handler through the public webhook entrypoint.
function succeededEvent(orderId: string | undefined) {
  return { type: 'payment_intent.succeeded', data: { object: { id: 'pi_1', metadata: { orderId } } } } as never;
}

describe('PaymentsService — capture idempotency', () => {
  let deps: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    deps = makeDeps();
  });

  it('dispatches when the CAS flips PENDING→CAPTURED (count 1)', async () => {
    deps.prisma.order.updateMany.mockResolvedValue({ count: 1 });
    deps.prisma.order.findUnique.mockResolvedValue({ customerId: 'c1', loyaltyRewardId: null, loyaltyPointsSpent: 0 });
    const service = await build(deps);

    await service.handleWebhookEvent(succeededEvent('o1'));

    expect(deps.prisma.order.updateMany).toHaveBeenCalledWith({
      where: { id: 'o1', paymentStatus: 'PENDING' },
      data: expect.objectContaining({ paymentStatus: 'CAPTURED', stripePaymentIntentId: 'pi_1' }),
    });
    expect(deps.dispatch.dispatchOrder).toHaveBeenCalledExactlyOnceWith('o1');
  });

  it('does not dispatch when the CAS loses the race (count 0)', async () => {
    deps.prisma.order.updateMany.mockResolvedValue({ count: 0 });
    const service = await build(deps);

    await service.handleWebhookEvent(succeededEvent('o1'));

    expect(deps.dispatch.dispatchOrder).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `yarn test src/payments/payments.service.spec.ts`
Expected: FAIL — `prisma.order.updateMany` is never called (the current handler uses `findUnique`/`update`).

- [ ] **Step 3: Replace the handler with the CAS version**

In `src/payments/payments.service.ts`, replace the whole body of `handlePaymentIntentSucceeded` (lines 384-413) with:

```ts
  private async handlePaymentIntentSucceeded(pi: Stripe.PaymentIntent): Promise<void> {
    const orderId = pi.metadata?.orderId;
    if (!orderId) {
      this.logger.warn(`PaymentIntent ${pi.id} succeeded without orderId in metadata`);
      return;
    }

    // Atomic compare-and-swap. Only the delivery that flips PENDING→CAPTURED
    // proceeds; concurrent re-deliveries see count 0 and bail, so dispatch and
    // the confirmation email fire exactly once. (Replaces a non-atomic
    // findUnique→check→update that could double-fire under concurrent delivery.)
    const res = await this.prisma.order.updateMany({
      where: { id: orderId, paymentStatus: PaymentStatus.PENDING },
      data: { paymentStatus: PaymentStatus.CAPTURED, stripePaymentIntentId: pi.id, paidAt: new Date() },
    });
    if (res.count === 0) {
      this.logger.debug(`Order ${orderId} not PENDING (already captured or missing); skipping`);
      return;
    }

    await this.dispatchService.dispatchOrder(orderId);
    this.logger.log(`Order ${orderId} paid (PaymentIntent ${pi.id}) and dispatched`);
  }
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `yarn test src/payments/payments.service.spec.ts`
Expected: PASS (both cases).

- [ ] **Step 5: Commit**

```bash
git add src/payments/payments.service.ts src/payments/payments.service.spec.ts
git commit -m "fix(payments): make capture webhook atomic via compare-and-swap"
```

---

### Task 2: Remove the second, un-deduped Stripe webhook endpoint

**Files:**
- Modify: `src/payments/payments.controller.ts` (remove `@Post('webhook')` handler at :86)
- Verify: `src/payments/payments.service.ts` (`constructEvent` no longer referenced)

`/webhooks/stripe` ([webhooks.controller.ts:55]) is the deduped, canonical Stripe entry point. `/v1/payments/webhook` ([payments.controller.ts:86]) verifies the signature but skips the `stripe_event:` dedup entirely — a latent double-processing path. Remove it.

- [ ] **Step 1: Confirm nothing internal calls the payments webhook route**

Run: `grep -rn "payments/webhook\|handleWebhook\b\|constructEvent" src --include="*.ts" | grep -v generated | grep -vi spec`
Expected: only references inside `payments.controller.ts` (the `@Post('webhook')` handler) and `payments.service.ts` (`constructEvent`). If `handleWebhookEvent` shows up in `webhooks.controller.ts`, that's the keeper — leave it.

- [ ] **Step 2: Delete the redundant endpoint**

In `src/payments/payments.controller.ts`, delete the entire `@Post('webhook')` handler block (the method starting at line 86, including its doc comment at :85). If, after deletion, `RawBodyRequest`/`Headers`/`Stripe` imports become unused in that file, remove them too.

- [ ] **Step 3: Remove the now-orphaned `constructEvent` (only if unused)**

If Step 1 showed `constructEvent` is referenced only by the deleted handler, delete the `constructEvent` method from `src/payments/payments.service.ts`. If `webhooks.controller.ts` uses `this.stripe.webhooks.constructEvent` directly (it does — verified at [webhooks.controller.ts:72]) and nothing else calls `paymentsService.constructEvent`, removal is safe.

- [ ] **Step 4: Verify the app still compiles and the route is gone**

Run: `yarn build`
Expected: builds clean (no unused-symbol or type errors).
Run: `grep -rn "@Post('webhook')" src/payments/payments.controller.ts`
Expected: no matches.

- [ ] **Step 5: Commit**

```bash
git add src/payments/payments.controller.ts src/payments/payments.service.ts
git commit -m "fix(payments): remove un-deduped duplicate Stripe webhook endpoint"
```

> **Ops note (not a code step):** after deploy, confirm the Stripe Dashboard webhook URL points only to `/webhooks/stripe`.

---

### Task 3: Schema — add redemption fields, the `REDEMPTION_REVERSAL` reason, and the `REDEMPTION` partial unique index

**Files:**
- Modify: `prisma/schema.prisma` (Order model :394-468; LoyaltyReward :821-838; `LoyaltyTransactionReason` enum :840-845)
- Create: `prisma/migrations/<timestamp>_loyalty_redemption/migration.sql` (via prisma, then hand-edited)

> Two migrations are required because Postgres cannot reference a newly-added enum value (`REDEMPTION_REVERSAL`) inside the same transaction that adds it. This task adds the enum value + columns + the `REDEMPTION` index (which does NOT reference the new value). Task 4 adds the `REDEMPTION_REVERSAL` index in a separate migration.

- [ ] **Step 1: Edit the Prisma schema**

In `prisma/schema.prisma`, add to the `Order` model (after the `discountInCents`/`totalInCents` block, ~line 411):

```prisma
  loyaltyRewardId   String?
  loyaltyReward     LoyaltyReward? @relation(fields: [loyaltyRewardId], references: [id], onDelete: SetNull)
  loyaltyPointsSpent Int           @default(0)
```

Add the back-relation to the `LoyaltyReward` model (after `loyaltyTransactions`, ~line 834):

```prisma
  redeemedOnOrders Order[]
```

Add the new enum value to `LoyaltyTransactionReason` (~line 844):

```prisma
enum LoyaltyTransactionReason {
  ORDER_EARN
  REDEMPTION
  ADJUSTMENT
  REFUND_REVERSAL
  REDEMPTION_REVERSAL
}
```

- [ ] **Step 2: Generate the migration without applying it**

Run: `yarn prisma migrate dev --create-only --name loyalty_redemption`
Expected: a new folder `prisma/migrations/<timestamp>_loyalty_redemption/migration.sql` containing `ALTER TABLE "Order" ADD COLUMN ...`, the FK, and `ALTER TYPE "LoyaltyTransactionReason" ADD VALUE 'REDEMPTION_REVERSAL'`.

- [ ] **Step 3: Append the `REDEMPTION` partial unique index to that migration**

Add to the bottom of the generated `migration.sql`:

```sql
-- Exactly-once redemption debit per order: a replayed/concurrent webhook
-- delivery that tries to insert a second REDEMPTION row for the same order
-- hits this and raises P2002, which applyRedemption swallows as a no-op.
CREATE UNIQUE INDEX "LoyaltyTransaction_orderId_redemption_key"
  ON "LoyaltyTransaction" ("orderId")
  WHERE "reason" = 'REDEMPTION';
```

- [ ] **Step 4: Apply the migration and regenerate the client**

Run: `yarn prisma migrate dev`
Expected: migration applies cleanly; Prisma Client regenerates with `loyaltyRewardId`, `loyaltyPointsSpent`, and `REDEMPTION_REVERSAL` available.

- [ ] **Step 5: Verify the generated enum**

Run: `grep -n "REDEMPTION_REVERSAL" src/generated/prisma/enums.ts`
Expected: one match (the new value is in the generated client).

- [ ] **Step 6: Commit**

```bash
git add prisma/schema.prisma prisma/migrations src/generated/prisma
git commit -m "feat(loyalty): add order redemption fields + REDEMPTION partial unique index"
```

---

### Task 4: Second migration — the `REDEMPTION_REVERSAL` partial unique index

**Files:**
- Create: `prisma/migrations/<timestamp>_loyalty_redemption_reversal_index/migration.sql`

The `REDEMPTION_REVERSAL` value committed in Task 3 can now be referenced.

- [ ] **Step 1: Create an empty migration**

Run: `yarn prisma migrate dev --create-only --name loyalty_redemption_reversal_index`
Expected: a new migration folder with an empty (or near-empty) `migration.sql`.

- [ ] **Step 2: Add the partial unique index**

Put this in the new `migration.sql`:

```sql
-- Exactly-once redemption reversal per order: a refund and the charge.refunded
-- webhook can both fire reverseRedemption; the second insert hits this and
-- raises P2002, swallowed as a no-op.
CREATE UNIQUE INDEX "LoyaltyTransaction_orderId_redemptionReversal_key"
  ON "LoyaltyTransaction" ("orderId")
  WHERE "reason" = 'REDEMPTION_REVERSAL';
```

- [ ] **Step 3: Apply**

Run: `yarn prisma migrate dev`
Expected: applies cleanly.

- [ ] **Step 4: Commit**

```bash
git add prisma/migrations
git commit -m "feat(loyalty): add REDEMPTION_REVERSAL partial unique index"
```

---

### Task 5: `LoyaltyService.quoteRedemption` — validate a redemption

**Files:**
- Modify: `src/loyalty/loyalty.service.ts` (imports + new method)
- Test: `src/loyalty/loyalty.service.spec.ts` (create)

- [ ] **Step 1: Write the failing tests**

Create `src/loyalty/loyalty.service.spec.ts`:

```ts
import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { LoyaltyService } from './loyalty.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CACHE_MANAGER } from '@nestjs/cache-manager';

function makePrismaMock() {
  return {
    loyaltyProgram: { findUnique: vi.fn() },
    loyaltyReward: { findUnique: vi.fn() },
    customer: { findUnique: vi.fn() },
  };
}

function buildReward(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rw_1',
    pointCost: 200,
    isActive: true,
    program: { organizationId: 'org_1' },
    menuItem: { id: 'mi_1', name: 'Garlic Bread', status: 'ACTIVE' },
    ...overrides,
  };
}

async function build(prisma: ReturnType<typeof makePrismaMock>) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      LoyaltyService,
      { provide: PrismaService, useValue: prisma },
      { provide: CACHE_MANAGER, useValue: { get: vi.fn(), set: vi.fn(), del: vi.fn() } },
    ],
  }).compile();
  return moduleRef.get(LoyaltyService);
}

describe('LoyaltyService.quoteRedemption', () => {
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(() => {
    prisma = makePrismaMock();
    prisma.loyaltyProgram.findUnique.mockResolvedValue({ id: 'prog_1', isActive: true });
    prisma.loyaltyReward.findUnique.mockResolvedValue(buildReward());
    prisma.customer.findUnique.mockResolvedValue({ accountId: 'acct_1', loyaltyPoints: 500 });
  });

  const params = { organizationId: 'org_1', customerId: 'c1', rewardId: 'rw_1', subtotalInCents: 1500 };

  it('returns the reward, menu item, and point cost on the happy path', async () => {
    const service = await build(prisma);
    const quote = await service.quoteRedemption(params);
    expect(quote).toMatchObject({ menuItemId: 'mi_1', menuItemName: 'Garlic Bread', pointCost: 200 });
  });

  it('rejects when the cart has no paid items', async () => {
    const service = await build(prisma);
    await expect(service.quoteRedemption({ ...params, subtotalInCents: 0 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the program is inactive', async () => {
    prisma.loyaltyProgram.findUnique.mockResolvedValue({ id: 'prog_1', isActive: false });
    const service = await build(prisma);
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a reward from another org', async () => {
    prisma.loyaltyReward.findUnique.mockResolvedValue(buildReward({ program: { organizationId: 'org_OTHER' } }));
    const service = await build(prisma);
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the reward menu item is not ACTIVE', async () => {
    prisma.loyaltyReward.findUnique.mockResolvedValue(buildReward({ menuItem: { id: 'mi_1', name: 'X', status: 'ARCHIVED' } }));
    const service = await build(prisma);
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a guest (no accountId)', async () => {
    prisma.customer.findUnique.mockResolvedValue({ accountId: null, loyaltyPoints: 500 });
    const service = await build(prisma);
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the customer cannot afford the reward', async () => {
    prisma.customer.findUnique.mockResolvedValue({ accountId: 'acct_1', loyaltyPoints: 100 });
    const service = await build(prisma);
    await expect(service.quoteRedemption(params)).rejects.toBeInstanceOf(BadRequestException);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `yarn test src/loyalty/loyalty.service.spec.ts`
Expected: FAIL — `service.quoteRedemption is not a function`.

- [ ] **Step 3: Implement `quoteRedemption`**

In `src/loyalty/loyalty.service.ts`, update the imports:

```ts
import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
```

and the prisma-client import to add `Prisma` and `MenuItemStatus`:

```ts
import {
  LoyaltyEarnMode,
  LoyaltyTransactionReason,
  MenuItemStatus,
  Prisma,
  type LoyaltyProgram,
  type LoyaltyReward,
} from 'src/generated/prisma/client';
```

Add this interface near the other exported interfaces (after `CreditEarnResult`):

```ts
export interface RedemptionQuote {
  reward: LoyaltyReward;
  menuItemId: string;
  menuItemName: string;
  pointCost: number;
}
```

Add the method to the class (place it after `reverseOrderEarn`):

```ts
  /**
   * Validate that a customer may redeem a reward on this order. Read-only —
   * used at order creation to fail fast. `subtotalInCents` is the PAID subtotal:
   * a reward must ride a real order, never be the whole cart. Pass a tx to run
   * inside the createOrder transaction.
   */
  async quoteRedemption(
    params: { organizationId: string; customerId: string; rewardId: string; subtotalInCents: number },
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<RedemptionQuote> {
    if (params.subtotalInCents <= 0) {
      throw new BadRequestException('Add the reward to an order with at least one paid item.');
    }

    const program = await tx.loyaltyProgram.findUnique({ where: { organizationId: params.organizationId } });
    if (!program || !program.isActive) {
      throw new BadRequestException('The loyalty program is not active.');
    }

    const reward = await tx.loyaltyReward.findUnique({
      where: { id: params.rewardId },
      include: {
        program: { select: { organizationId: true } },
        menuItem: { select: { id: true, name: true, status: true } },
      },
    });
    if (!reward || reward.program.organizationId !== params.organizationId || !reward.isActive) {
      throw new BadRequestException('Reward not found.');
    }
    if (!reward.menuItem || reward.menuItem.status !== MenuItemStatus.ACTIVE) {
      throw new BadRequestException('This reward is currently unavailable.');
    }

    const customer = await tx.customer.findUnique({
      where: { id: params.customerId },
      select: { accountId: true, loyaltyPoints: true },
    });
    if (!customer?.accountId) {
      throw new BadRequestException('Sign in to redeem rewards.');
    }
    if (customer.loyaltyPoints < reward.pointCost) {
      throw new BadRequestException('Not enough points for this reward.');
    }

    return {
      reward,
      menuItemId: reward.menuItem.id,
      menuItemName: reward.menuItem.name,
      pointCost: reward.pointCost,
    };
  }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `yarn test src/loyalty/loyalty.service.spec.ts`
Expected: PASS (all 7 cases).

- [ ] **Step 5: Commit**

```bash
git add src/loyalty/loyalty.service.ts src/loyalty/loyalty.service.spec.ts
git commit -m "feat(loyalty): add quoteRedemption validation"
```

---

### Task 6: `LoyaltyService.applyRedemption` — debit points, idempotently

**Files:**
- Modify: `src/loyalty/loyalty.service.ts`
- Test: `src/loyalty/loyalty.service.spec.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/loyalty/loyalty.service.spec.ts`:

```ts
import { LoyaltyTransactionReason } from '../generated/prisma/client.js';

describe('LoyaltyService.applyRedemption', () => {
  function makeApplyPrisma() {
    return { $transaction: vi.fn(), customer: { update: vi.fn() }, loyaltyTransaction: { create: vi.fn() } };
  }
  async function buildApply(prisma: ReturnType<typeof makeApplyPrisma>) {
    const moduleRef = await Test.createTestingModule({
      providers: [
        LoyaltyService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: { get: vi.fn(), set: vi.fn(), del: vi.fn() } },
      ],
    }).compile();
    return moduleRef.get(LoyaltyService);
  }
  const params = { customerId: 'c1', rewardId: 'rw_1', orderId: 'o1', pointCost: 200 };

  it('runs the debit transaction once', async () => {
    const prisma = makeApplyPrisma();
    prisma.$transaction.mockResolvedValue([]);
    const service = await buildApply(prisma);
    await service.applyRedemption(params);
    expect(prisma.$transaction).toHaveBeenCalledOnce();
  });

  it('is a no-op when the REDEMPTION row already exists (P2002)', async () => {
    const prisma = makeApplyPrisma();
    const { Prisma } = await import('../generated/prisma/client.js');
    prisma.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
    );
    const service = await buildApply(prisma);
    await expect(service.applyRedemption(params)).resolves.toBeUndefined();
  });

  it('rethrows non-P2002 errors', async () => {
    const prisma = makeApplyPrisma();
    prisma.$transaction.mockRejectedValue(new Error('db down'));
    const service = await buildApply(prisma);
    await expect(service.applyRedemption(params)).rejects.toThrow('db down');
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `yarn test src/loyalty/loyalty.service.spec.ts -t applyRedemption`
Expected: FAIL — `service.applyRedemption is not a function`.

- [ ] **Step 3: Implement `applyRedemption`**

Add to `LoyaltyService` (after `quoteRedemption`):

```ts
  /**
   * Debit points for a redeemed reward. Atomic: decrement the balance and write
   * the REDEMPTION ledger row in one transaction. Idempotent via the
   * `LoyaltyTransaction_orderId_redemption_key` partial unique index — a replayed
   * or concurrent webhook delivery raises P2002 on the second insert, which we
   * swallow, so points are never double-debited. Called from the
   * payment_intent.succeeded handler.
   */
  async applyRedemption(params: {
    customerId: string;
    rewardId: string;
    orderId: string;
    pointCost: number;
  }): Promise<void> {
    try {
      await this.prisma.$transaction([
        this.prisma.customer.update({
          where: { id: params.customerId },
          data: { loyaltyPoints: { decrement: params.pointCost } },
        }),
        this.prisma.loyaltyTransaction.create({
          data: {
            customerId: params.customerId,
            delta: -params.pointCost,
            reason: LoyaltyTransactionReason.REDEMPTION,
            orderId: params.orderId,
            rewardId: params.rewardId,
          },
        }),
      ]);
      this.logger.log(`Redeemed ${params.pointCost} pt from customer ${params.customerId} for order ${params.orderId}`);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        this.logger.debug(`Redemption already applied for order ${params.orderId}; skipping`);
        return;
      }
      throw err;
    }
  }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `yarn test src/loyalty/loyalty.service.spec.ts -t applyRedemption`
Expected: PASS (3 cases).

- [ ] **Step 5: Commit**

```bash
git add src/loyalty/loyalty.service.ts src/loyalty/loyalty.service.spec.ts
git commit -m "feat(loyalty): add idempotent applyRedemption debit"
```

---

### Task 7: `LoyaltyService.reverseRedemption` — credit points back on refund

**Files:**
- Modify: `src/loyalty/loyalty.service.ts`
- Test: `src/loyalty/loyalty.service.spec.ts`

- [ ] **Step 1: Write the failing tests**

Append to `src/loyalty/loyalty.service.spec.ts`:

```ts
describe('LoyaltyService.reverseRedemption', () => {
  function makeReversePrisma() {
    return {
      loyaltyTransaction: { findFirst: vi.fn(), create: vi.fn() },
      customer: { update: vi.fn() },
      $transaction: vi.fn(),
    };
  }
  async function buildReverse(prisma: ReturnType<typeof makeReversePrisma>) {
    const moduleRef = await Test.createTestingModule({
      providers: [
        LoyaltyService,
        { provide: PrismaService, useValue: prisma },
        { provide: CACHE_MANAGER, useValue: { get: vi.fn(), set: vi.fn(), del: vi.fn() } },
      ],
    }).compile();
    return moduleRef.get(LoyaltyService);
  }

  it('does nothing when there was no redemption', async () => {
    const prisma = makeReversePrisma();
    prisma.loyaltyTransaction.findFirst.mockResolvedValue(null);
    const service = await buildReverse(prisma);
    await service.reverseRedemption('o1');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('credits the redeemed points back in one transaction', async () => {
    const prisma = makeReversePrisma();
    prisma.loyaltyTransaction.findFirst.mockResolvedValue({ customerId: 'c1', delta: -200, rewardId: 'rw_1' });
    prisma.$transaction.mockResolvedValue([]);
    const service = await buildReverse(prisma);
    await service.reverseRedemption('o1');
    expect(prisma.$transaction).toHaveBeenCalledOnce();
  });

  it('is a no-op when the reversal already exists (P2002)', async () => {
    const prisma = makeReversePrisma();
    prisma.loyaltyTransaction.findFirst.mockResolvedValue({ customerId: 'c1', delta: -200, rewardId: 'rw_1' });
    const { Prisma } = await import('../generated/prisma/client.js');
    prisma.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
    );
    const service = await buildReverse(prisma);
    await expect(service.reverseRedemption('o1')).resolves.toBeUndefined();
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `yarn test src/loyalty/loyalty.service.spec.ts -t reverseRedemption`
Expected: FAIL — `service.reverseRedemption is not a function`.

- [ ] **Step 3: Implement `reverseRedemption`**

Add to `LoyaltyService` (after `applyRedemption`):

```ts
  /**
   * Credit redeemed points back on a full refund / cancel-after-capture. Mirror
   * of reverseOrderEarn, but writes its own REDEMPTION_REVERSAL reason so it
   * never collides with the earn reversal on an order that had both. Idempotent
   * via the `LoyaltyTransaction_orderId_redemptionReversal_key` partial unique
   * index — a refund and the charge.refunded webhook can both call this; the
   * second insert raises P2002, swallowed as a no-op.
   */
  async reverseRedemption(orderId: string): Promise<void> {
    const redemption = await this.prisma.loyaltyTransaction.findFirst({
      where: { orderId, reason: LoyaltyTransactionReason.REDEMPTION },
    });
    if (!redemption) return;

    const points = -redemption.delta; // delta was negative; credit back the positive amount
    if (points <= 0) return;

    try {
      await this.prisma.$transaction([
        this.prisma.customer.update({
          where: { id: redemption.customerId },
          data: { loyaltyPoints: { increment: points } },
        }),
        this.prisma.loyaltyTransaction.create({
          data: {
            customerId: redemption.customerId,
            delta: points,
            reason: LoyaltyTransactionReason.REDEMPTION_REVERSAL,
            orderId,
            rewardId: redemption.rewardId,
            note: 'Order refunded',
          },
        }),
      ]);
      this.logger.log(`Reversed ${points} pt redemption for refunded order ${orderId}`);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        this.logger.debug(`Redemption reversal already recorded for order ${orderId}; skipping`);
        return;
      }
      throw err;
    }
  }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `yarn test src/loyalty/loyalty.service.spec.ts -t reverseRedemption`
Expected: PASS (3 cases).

- [ ] **Step 5: Commit**

```bash
git add src/loyalty/loyalty.service.ts src/loyalty/loyalty.service.spec.ts
git commit -m "feat(loyalty): add idempotent reverseRedemption credit-back"
```

---

### Task 8: Record redemption intent at order creation

**Files:**
- Modify: `src/dispatch/dto/create-order.dto.ts` (add `loyaltyRewardId`)
- Modify: `src/dispatch/dispatch.service.ts:262-348` (`createOrder`)
- Test: `src/dispatch/dispatch.service.spec.ts` (create) — focused unit test on the redemption branch

- [ ] **Step 1: Add the DTO field**

In `src/dispatch/dto/create-order.dto.ts`, add after the `couponCode` field (~line 161):

```ts
  /**
   * Optional loyalty reward to redeem. Server re-validates against the signed-in
   * customer's balance; the reward's menu item is added as a $0 line and the
   * points are debited on payment capture.
   */
  @IsString()
  @IsOptional()
  loyaltyRewardId?: string;
```

- [ ] **Step 2: Write the failing test**

Create `src/dispatch/dispatch.service.spec.ts`. This test drives `createOrder` with a fake transactional prisma and asserts the redemption branch adds a $0 line and stamps the order. It stubs the parts of `createOrder` unrelated to redemption (customer lookup, order number) via the mock.

```ts
import { Test } from '@nestjs/testing';
import { DispatchService } from './dispatch.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { LoyaltyService } from '../loyalty/loyalty.service.js';
import { CouponRedemptionService } from '../coupons/coupon-redemption.service.js';
import { EmailService } from '../notifications/email.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { OrderEventsService } from '../order-events/order-events.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { DoorDashService } from '../doordash/doordash.service.js';
import { UberDirectService } from '../uber-direct/uber-direct.service.js';
import { DISPATCH_QUEUE } from '../queues/queues.module.js';
import { getQueueToken } from '@nestjs/bullmq';

function makeTx() {
  return {
    restaurant: { findUniqueOrThrow: vi.fn().mockResolvedValue({ organizationId: 'org_1', province: 'ON', collectsTax: false }) },
    customer: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: 'c1', accountId: 'acct_1' }),
      update: vi.fn(),
    },
    order: {
      findFirst: vi.fn().mockResolvedValue({ orderNumber: 7 }),
      create: vi.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'o1', ...data })),
    },
  };
}

async function build(deps: { prisma: any; loyalty: any; coupon: any }) {
  const noop = () => ({});
  const moduleRef = await Test.createTestingModule({
    providers: [
      DispatchService,
      { provide: PrismaService, useValue: deps.prisma },
      { provide: LoyaltyService, useValue: deps.loyalty },
      { provide: CouponRedemptionService, useValue: deps.coupon },
      { provide: EmailService, useValue: noop() },
      { provide: RealtimeService, useValue: noop() },
      { provide: OrderEventsService, useValue: noop() },
      { provide: PaymentsService, useValue: noop() },
      { provide: DoorDashService, useValue: noop() },
      { provide: UberDirectService, useValue: noop() },
      { provide: getQueueToken(DISPATCH_QUEUE), useValue: { add: vi.fn() } },
    ],
  }).compile();
  return moduleRef.get(DispatchService);
}

const baseDto = {
  restaurantId: 'r1',
  customerName: 'Jo Shopper',
  customerEmail: 'jo@example.com',
  customerPhone: '5551234567',
  items: [{ menuItemId: 'm1', name: 'Pho', quantity: 1, unitPriceInCents: 1500 }],
  subtotalInCents: 1500,
  taxInCents: 0,
  totalInCents: 1500,
};

describe('DispatchService.createOrder — loyalty redemption', () => {
  it('adds a $0 reward line and stamps the order when redeeming', async () => {
    const tx = makeTx();
    const prisma = { $transaction: vi.fn().mockImplementation((cb) => cb(tx)) };
    const loyalty = {
      quoteRedemption: vi.fn().mockResolvedValue({ reward: { id: 'rw_1' }, menuItemId: 'mi_free', menuItemName: 'Garlic Bread', pointCost: 200 }),
    };
    const service = await build({ prisma, loyalty, coupon: { quote: vi.fn(), recordUsage: vi.fn() } });

    await service.createOrder({ ...baseDto, loyaltyRewardId: 'rw_1' }, { accountId: 'acct_1' });

    expect(loyalty.quoteRedemption).toHaveBeenCalledWith(
      expect.objectContaining({ rewardId: 'rw_1', subtotalInCents: 1500, customerId: 'c1' }),
      tx,
    );
    const created = tx.order.create.mock.calls[0][0].data;
    expect(created.loyaltyRewardId).toBe('rw_1');
    expect(created.loyaltyPointsSpent).toBe(200);
    const lines = created.items.create;
    const freeLine = lines.find((l: any) => l.menuItemId === 'mi_free');
    expect(freeLine).toMatchObject({ name: 'Garlic Bread', quantity: 1, unitPriceInCents: 0, totalInCents: 0 });
  });

  it('does not call quoteRedemption when no reward is supplied', async () => {
    const tx = makeTx();
    const prisma = { $transaction: vi.fn().mockImplementation((cb) => cb(tx)) };
    const loyalty = { quoteRedemption: vi.fn() };
    const service = await build({ prisma, loyalty, coupon: { quote: vi.fn(), recordUsage: vi.fn() } });

    await service.createOrder(baseDto, { accountId: 'acct_1' });

    expect(loyalty.quoteRedemption).not.toHaveBeenCalled();
    expect(tx.order.create.mock.calls[0][0].data.loyaltyRewardId).toBeNull();
  });
});
```

- [ ] **Step 2b: Run the test to verify it fails**

Run: `yarn test src/dispatch/dispatch.service.spec.ts`
Expected: FAIL — the created order has no `loyaltyRewardId` / no $0 line.

- [ ] **Step 3: Implement the redemption branch in `createOrder`**

In `src/dispatch/dispatch.service.ts`, immediately after the coupon block (after line 277, before the `totalInCents` computation), add:

```ts
      let loyaltyRewardId: string | null = null;
      let loyaltyPointsSpent = 0;
      let rewardLine: {
        menuItemId: string;
        name: string;
        quantity: number;
        unitPriceInCents: number;
        totalInCents: number;
        modifiers: { create: [] };
      } | null = null;
      if (dto.loyaltyRewardId) {
        const quote = await this.loyalty.quoteRedemption(
          {
            organizationId: restaurant.organizationId,
            customerId: customer.id,
            rewardId: dto.loyaltyRewardId,
            subtotalInCents: dto.subtotalInCents,
          },
          tx,
        );
        loyaltyRewardId = quote.reward.id;
        loyaltyPointsSpent = quote.pointCost;
        rewardLine = {
          menuItemId: quote.menuItemId,
          name: quote.menuItemName,
          quantity: 1,
          unitPriceInCents: 0,
          totalInCents: 0,
          modifiers: { create: [] },
        };
      }
```

In the `tx.order.create({ data: { ... } })` call, add these two fields alongside `discountInCents`/`totalInCents` (~line 304):

```ts
          discountInCents,
          totalInCents,
          loyaltyRewardId,
          loyaltyPointsSpent,
```

And change the `items: { create: dto.items.map(...) }` so the reward line is appended. Replace the `items: {` block's `create:` value:

```ts
          items: {
            create: [
              ...dto.items.map((item) => {
                const modifierTotal = (item.modifiers ?? []).reduce(
                  (sum, m) => sum + m.priceInCents * (m.quantity ?? 1),
                  0,
                );
                return {
                  menuItemId: item.menuItemId,
                  name: item.name,
                  quantity: item.quantity,
                  unitPriceInCents: item.unitPriceInCents,
                  totalInCents: item.quantity * item.unitPriceInCents + modifierTotal,
                  notes: item.notes,
                  modifiers: {
                    create: (item.modifiers ?? []).map((mod) => ({
                      modifierId: mod.modifierId,
                      name: mod.name,
                      priceInCents: mod.priceInCents,
                      quantity: mod.quantity ?? 1,
                    })),
                  },
                };
              }),
              ...(rewardLine ? [rewardLine] : []),
            ],
          },
```

> Note: the free line is `$0`, so `subtotalInCents`, `taxInCents`, and `totalInCents` are unchanged, and the existing earn (computed on subtotal) is unaffected — exactly per spec.

- [ ] **Step 4: Run the test to verify it passes**

Run: `yarn test src/dispatch/dispatch.service.spec.ts`
Expected: PASS (both cases).

- [ ] **Step 5: Commit**

```bash
git add src/dispatch/dto/create-order.dto.ts src/dispatch/dispatch.service.ts src/dispatch/dispatch.service.spec.ts
git commit -m "feat(loyalty): record redemption intent + $0 reward line at order creation"
```

---

### Task 9: Commit the redemption debit on payment capture

**Files:**
- Modify: `src/payments/payments.service.ts` (`handlePaymentIntentSucceeded` from Task 1)
- Test: `src/payments/payments.service.spec.ts`

- [ ] **Step 1: Add the failing test**

Append a case inside the existing `describe('PaymentsService — capture idempotency', ...)` block in `src/payments/payments.service.spec.ts`:

```ts
  it('applies the redemption when the captured order has a stamped reward', async () => {
    deps.prisma.order.updateMany.mockResolvedValue({ count: 1 });
    deps.prisma.order.findUnique.mockResolvedValue({ customerId: 'c1', loyaltyRewardId: 'rw_1', loyaltyPointsSpent: 200 });
    const service = await build(deps);

    await service.handleWebhookEvent(succeededEvent('o1'));

    expect(deps.loyalty.applyRedemption).toHaveBeenCalledExactlyOnceWith({
      customerId: 'c1',
      rewardId: 'rw_1',
      orderId: 'o1',
      pointCost: 200,
    });
    expect(deps.dispatch.dispatchOrder).toHaveBeenCalledExactlyOnceWith('o1');
  });

  it('skips redemption when the order has no reward', async () => {
    deps.prisma.order.updateMany.mockResolvedValue({ count: 1 });
    deps.prisma.order.findUnique.mockResolvedValue({ customerId: 'c1', loyaltyRewardId: null, loyaltyPointsSpent: 0 });
    const service = await build(deps);

    await service.handleWebhookEvent(succeededEvent('o1'));

    expect(deps.loyalty.applyRedemption).not.toHaveBeenCalled();
  });
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `yarn test src/payments/payments.service.spec.ts -t "applies the redemption"`
Expected: FAIL — `applyRedemption` is never called.

- [ ] **Step 3: Insert the redemption commit into the handler**

In `handlePaymentIntentSucceeded` (the Task 1 version), between the `if (res.count === 0) { ... return; }` block and the `await this.dispatchService.dispatchOrder(orderId);` line, insert:

```ts
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { customerId: true, loyaltyRewardId: true, loyaltyPointsSpent: true },
    });
    if (order?.loyaltyRewardId && order.customerId && order.loyaltyPointsSpent > 0) {
      await this.loyalty.applyRedemption({
        customerId: order.customerId,
        rewardId: order.loyaltyRewardId,
        orderId,
        pointCost: order.loyaltyPointsSpent,
      });
    }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `yarn test src/payments/payments.service.spec.ts`
Expected: PASS (all capture-idempotency cases including the two new ones).

- [ ] **Step 5: Commit**

```bash
git add src/payments/payments.service.ts src/payments/payments.service.spec.ts
git commit -m "feat(loyalty): debit redeemed points on payment capture"
```

---

### Task 10: Reverse the redemption on full refund

**Files:**
- Modify: `src/payments/payments.service.ts` (`refundOrder` :295-298; `handleChargeRefunded` :373-375)
- Test: `src/payments/payments.service.spec.ts`

Both full-refund paths already call `reverseOrderEarn`. Add `reverseRedemption` right after each.

- [ ] **Step 1: Write the failing test**

Append to `src/payments/payments.service.spec.ts`:

```ts
describe('PaymentsService — refund reverses redemption', () => {
  it('reverses redemption on a full refund via refundOrder', async () => {
    const deps = makeDeps();
    deps.prisma.order.findUnique.mockResolvedValue({
      id: 'o1',
      restaurant: { organizationId: 'org_1' },
      paymentMethod: 'ONLINE',
      stripePaymentIntentId: 'pi_1',
      paymentStatus: 'CAPTURED',
      totalInCents: 1500,
      refundedInCents: 0,
      refundReason: null,
      refundedBy: null,
    });
    deps.prisma.order.update.mockResolvedValue({ id: 'o1' });
    (deps.stripe as any).refunds = { create: vi.fn().mockResolvedValue({ id: 're_1' }) };
    const service = await build(deps);

    await service.refundOrder('o1', 'org_1', {});

    expect(deps.loyalty.reverseOrderEarn).toHaveBeenCalledWith('o1');
    expect(deps.loyalty.reverseRedemption).toHaveBeenCalledWith('o1');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `yarn test src/payments/payments.service.spec.ts -t "reverses redemption"`
Expected: FAIL — `reverseRedemption` is never called.

- [ ] **Step 3: Add the reversal calls**

In `refundOrder`, inside the existing `if (fullyRefunded) { ... }` block (line 295-298), add the redemption reversal after the earn reversal:

```ts
    if (fullyRefunded) {
      await this.loyalty.reverseOrderEarn(order.id);
      await this.loyalty.reverseRedemption(order.id);
      await this.realtime.emitOrderStatusById(order.id, OrderStatus.REFUNDED);
    }
```

In `handleChargeRefunded`, in its `if (fullyRefunded) { ... }` block (line 373-375), add:

```ts
    if (fullyRefunded) {
      await this.loyalty.reverseOrderEarn(order.id);
      await this.loyalty.reverseRedemption(order.id);
    }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `yarn test src/payments/payments.service.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/payments/payments.service.ts src/payments/payments.service.spec.ts
git commit -m "feat(loyalty): reverse redemption on full refund"
```

---

### Task 11: Read endpoint — list redeemable rewards for the checkout UI

**Files:**
- Modify: `src/shopper/shopper.service.ts` (new `getRedeemableRewardsForOrg`)
- Modify: `src/shopper/shopper-bridged.controller.ts` (new `GET /shopper/loyalty-rewards`)
- Test: `src/shopper/shopper.service.spec.ts`

Returns the active rewards (with ACTIVE menu items) plus the shopper's balance and an `affordable` flag per reward. Queries Prisma directly — consistent with the existing `getLoyaltyForOrg` — so no module wiring changes.

- [ ] **Step 1: Write the failing test**

Append to `src/shopper/shopper.service.spec.ts` (follow the file's existing setup; this self-contained block builds its own module):

```ts
import { Test as RewardsTest } from '@nestjs/testing';
import { ShopperService as RewardsShopperService } from './shopper.service.js';
import { PrismaService as RewardsPrisma } from '../prisma/prisma.service.js';
import { SHOPPER_CLERK_CLIENT } from './shopper-clerk.provider.js';

describe('ShopperService.getRedeemableRewardsForOrg', () => {
  function makePrisma() {
    return {
      loyaltyProgram: { findUnique: vi.fn() },
      customer: { findFirst: vi.fn() },
      loyaltyReward: { findMany: vi.fn() },
    };
  }
  async function build(prisma: ReturnType<typeof makePrisma>) {
    const moduleRef = await RewardsTest.createTestingModule({
      providers: [
        RewardsShopperService,
        { provide: RewardsPrisma, useValue: prisma },
        { provide: SHOPPER_CLERK_CLIENT, useValue: { users: { getUser: vi.fn() } } },
      ],
    }).compile();
    return moduleRef.get(RewardsShopperService);
  }

  it('returns empty when the program is inactive', async () => {
    const prisma = makePrisma();
    prisma.loyaltyProgram.findUnique.mockResolvedValue({ id: 'p1', isActive: false });
    const service = await build(prisma);
    await expect(service.getRedeemableRewardsForOrg('acct_1', 'org_1')).resolves.toEqual({ loyaltyPoints: 0, rewards: [] });
  });

  it('flags affordability against the balance', async () => {
    const prisma = makePrisma();
    prisma.loyaltyProgram.findUnique.mockResolvedValue({ id: 'p1', isActive: true });
    prisma.customer.findFirst.mockResolvedValue({ loyaltyPoints: 250 });
    prisma.loyaltyReward.findMany.mockResolvedValue([
      { id: 'rw_1', name: 'Garlic Bread', pointCost: 200, menuItemId: 'mi_1' },
      { id: 'rw_2', name: 'Free Pho', pointCost: 600, menuItemId: 'mi_2' },
    ]);
    const service = await build(prisma);
    const result = await service.getRedeemableRewardsForOrg('acct_1', 'org_1');
    expect(result.loyaltyPoints).toBe(250);
    expect(result.rewards).toEqual([
      { id: 'rw_1', name: 'Garlic Bread', pointCost: 200, menuItemId: 'mi_1', affordable: true },
      { id: 'rw_2', name: 'Free Pho', pointCost: 600, menuItemId: 'mi_2', affordable: false },
    ]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `yarn test src/shopper/shopper.service.spec.ts -t getRedeemableRewardsForOrg`
Expected: FAIL — `service.getRedeemableRewardsForOrg is not a function`.

- [ ] **Step 3: Implement the service method**

In `src/shopper/shopper.service.ts`, add (after `getLoyaltyForOrg`):

```ts
  /**
   * Active, redeemable rewards for the checkout UI, scoped to the bridge
   * session's org. Filters to active rewards whose menu item is still ACTIVE,
   * and flags affordability against the shopper's balance (0 if no row yet).
   */
  async getRedeemableRewardsForOrg(accountId: string, organizationId: string) {
    const program = await this.prisma.loyaltyProgram.findUnique({
      where: { organizationId },
      select: { id: true, isActive: true },
    });
    if (!program || !program.isActive) return { loyaltyPoints: 0, rewards: [] };

    const customer = await this.prisma.customer.findFirst({
      where: { accountId, organizationId },
      select: { loyaltyPoints: true },
    });
    const loyaltyPoints = customer?.loyaltyPoints ?? 0;

    const rewards = await this.prisma.loyaltyReward.findMany({
      where: { programId: program.id, isActive: true, menuItem: { status: 'ACTIVE' } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, name: true, pointCost: true, menuItemId: true },
    });

    return {
      loyaltyPoints,
      rewards: rewards.map((r) => ({ ...r, affordable: loyaltyPoints >= r.pointCost })),
    };
  }
```

- [ ] **Step 4: Add the controller route**

In `src/shopper/shopper-bridged.controller.ts`, add after the `loyalty-balance` handler (after line 62):

```ts
  /**
   * Redeemable rewards for THIS storefront's org, with the shopper's balance and
   * an affordability flag per reward. Feeds the checkout reward picker. Scoped
   * to the bridge session's org like loyalty-balance.
   */
  @Get('loyalty-rewards')
  @BridgedShopperAuth()
  async loyaltyRewards(@Req() req: Request) {
    const session = req.bridgeSession;
    if (!session) throw new BadRequestException('No bridge session');
    return this.shopper.getRedeemableRewardsForOrg(session.shopperId, session.organizationId);
  }
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `yarn test src/shopper/shopper.service.spec.ts -t getRedeemableRewardsForOrg`
Expected: PASS (both cases).

- [ ] **Step 6: Commit**

```bash
git add src/shopper/shopper.service.ts src/shopper/shopper-bridged.controller.ts src/shopper/shopper.service.spec.ts
git commit -m "feat(loyalty): add loyalty-rewards read endpoint for checkout"
```

---

### Task 12: Full suite + build green

**Files:** none (verification)

- [ ] **Step 1: Run the whole unit suite**

Run: `yarn test`
Expected: all specs pass, including the new loyalty/payments/dispatch/shopper specs.

- [ ] **Step 2: Type-check / build**

Run: `yarn build`
Expected: clean build.

- [ ] **Step 3: Commit any incidental fixes**

```bash
git add -A
git commit -m "chore(loyalty): green suite + build for redemption backend"
```

---

## Self-Review (completed during authoring)

- **Spec coverage:** reward-as-free-$0-line → Task 8; commit on capture → Task 9; idempotency via partial unique index → Tasks 3/4/6/7; reverse on full refund → Task 10; subtotal>0 / signed-in / program-active / item-active / affordability validation → Task 5; payment hardening (atomic capture + collapse endpoint) → Tasks 1/2; checkout reward read → Task 11. Activation/rate-change semantics in the spec need no code (already forward-only). The storefront UI is intentionally Plan 2.
- **Type consistency:** `quoteRedemption` returns `{ reward, menuItemId, menuItemName, pointCost }` and Task 8 consumes exactly those names; `applyRedemption`/`reverseRedemption` signatures match their call sites in Tasks 9/10; `loyaltyRewardId`/`loyaltyPointsSpent` field names are identical across schema (Task 3), DTO/createOrder (Task 8), and the capture handler (Task 9).
- **Placeholder scan:** every code/test step contains complete code and an exact `yarn` command with expected output.

## Out of scope (follow-ons)

1. **Plan 2 — storefront checkout UI:** reward picker in `OrderFlow`, one-tap auto-add of the $0 line with a "Redeemed · N pts" tag, signed-in gating, passing `loyaltyRewardId` to checkout, consuming `GET /shopper/loyalty-rewards`.
2. Storefront agent loyalty promotion (the original thread).
3. Refund idempotency-key fix (drop the mutable `refundedInCents` from the key).
4. Client-side checkout idempotency (request UUID + server dedup).

[webhooks.controller.ts:55]: courier-api/src/webhooks/webhooks.controller.ts
[webhooks.controller.ts:72]: courier-api/src/webhooks/webhooks.controller.ts
[payments.controller.ts:86]: courier-api/src/payments/payments.controller.ts
