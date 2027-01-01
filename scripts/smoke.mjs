// Sends real requests to a running API that has the demo data from prisma/seed.ts.
// It places an order, so never point it at production: node scripts/smoke.mjs [url] [storefront host]
// Checkout needs the demo restaurant to be open. CI opens it all day first.
import assert from 'node:assert/strict';

const API = process.argv[2] ?? 'http://localhost:4000';
const HOST = process.argv[3] ?? 'joes-burgers.runyourtable.com';

async function request(path, body, headers = {}) {
  const res = await fetch(API + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

function expectStatus(res, status, message = /./) {
  assert.equal(res.status, status, `expected ${status}, got ${res.status}: ${res.text}`);
  assert.match(res.text, message);
}

async function check(name, fn) {
  try {
    await fn();
    console.log(`ok    ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  }
}

async function waitForApi() {
  const deadline = Date.now() + 30_000;
  let last;
  while (Date.now() < deadline) {
    try {
      const res = await request('/health');
      if (res.status === 200) return;
      last = `${res.status} ${res.text}`;
    } catch (err) {
      last = err.cause?.code ?? err.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`API not healthy after 30 seconds: ${last}`);
}

await waitForApi();

const store = await request(`/v1/storefronts/by-host?host=${HOST}`);
expectStatus(store, 200);
const restaurantId = store.json.restaurant.id;
const burger = store.json.menu.flatMap((c) => c.items.map((i) => i.item)).find((i) => i.name === 'Classic Burger');
const double = burger.modifierGroups.flatMap((g) => g.group.modifiers).find((m) => m.name === 'Double');

// $14.99 + $3.00 = $17.99. SAVE10 takes 10% off, rounded down to $1.79.
// 5% GST on the remaining $16.20 is $0.81.
const SUBTOTAL = 1799;
const DISCOUNT = 179;
const TOTAL = 1701;

const order = (changes) => ({
  restaurantId,
  type: 'PICKUP',
  paymentMethod: 'IN_STORE',
  customerName: 'Smoke Test',
  customerEmail: 'smoke@example.com',
  customerPhone: '+15555550100',
  items: [
    {
      menuItemId: burger.id,
      name: burger.name,
      quantity: 1,
      unitPriceInCents: 1499,
      modifiers: [{ modifierId: double.id, name: double.name, priceInCents: 300, quantity: 1 }],
    },
  ],
  subtotalInCents: SUBTOTAL,
  taxInCents: 0,
  totalInCents: 0,
  clientRequestId: crypto.randomUUID(),
  ...changes,
});

await check('storefront loads again, with its menu', async () => {
  const again = await request(`/v1/storefronts/by-host?host=${HOST}`);
  expectStatus(again, 200);
  assert.deepEqual(again.json, store.json);
  assert.equal(again.json.menu.length, 4);
});

await check('unknown storefront is a 404', async () => {
  expectStatus(await request('/v1/storefronts/by-host?host=nobody.runyourtable.com'), 404);
});

await check('dashboard routes need a login', async () => {
  expectStatus(await request(`/v1/restaurants/${restaurantId}/orders`), 401);
});

await check('only known websites can call the API from a browser', async () => {
  const allowed = await request('/health', undefined, { origin: `https://${HOST}` });
  assert.equal(allowed.headers.get('access-control-allow-origin'), `https://${HOST}`);
  const blocked = await request('/health', undefined, { origin: 'https://example.com' });
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);
});

await check('promo codes say who can use them', async () => {
  for (const [code, requiresSignIn] of [
    ['SAVE10', false],
    ['MEMBERS15', true],
    ['REGULAR20', true],
  ]) {
    const { items, subtotalInCents } = order();
    const res = await request('/v1/coupons/validate', { restaurantId, code, items, subtotalInCents });
    expectStatus(res, 200);
    assert.equal(res.json.requiresSignIn, requiresSignIn, code);
  }
});

await check('a guest can order, and sending it twice makes one order', async () => {
  const body = order({ couponCode: 'SAVE10' });
  const first = await request('/v1/payments/checkout', body);
  expectStatus(first, 201);
  assert.equal(first.json.discountInCents, DISCOUNT);
  assert.equal(first.json.totalInCents, TOTAL);
  const second = await request('/v1/payments/checkout', body);
  expectStatus(second, 201);
  assert.equal(second.json.orderId, first.json.orderId);
});

await check('a changed price is refused', async () => {
  expectStatus(await request('/v1/payments/checkout', order({ subtotalInCents: 1 })), 409, /prices have changed/);
});

await check('a guest cannot use a members-only code', async () => {
  expectStatus(await request('/v1/payments/checkout', order({ couponCode: 'MEMBERS15' })), 400, /sign/i);
});

await check('online payment is refused until Stripe is connected', async () => {
  expectStatus(await request('/v1/payments/checkout', order({ paymentMethod: 'ONLINE' })), 400, /Stripe Connect/);
});
