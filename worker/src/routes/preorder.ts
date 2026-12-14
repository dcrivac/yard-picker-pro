// Founding-member pre-order for the weekly pull list (the 30-day test).
// No account needed: Stripe's hosted page collects the buyer's email, and
// stripe.ts records the paid session in the preorders table.
import { appOrigin, type Env } from '../env';
import { clientIp, json, readJson, text } from '../http';
import { rateLimit } from '../store';
import { STRIPE_API_VERSION } from './stripe';

// Change the price or the number of founding spots here. Checkout uses
// inline price_data, so no Stripe product or price has to be created first.
export const PREORDER = { usd_cents: 1200, spots: 10, name: 'Weekly pull list, founding member (first month)' };

// "https://www.pyp.com/inventory/chula-vista-1264/" -> "chula-vista-1264"
export function parseYardSlug(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const m = /^https?:\/\/(?:www\.)?pyp\.com\/inventory\/([a-z0-9-]+-\d{3,})\/?(?:[?#].*)?$/i.exec(input.trim());
  return m ? m[1].toLowerCase() : null;
}

// ?src= tag on shared links, so each pre-order shows which post it came from.
export function cleanSource(input: unknown): string | null {
  return typeof input === 'string' && /^[a-z0-9-]{1,32}$/i.test(input) ? input.toLowerCase() : null;
}

// POST /preorder.php  {"yard": "<pyp.com inventory link>", "src": "fb-group"}  ->  {"url": "<Stripe checkout>"}
export async function handlePreorder(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'POST') return text('Method not allowed.', 405);
  await rateLimit(env.DB, 'preorder', clientIp(req), 10, 3600, 'Too many tries. Please wait a bit and try again.');
  const body = await readJson(req, 4096);
  const yard = parseYardSlug(body?.yard);
  if (!yard) return json({ error: "Paste your yard's inventory link from pyp.com, like https://www.pyp.com/inventory/chula-vista-1264/" }, 400);
  if (!env.STRIPE_SECRET_KEY) return json({ error: 'Pre-orders are not open yet.' }, 503);

  const taken = await env.DB.prepare('SELECT COUNT(*) AS n FROM preorders WHERE refunded_at IS NULL').first<{ n: number }>();
  if ((taken?.n ?? 0) >= PREORDER.spots) return json({ error: 'All founding spots are taken. Email support@crivac.com to join the waitlist.' }, 409);

  const origin = appOrigin(env);
  const params = new URLSearchParams({
    mode: 'payment',
    success_url: `${origin}/pull-list.html?preorder=success`,
    cancel_url: `${origin}/pull-list.html?preorder=cancel`,
    customer_creation: 'always',
    billing_address_collection: 'auto',
    'automatic_tax[enabled]': 'false',
    submit_type: 'pay',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(PREORDER.usd_cents),
    'line_items[0][price_data][product_data][name]': `Yard Picker Pro: ${PREORDER.name}`,
    'line_items[0][price_data][product_data][description]': `Yard: ${yard}`,
    'metadata[kind]': 'preorder',
    'metadata[yard]': yard,
    'payment_intent_data[metadata][kind]': 'preorder',
    'payment_intent_data[metadata][yard]': yard,
  });
  const src = cleanSource(body?.src);
  if (src) params.set('metadata[source]', src);

  const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': STRIPE_API_VERSION },
    body: params.toString(),
  });
  const data = (await r.json().catch(() => null)) as { url?: string } | null;
  if (r.status !== 200 || !data?.url) {
    console.log('Stripe preorder session create failed', r.status, JSON.stringify(data).slice(0, 500));
    return json({ error: 'Could not start checkout. Please try again.' }, 502);
  }
  return json({ url: data.url });
}
