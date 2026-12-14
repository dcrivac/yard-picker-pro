// Ports of checkout.php and stripe-webhook.php, plus refunds and disputes.
// Stripe webhook events used: checkout.session.completed, charge.refunded,
// charge.dispute.created, charge.dispute.closed.
import { appOrigin, type Env } from '../env';
import { json, text } from '../http';
import { hmacSha256Hex, safeEqual } from '../crypto';
import { currentUser } from '../session';

// Must match the Stripe.js version yp2.html loads (js.stripe.com/dahlia).
export const STRIPE_API_VERSION = '2026-03-25.dahlia';

export const PACKS: Record<string, { credits: number; usd_cents: number; label: string }> = {
  small: { credits: 30, usd_cents: 500, label: '30 analyses' },
  large: { credits: 100, usd_cents: 1500, label: '100 analyses' },
};

// POST /checkout.php?pack=small|large -> JSON for Stripe's embedded checkout form.
export async function handleCheckout(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'POST') return text('Method not allowed.', 405);
  const me = await currentUser(req, env);
  if (!me) return text('Sign in first, then try again.', 401);
  const pack = PACKS[new URL(req.url).searchParams.get('pack') || ''];
  if (!pack) return text('Unknown credit pack.', 400);
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PUBLISHABLE_KEY) return text('Payments are not configured yet.', 503);

  const origin = appOrigin(env);
  const saved = await env.DB.prepare('SELECT stripe_customer_id FROM users WHERE id = ?').bind(me.id).first<{ stripe_customer_id: string | null }>();
  const params = new URLSearchParams({
    mode: 'payment',
    // Settings from Checkout Studio. payment_method_collection is left out
    // because Stripe only accepts it in subscription mode.
    ui_mode: 'form',
    return_url: `${origin}/yp2.html?checkout=success`,
    billing_address_collection: 'auto',
    'phone_number_collection[enabled]': 'false',
    'automatic_tax[enabled]': 'false',
    submit_type: 'auto',
    'saved_payment_method_options[payment_method_save]': 'enabled',
    'name_collection[individual][enabled]': 'true',
    'name_collection[individual][optional]': 'true',
    integration_identifier: 'custom_embedded_web_0001',
    client_reference_id: String(me.id),
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(pack.usd_cents),
    'line_items[0][price_data][product_data][name]': `Yard Picker Pro — ${pack.label}`,
    'metadata[user_id]': String(me.id),
    'metadata[credits]': String(pack.credits),
  });
  // Saving a card needs a Stripe customer. Reuse the buyer's (so saved cards
  // show again), or have Checkout create one; the webhook stores its ID.
  const withCustomer = (id: string | null) => {
    const p = new URLSearchParams(params);
    if (id) p.set('customer', id);
    else { p.set('customer_creation', 'always'); p.set('customer_email', me.email); }
    return p;
  };
  const create = (p: URLSearchParams) => fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    // ui_mode "form" needs the Dahlia API version or later.
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': STRIPE_API_VERSION },
    body: p.toString(),
  });
  let r = await create(withCustomer(saved?.stripe_customer_id ?? null));
  let data = (await r.json().catch(() => null)) as { client_secret?: string; error?: { param?: string } } | null;
  if (saved?.stripe_customer_id && data?.error?.param === 'customer') {
    // The stored customer is gone (deleted, or from the other mode's keys): forget it and start fresh.
    console.log('Stripe customer rejected, creating a new one', saved.stripe_customer_id);
    await env.DB.prepare('UPDATE users SET stripe_customer_id = NULL WHERE id = ?').bind(me.id).run();
    r = await create(withCustomer(null));
    data = (await r.json().catch(() => null)) as typeof data;
  }
  if (r.status !== 200 || !data?.client_secret) {
    console.log('Stripe session create failed', r.status, JSON.stringify(data).slice(0, 500));
    return text('Could not start checkout. Please try again.', 502);
  }
  return json({ client_secret: data.client_secret, publishable_key: env.STRIPE_PUBLISHABLE_KEY });
}

// Stripe-Signature: t=<timestamp>,v1=<hex hmac>[,v1=...]
export async function verifyStripeSignature(payload: string, header: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): Promise<'ok' | 'missing' | 'old' | 'bad'> {
  let t = '';
  const sigs: string[] = [];
  for (const kv of header.split(',')) {
    const i = kv.indexOf('=');
    if (i < 0) continue;
    const k = kv.slice(0, i).trim(), v = kv.slice(i + 1).trim();
    if (k === 't' && !t) t = v;
    if (k === 'v1') sigs.push(v);
  }
  if (!t || !sigs.length) return 'missing';
  if (Math.abs(nowSec - parseInt(t, 10)) > 300) return 'old';
  const expected = await hmacSha256Hex(secret, `${t}.${payload}`);
  return sigs.some((s) => safeEqual(expected, s)) ? 'ok' : 'bad';
}

// How many of a purchase's credits a refund of amountRefunded (of amount)
// should take back in total. A full refund takes them all; a partial one
// takes the same share, rounded up so a refund never leaves extra credits.
export function creditsToReverse(credits: number, amount: number, amountRefunded: number, fullyRefunded: boolean): number {
  if (fullyRefunded || amountRefunded >= amount) return credits;
  if (amount <= 0 || amountRefunded <= 0) return 0;
  return Math.min(credits, Math.ceil((credits * amountRefunded) / amount));
}

interface PurchaseRow { session_id: string; user_id: number; credits: number; credits_reversed: number }

async function purchaseFor(env: Env, paymentIntent: unknown): Promise<PurchaseRow | null> {
  if (typeof paymentIntent !== 'string' || !paymentIntent) return null;
  return env.DB.prepare('SELECT session_id, user_id, credits, credits_reversed FROM purchases WHERE payment_intent = ?')
    .bind(paymentIntent).first<PurchaseRow>();
}

// Moves `delta` credits (negative takes back) in one atomic batch. The
// UNIQUE(ref, reason) on credit_events makes a Stripe retry a no-op.
// The balance never goes below 0; credits already spent stay spent.
async function applyCredits(env: Env, p: PurchaseRow, delta: number, reason: string, ref: string): Promise<'ok' | 'duplicate'> {
  try {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO credit_events (user_id, delta, reason, ref) VALUES (?, ?, ?, ?)').bind(p.user_id, delta, reason, ref),
      env.DB.prepare('UPDATE users SET credits = MAX(credits + ?, 0) WHERE id = ?').bind(delta, p.user_id),
      env.DB.prepare('UPDATE purchases SET credits_reversed = MIN(MAX(credits_reversed - ?, 0), credits) WHERE session_id = ?').bind(delta, p.session_id),
    ]);
    return 'ok';
  } catch (e) {
    if (String(e).includes('UNIQUE')) return 'duplicate';
    throw e;
  }
}

// POST /stripe-webhook.php
export async function handleStripeWebhook(req: Request, env: Env): Promise<Response> {
  if (!env.STRIPE_WEBHOOK_SECRET) { console.log('STRIPE_WEBHOOK_SECRET not set'); return new Response(null, { status: 503 }); }
  const payload = await req.text();
  const check = await verifyStripeSignature(payload, req.headers.get('Stripe-Signature') || '', env.STRIPE_WEBHOOK_SECRET);
  if (check === 'missing') return json({ error: 'Missing signature' }, 400);
  if (check === 'old') return json({ error: 'Signature too old' }, 400);
  if (check === 'bad') { console.log('stripe signature verification failed'); return json({ error: 'Invalid signature' }, 400); }

  let event: any;
  try { event = JSON.parse(payload); } catch { return new Response(null, { status: 400 }); }

  if (event?.type === 'checkout.session.completed' && event.data?.object?.metadata?.kind === 'preorder') {
    // Pull-list pre-order (routes/preorder.ts): record the buyer, no credits.
    const session = event.data.object;
    if (session.payment_status === 'paid') {
      await env.DB.prepare('INSERT OR IGNORE INTO preorders (session_id, payment_intent, email, yard, source, amount_cents, stripe_customer_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(String(session.id), String(session.payment_intent ?? session.id), session.customer_details?.email ?? null, String(session.metadata.yard ?? ''),
          session.metadata.source ?? null, parseInt(session.amount_total, 10) || 0, typeof session.customer === 'string' ? session.customer : null)
        .run();
    }
  } else if (event?.type === 'checkout.session.completed') {
    const session = event.data?.object ?? {};
    const sessionId = String(session.id ?? '');
    const userId = parseInt(session.metadata?.user_id, 10) || 0;
    const credits = parseInt(session.metadata?.credits, 10) || 0;
    const customer = typeof session.customer === 'string' && session.customer ? session.customer : null;
    const paid = session.payment_status === 'paid';
    if (paid && userId > 0 && credits > 0) {
      // D1 batches are atomic: if the ledger insert hits UNIQUE(ref, reason)
      // (a Stripe retry), the credit update rolls back with it.
      try {
        await env.DB.batch([
          env.DB.prepare('INSERT INTO credit_events (user_id, delta, reason, ref) VALUES (?, ?, ?, ?)').bind(userId, credits, 'purchase', sessionId),
          env.DB.prepare('UPDATE users SET credits = credits + ? WHERE id = ?').bind(credits, userId),
          // Remember the payment intent so a later refund or dispute can find this purchase.
          env.DB.prepare('INSERT OR IGNORE INTO purchases (session_id, payment_intent, user_id, credits, amount_cents) VALUES (?, ?, ?, ?, ?)')
            .bind(sessionId, String(session.payment_intent ?? sessionId), userId, credits, parseInt(session.amount_total, 10) || 0),
          // Remember the buyer's Stripe customer so saved cards show up next time.
          env.DB.prepare('UPDATE users SET stripe_customer_id = COALESCE(?, stripe_customer_id) WHERE id = ?').bind(customer, userId),
        ]);
      } catch (e) {
        const msg = String(e);
        if (!msg.includes('UNIQUE')) {
          console.log('credit insert failed', msg);
          // Non-duplicate failure: let Stripe retry instead of losing the purchase.
          return json({ error: 'Temporary failure' }, 500);
        }
      }
    } else {
      console.log('checkout.session.completed missing data', payload.slice(0, 300));
    }
  }

  try {
    if (event?.type === 'charge.refunded') {
      const charge = event.data?.object ?? {};
      // A fully refunded pre-order frees its founding spot.
      const pre = charge.refunded === true
        ? await env.DB.prepare("UPDATE preorders SET refunded_at = COALESCE(refunded_at, datetime('now')) WHERE payment_intent = ?").bind(String(charge.payment_intent)).run()
        : null;
      const p = await purchaseFor(env, charge.payment_intent);
      if (pre?.meta?.changes) {
        // Pre-order, not a credit pack: nothing else to reverse.
      } else if (!p) {
        console.log('charge.refunded: no purchase for', String(charge.payment_intent));
      } else {
        const target = creditsToReverse(p.credits, Number(charge.amount) || 0, Number(charge.amount_refunded) || 0, charge.refunded === true);
        const delta = target - p.credits_reversed;
        // The ref names the refunded total, so each new partial refund is its own event.
        if (delta > 0) await applyCredits(env, p, -delta, 'refund', `${charge.id}:${charge.amount_refunded}`);
      }
    } else if (event?.type === 'charge.dispute.created') {
      const dispute = event.data?.object ?? {};
      const p = await purchaseFor(env, dispute.payment_intent);
      if (!p) {
        console.log('charge.dispute.created: no purchase for', String(dispute.payment_intent));
      } else {
        const delta = p.credits - p.credits_reversed;
        if (delta > 0) await applyCredits(env, p, -delta, 'dispute', String(dispute.id));
      }
    } else if (event?.type === 'charge.dispute.closed' && event.data?.object?.status === 'won') {
      // Won the dispute: give back exactly what the dispute took.
      const dispute = event.data.object;
      const p = await purchaseFor(env, dispute.payment_intent);
      const taken = p ? await env.DB.prepare("SELECT delta FROM credit_events WHERE reason = 'dispute' AND ref = ?").bind(String(dispute.id)).first<{ delta: number }>() : null;
      if (p && taken && taken.delta < 0) await applyCredits(env, p, -taken.delta, 'dispute_won', String(dispute.id));
    }
  } catch (e) {
    console.log('credit reversal failed', event?.type, String(e));
    return json({ error: 'Temporary failure' }, 500);
  }
  return json({ received: true });
}
