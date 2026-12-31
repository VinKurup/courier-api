// Compares the models we use with OpenRouter's public list. Fails if one is gone,
// has a removal date, or changed price. Needs no key: node scripts/check-models.mjs
// Models set through MENU_INGESTION_MODEL or INGESTION_MODEL are not checked.
import { MODEL_PRICES } from '../src/agent/composer-model.ts';

const res = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(30_000) });
if (!res.ok) throw new Error(`Could not read OpenRouter's model list: ${res.status}`);
const live = (await res.json()).data;

const problems = Object.entries(MODEL_PRICES).flatMap(([id, price]) => {
  const model = live.find((m) => m.id === id);
  if (!model) return [`${id} is no longer on OpenRouter`];
  const found = [];
  if (model.expiration_date) found.push(`${id} will be removed on ${model.expiration_date}`);
  for (const kind of ['prompt', 'completion']) {
    const now = Number((Number(model.pricing[kind]) * 1e6).toFixed(6));
    if (now !== price[kind]) found.push(`${id} ${kind} price was $${price[kind]}, now $${now} per million tokens`);
  }
  return found;
});

if (problems.length > 0) {
  console.error([...problems, 'Update src/agent/composer-model.ts.'].join('\n'));
  process.exitCode = 1;
} else {
  console.log(`All ${Object.keys(MODEL_PRICES).length} models are available at the prices we chose them for.`);
}
