/**
 * Plays a restaurant's POS against the /v1/pos API, to test the whole flow
 * without one. Sends a sample menu, takes orders, then does what you type.
 *
 *   read -s POS_KEY && export POS_KEY
 *   node scripts/play-pos.mjs [api url, default http://localhost:4000]
 *
 * Only for a test restaurant: once its POS is on, the sample menu replaces the real one.
 * Quit, and online ordering pauses after 2 minutes, as when a real POS goes offline.
 */
import { createInterface } from 'node:readline';

const API = `${process.argv[2] ?? 'http://localhost:4000'}/v1/pos`;
const KEY = process.env.POS_KEY;
if (!KEY) {
  console.error('Set POS_KEY to the key of a test restaurant.');
  process.exit(1);
}

const HELP = `
  accept <code> [minutes]    accept, or change the pickup time (default 25 minutes from now)
  preparing|ready|picked_up <code>
  reject|cancel <code> <reason for the guest>
  out <id> [minutes]         out of stock, until you type "in" or for some minutes
  in <id>
  pause | resume [minutes]   online ordering, with the shortest time to pickup
  menu                       send the menu again, and list the ids
  help | quit
`;

const MENU = {
  taxRates: [
    { id: 'tax-gst', name: 'GST', percent: 5 },
    { id: 'tax-pst', name: 'PST', percent: 7 },
  ],
  groups: [
    { id: 'starters', name: 'Starters' },
    { id: 'soups', name: 'Noodle soups' },
    { id: 'drinks', name: 'Drinks' },
  ],
  optionGroups: [
    {
      id: 'size',
      name: 'Size',
      min: 1,
      max: 1,
      options: [
        { id: 'regular', name: 'Regular', price: 0, preselected: true },
        { id: 'large', name: 'Large', price: 100, preselected: false },
      ],
    },
    {
      id: 'extras',
      name: 'Extras',
      min: 0,
      max: 3,
      options: [{ id: 'beef', name: 'Extra beef', price: 300, preselected: false }],
    },
  ],
  dishes: [
    { id: 'rolls', name: 'Spring rolls', groupId: 'starters', price: 650, taxRateIds: ['tax-gst'], optionGroupIds: [] },
    {
      id: 'pho',
      name: 'Pho',
      groupId: 'soups',
      price: 1200,
      taxRateIds: ['tax-gst'],
      optionGroupIds: ['size', 'extras'],
    },
    {
      id: 'pho-half',
      name: 'Pho (half order)',
      groupId: 'soups',
      price: 700,
      taxRateIds: ['tax-gst'],
      optionGroupIds: [],
    },
    { id: 'beer', name: 'Beer', groupId: 'drinks', price: 800, taxRateIds: ['tax-gst', 'tax-pst'], optionGroupIds: [] },
  ],
};
const dishIds = MENU.dishes.map((d) => d.id);
const optionIds = MENU.optionGroups.flatMap((g) => g.options.map((o) => o.id));

const orderIdByCode = new Map();
const outUntil = new Map();

const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const time = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const inMinutes = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) {
    const details = (answer.errors ?? []).map((e) => `\n    ${e.path}: ${e.message}`).join('');
    throw new Error(`${res.status} ${answer.code ?? ''} ${answer.message ?? ''}${details}`);
  }
  return answer;
}

async function sendMenu() {
  await call('PUT', '/menu', MENU);
  console.log(`Menu sent. Dishes: ${dishIds.join(', ')}. Options: ${optionIds.join(', ')}.`);
}

async function sendStock() {
  const list = (ids) => ids.filter((id) => outUntil.has(id)).map((id) => ({ id, until: outUntil.get(id) }));
  await call('PUT', '/stock', { dishes: list(dishIds), options: list(optionIds) });
  console.log(`Out of stock: ${[...outUntil.keys()].join(', ') || 'nothing'}.`);
}

async function sendOrdering(accepting, minPickupMinutes = 25) {
  await call('PUT', '/ordering', { accepting, minPickupMinutes });
  console.log(
    accepting ? `Taking online orders, pickup in ${minPickupMinutes} minutes or more.` : 'Online orders paused.',
  );
}

async function sendStatus(status, code, extra) {
  const id = orderIdByCode.get(code);
  if (!id) throw new Error(`No order ${code ?? ''} received since the start`);
  const answer = await call('POST', `/orders/${id}/status`, { status, ...extra });
  console.log(`#${code} is ${answer.status}${answer.pickupAt ? `, pickup at ${time(answer.pickupAt)}` : ''}.`);
}

function printOrder(order) {
  const pickup = order.pickup.type === 'asap' ? 'as soon as possible' : `at ${time(order.pickup.requestedAt)}`;
  console.log(`\n\x07NEW ORDER #${order.code}: ${order.guest.name}, ${order.guest.phone}, pickup ${pickup}`);
  for (const line of order.lines) {
    const options = line.options.map((o) => ` + ${o.name}`).join('');
    console.log(`  ${line.quantity} × ${line.name}${options}  ${money(line.total)}  [${line.dishId}]`);
    if (line.note) console.log(`      Note: ${line.note}`);
  }
  if (order.note) console.log(`  Note: ${order.note}`);
  for (const d of order.discounts) console.log(`  ${d.name ?? 'Discount'} ${d.code ?? ''}  -${money(d.amount)}`);
  for (const t of order.taxes) console.log(`  ${t.name} ${t.percent}% on ${money(t.taxable)}  ${money(t.amount)}`);
  console.log(`  Total ${money(order.total)}. Answer before ${time(order.acceptBy)}: accept ${order.code}`);

  const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
  const problems = [
    sum(order.lines, 'total') !== order.subtotal && 'lines do not add up to the subtotal',
    sum(order.discounts, 'amount') !== order.discountTotal && 'discounts do not add up',
    order.subtotal - order.discountTotal + sum(order.taxes, 'amount') !== order.total && 'the total is wrong',
    order.lines.some((l) => !dishIds.includes(l.dishId)) && 'a dish id is not from our menu',
    order.lines.some((l) => l.options.some((o) => !optionIds.includes(o.optionId))) &&
      'an option id is not from our menu',
  ].filter(Boolean);
  for (const problem of problems) console.log(`  !! ${problem}`);
}

async function pollOrders() {
  let lastError = '';
  for (;;) {
    try {
      const { orders } = await call('GET', '/orders');
      for (const order of orders) {
        orderIdByCode.set(order.code, order.id);
        if (order.status === 'cancelled') {
          console.log(
            `\n\x07#${order.code} CANCELLED (${order.cancellation.by}): ${order.cancellation.reason}. Do not cook it.`,
          );
        } else {
          printOrder(order);
        }
        await call('POST', `/orders/${order.id}/received`, { version: order.version });
      }
      if (lastError) console.log('Connected again.');
      lastError = '';
    } catch (err) {
      if (err.message !== lastError) console.log(`Could not get orders: ${err.message}`);
      lastError = err.message;
    }
    await sleep(5_000);
  }
}

async function run(line) {
  const [command, target, ...rest] = line.trim().split(/\s+/);
  switch (command) {
    case '':
      return;
    case 'accept':
      return sendStatus('accepted', target, { pickupAt: inMinutes(Number(rest[0] ?? 25)) });
    case 'preparing':
    case 'ready':
    case 'picked_up':
      return sendStatus(command, target);
    case 'reject':
    case 'cancel':
      return sendStatus(command === 'reject' ? 'rejected' : 'cancelled', target, { reason: rest.join(' ') });
    case 'out':
    case 'in':
      if (![...dishIds, ...optionIds].includes(target)) throw new Error(`No dish or option ${target ?? ''}`);
      if (command === 'out') outUntil.set(target, rest[0] ? inMinutes(Number(rest[0])) : null);
      else outUntil.delete(target);
      return sendStock();
    case 'pause':
      return sendOrdering(false);
    case 'resume':
      return sendOrdering(true, target && Number(target));
    case 'menu':
      return sendMenu();
    case 'quit':
      process.exit(0);
    // falls through
    default:
      console.log(HELP);
  }
}

try {
  await sendMenu();
  await sendStock();
  await sendOrdering(true);
} catch (err) {
  console.error(`Could not start: ${err.message}`);
  process.exit(1);
}
console.log(HELP);
void pollOrders();
for await (const line of createInterface({ input: process.stdin })) {
  await run(line).catch((err) => console.log(`Failed: ${err.message}`));
}
process.exit(0);
