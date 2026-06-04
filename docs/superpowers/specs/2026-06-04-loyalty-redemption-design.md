# Loyalty Points Redemption — Design

**Date:** 2026-06-04
**Status:** Draft for review
**Scope owner:** Vinay

## Problem

The platform has a points-based loyalty program with the schema, earning, and balance-display
already live: `LoyaltyProgram`, `LoyaltyReward` (a free menu item at a fixed point cost),
`Customer.loyaltyPoints`, and the `LoyaltyTransaction` ledger (`ORDER_EARN`, `REDEMPTION`,
`ADJUSTMENT`, `REFUND_REVERSAL`). Points are credited at fulfillment
(`LoyaltyService.creditOrderEarn`) and reversed on full refund (`reverseOrderEarn`). Shoppers
can already read their balance (`/shopper/loyalty-balance`).

The one missing piece is **redemption**: there is no way for a signed-in shopper to spend points
on a reward. There is no redeem endpoint, no `rewardId` on the order, no point-deduction logic,
and no checkout UI. Because of this gap, the program can't be honestly promoted — the storefront
agent correctly refused to advertise a redemption that doesn't exist.

This spec closes that gap.

## Goals

- A signed-in shopper can redeem points for a reward at checkout: the reward's menu item is added
  to their order **free**, and points are debited.
- The debit is **exactly-once** and safe against the known payment-webhook idempotency weaknesses
  (see "Idempotency model").
- Points are returned if the order never completes (failed payment, cancellation, full refund).

## Non-goals (explicitly out of scope here)

- **Storefront promotion** of the program (the original thread). Separate, small follow-on once the
  mechanic is real — gives the storefront agent a loyalty read tool + prompt update.
- **Customer account page** (order history / points ledger / rewards catalog as a standalone page).
  The shopper sees their balance and redeemable rewards *inline at checkout*; that is sufficient.
- **Reward types beyond "free menu item."** No $-off / %-off / free-delivery rewards (those live in
  Coupons). Matches the existing composer constraint.
- **Multiple rewards per order.** v1 is one reward per order.
- Broader payment hardening beyond the two fixes named below (refund-key fix, client-side checkout
  idempotency) — noted as related follow-ons, not blockers.

## Key decisions (settled in brainstorming)

### 0. Redemption requires a real order (no free-item-only checkout)

A reward can only be redeemed *as part of* an order — a shopper cannot check out with only the free
item. Because the reward line is $0, this reduces to a single rule: **`subtotalInCents > 0`** (at
least one paid item in the cart) at checkout. Validated server-authoritatively in `createOrder`; the
client hides/disables the redeem affordance when the paid cart is empty.

No dollar minimum in v1 (e.g. no "$10 to redeem"). A per-program minimum-order threshold is a
plausible future setting but is deliberately out of scope now.

### 1. Reward model: add the item free

Redeeming adds the reward's menu item to the order as a **$0, untaxed line item**. The paid subtotal
is unchanged; the shopper simply gets bonus food. The restaurant comps the item — it is their
program, run to retain their regulars. No discount math, no negative line items, no tax-basis
ambiguity. This matches "Free garlic bread — 200 pts" literally.

Consequences:
- `Order.subtotalInCents` continues to reflect only paid items, so **earn is unaffected** (earn is
  computed on subtotal; the free item is $0).
- Tax is computed on the paid subtotal only; the free line is untaxed.
- The restaurant payout (`computeRestaurantTransferInCents`, today = full total) is unchanged in
  formula — the restaurant absorbs the comped item's cost implicitly, which is correct.

### 2. Commit timing: debit on `payment_intent.succeeded`, idempotently

Points are debited when the payment is actually captured — riding the same webhook that already
flips the order to `CAPTURED` and calls `dispatchOrder` ([payments.service.ts:384-413]). This mirrors
how loyalty already works (earn commits at a fulfillment lifecycle event, not at order creation) and
means points are never spent on an unpaid/abandoned order.

- **Order creation** records *intent only*: validate the shopper can afford the reward (read-only,
  fail fast), add the $0 untaxed line item, and stamp `Order.loyaltyRewardId`. No debit yet.
- **`payment_intent.succeeded`** runs `applyRedemption(orderId)`: debit balance + write the
  `REDEMPTION` ledger row.
- **Full refund / cancel-after-capture** runs `reverseRedemption(orderId)`: credit the points back.
  Mirror of the existing `reverseOrderEarn`. (Failed/abandoned payments need no reversal because
  nothing was ever debited.)

### 3. Idempotency model: DB-level, not webhook-trust

The redemption commit must NOT rely on the webhook being exactly-once. An audit found the payment
idempotency is only partial (non-atomic capture guard; a second un-deduped webhook endpoint). So we
make the ledger write atomically idempotent at the database level:

> **Partial unique index on `LoyaltyTransaction (orderId) WHERE reason = 'REDEMPTION'`** (and the
> same for `REFUND_REVERSAL`).

Any double-fire — from the un-deduped endpoint, the capture race, or a Stripe replay — makes the
second insert throw a unique-violation, which `applyRedemption` catches and treats as a no-op. This
is atomic, race-proof, and needs no distributed lock. The points balance can never be double-debited.

The debit at commit is unconditional (we validated affordability at creation and the order is paid).
A balance can go slightly negative only in the rare race of two simultaneous *paid* orders redeeming
the same points — which the codebase already documents as legitimate (`balance == sum(ledger)` always
holds). Accepted for the pilot.

### 4. Two payment-idempotency hardening fixes (folded into this work)

Because redemption rides the capture webhook and depends on its side effects firing exactly once:

- **Make the capture transition atomic.** Replace the read-check-update in
  `handlePaymentIntentSucceeded` ([payments.service.ts:391-408]) with a compare-and-swap:
  ```ts
  const res = await this.prisma.order.updateMany({
    where: { id: orderId, paymentStatus: PaymentStatus.PENDING },
    data: { paymentStatus: PaymentStatus.CAPTURED, stripePaymentIntentId: pi.id, paidAt: new Date() },
  });
  if (res.count === 0) return; // already captured / lost the race
  await this.dispatchService.dispatchOrder(orderId);
  ```
  This makes `dispatchOrder` (and our redemption commit) fire exactly once even under concurrent
  delivery.
- **Collapse the webhook ingress.** Delete (or redirect to the deduped handler) the un-deduped
  `/v1/payments/webhook` endpoint ([payments.controller.ts:86]), leaving `/webhooks/stripe` as the
  single Stripe entry point.

## Program activation & rate-change semantics

Redemption makes points spendable, so any retroactive grant becomes real liability. The rule:
**earning is forward-only, and the `LoyaltyTransaction` ledger is never rewritten.**

- **Turning the program on does not backfill past orders.** Earning is gated on `program.isActive`
  at fulfillment ([loyalty.service.ts:141-146]) and nothing sweeps history. Backdating would mint
  unbounded redeemable liability the instant the toggle flips, for orders placed when no program
  existed.
- **Editing the earn rate is future-rated only — no recalculation.** The ledger is immutable
  (`balance == sum(ledger)` must always hold); `computeEarn` already reads the *current* program at
  fulfillment, so later orders earn at the new rate automatically. Recalculation could lower a
  balance and claw back points already redeemed — disallowed.
- **Edge (accepted, no special handling):** because earn fires at fulfillment, an order placed under
  the old state but *delivered after* activation / a rate change earns at the new state. Affects only
  in-flight orders.
- **Future opt-in, not built now:** launch goodwill ("here's 200 points for being a regular") is an
  explicit operator action written as `ADJUSTMENT` ledger rows — never backdated `ORDER_EARN`.
- **Dashboard copy:** toggling on or changing the rate should state "applies to future orders" so no
  retroactive sweep is expected.

## Data model changes

`schema.prisma`:

- `Order.loyaltyRewardId String?` + relation to `LoyaltyReward` (nullable; one reward per order).
- `Order.loyaltyPointsSpent Int @default(0)` — the point cost captured at the moment of redemption.
  The ledger row is authoritative for the balance, but a reward's `pointCost` can be edited later, so
  the order records what was actually charged for stable receipts and refund reversal.
- New `LoyaltyTransactionReason.REDEMPTION_REVERSAL` enum value — the credit-back of redeemed points
  on refund/cancel. Kept distinct from the earn-side `REFUND_REVERSAL` because an order can have BOTH
  an earn and a redemption; reusing one reason would collide (and would break `reverseOrderEarn`'s
  existing "any REFUND_REVERSAL row?" guard).
- Two partial unique indexes on `LoyaltyTransaction (orderId)` (Postgres partial indexes via raw SQL
  in the migration — Prisma can't declare a `WHERE` on `@@unique`):
  - `WHERE reason = 'REDEMPTION'` — the debit fires exactly once per order.
  - `WHERE reason = 'REDEMPTION_REVERSAL'` — the credit-back fires exactly once per order.
  - The existing `REFUND_REVERSAL` (earn reversal) is left untouched — out of scope.

Migration adds the column, the FK, the enum value, and the two partial unique indexes. No backfill.

## Backend

### LoyaltyService additions

- `quoteRedemption({ organizationId, customerId, rewardId }, tx?)` → validates:
  program active; reward exists, active, belongs to org; reward's menu item still exists and is
  available; customer is signed-in (`accountId` present); `customer.loyaltyPoints >= reward.pointCost`;
  cart has at least one paid item (`subtotalInCents > 0` — reward cannot be the whole order).
  Returns `{ reward, menuItem, pointCost }` or throws a typed error the checkout surfaces cleanly.
- `applyRedemption({ customerId, rewardId, orderId, pointCost })` → atomic txn: insert `REDEMPTION`
  ledger row (`delta = -pointCost`, `rewardId`, `orderId`) and decrement `customer.loyaltyPoints`.
  **Idempotent via the partial unique index** — catch the unique-violation and return without
  double-debiting.
- `reverseRedemption(orderId)` → if a `REDEMPTION` row exists for the order, credit the points back
  and write a `REDEMPTION_REVERSAL` row. Idempotent via the `REDEMPTION_REVERSAL` partial unique index
  (catch P2002 → no-op), so a refund + the `charge.refunded` webhook racing each other credit once.
  Mirror of `reverseOrderEarn`, but on its own reason so the two reversals never collide.

### CreateOrderDto

Add `loyaltyRewardId?: string` (optional, validated `@IsString`).

### DispatchService.createOrder

Inside the existing transaction, after the coupon block and before total computation
([dispatch.service.ts:262-282]):

- If `dto.loyaltyRewardId` and the resolved customer has an `accountId`:
  - `quoteRedemption(..., tx)` (read-only validation; throws → 400 to the client).
  - Append a synthetic `OrderItem`: `name = reward.name` (or the menu item name), `quantity = 1`,
    `unitPriceInCents = 0`, `totalInCents = 0`, `menuItemId = reward.menuItemId`, no modifiers.
  - Stamp `order.loyaltyRewardId = reward.id`.
  - **Do not debit here.** Subtotal/tax/total are computed exactly as today (free line contributes 0).

Guests (`accountId` null) attempting redemption are rejected — loyalty requires identity.

### Payment commit

In `handlePaymentIntentSucceeded`, after the atomic capture CAS succeeds and before/around
`dispatchOrder`: if `order.loyaltyRewardId` is set, call
`applyRedemption({ customerId, rewardId, orderId, pointCost })`. Idempotent; safe under replay.

### Refund / cancel

Wherever a full refund or a cancel-after-capture is processed (the same place
`reverseOrderEarn` is invoked / the `charge.refunded` reconciliation path), also call
`reverseRedemption(orderId)`. Partial refunds do **not** reverse redemption (mirrors the earn rule —
the free item already went out).

## Client (storefront-web)

In `OrderFlow` (cart/checkout):

- For a **signed-in** shopper, fetch balance + redeemable rewards (extend the existing
  `/shopper/loyalty-balance` read, or a sibling endpoint, to also return the reward catalog with
  `affordable: boolean` per reward).
- Render a compact "Rewards" affordance in the cart: list rewards, each showing name + point cost,
  enabled only if affordable. Tapping one **auto-adds** the reward's menu item to the cart as a $0
  line with a "Redeemed · N pts" tag; tapping again removes it. Pure client-side cart state — no
  points move yet.
- One reward per order: selecting a second replaces the first (or disable the rest once one is
  chosen).
- The redeem affordance is hidden/disabled until the cart has at least one paid item — a reward can't
  be the only thing in the order.
- On checkout, pass `loyaltyRewardId` in the `CreateOrderDto`. The server re-validates
  authoritatively; client selection is advisory.
- Guests see a subtle "Sign in to use your rewards" affordance instead (no redemption).

No standalone rewards page. No change to desktop pricing layout beyond the free line + tag.

## Edge cases & rules

- **Free item with required modifiers** (e.g. a drink needing a size): v1 adds the base item only,
  no modifiers. Reward items should be modifier-free; flag as a known limitation, ideally guided at
  reward-creation time later. Not a blocker.
- **Reward's menu item archived/unavailable** between authoring and checkout: `quoteRedemption`
  fails at creation → shopper sees the reward as unavailable. Never produces a broken order.
- **Balance changed between cart and checkout:** server re-validates at creation (fail fast). The
  authoritative debit at capture is unconditional; rare negative balance accepted (see decision 3).
- **Earn on a redeemed order:** unaffected — earn is on paid subtotal, the free item is $0.
- **Order edited after redemption stamped:** out of scope; orders aren't edited post-creation in the
  pilot.

## Testing

- Unit: `quoteRedemption` validation matrix (inactive program, wrong org, gone item, guest,
  insufficient points, happy path); `applyRedemption` idempotency (second call is a no-op via unique
  violation); `reverseRedemption` idempotency and balance math.
- Integration: createOrder adds the $0 line + stamps reward; `payment_intent.succeeded` debits once;
  a duplicated webhook delivery debits exactly once; full refund credits back once; partial refund
  does not.
- Payment hardening: concurrent `payment_intent.succeeded` deliveries dispatch + debit exactly once
  (CAS); the removed/redirected second endpoint no longer bypasses dedup.
- Client: auto-add/remove, affordability gating, guest path, one-reward-per-order.

## Follow-ons (after this ships)

1. **Storefront promotion** — give the storefront agent a loyalty read tool + prompt so it can
   advertise the program honestly (closes the original thread).
2. **Customer account page** — points balance, order history, redemption ledger.
3. **Refund idempotency key fix** — drop the mutable `order.refundedInCents` from the refund key.
4. **Client checkout idempotency** — request UUID + server-side dedup so a retry can't create a
   duplicate order/PaymentIntent.

[payments.service.ts:384-413]: courier-api/src/payments/payments.service.ts
[payments.service.ts:391-408]: courier-api/src/payments/payments.service.ts
[payments.controller.ts:86]: courier-api/src/payments/payments.controller.ts
[dispatch.service.ts:262-282]: courier-api/src/dispatch/dispatch.service.ts
[loyalty.service.ts:141-146]: courier-api/src/loyalty/loyalty.service.ts
