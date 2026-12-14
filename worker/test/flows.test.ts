// End-to-end checks of the launch fixes against the real migrations, using a
// small D1 stand-in built on node:sqlite. Covers the Stripe webhook (purchase,
// refunds, disputes), credit reservation under parallel requests, the split
// cost ceiling, and email verification.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Env } from '../src/env';
import { hmacSha256Hex, sha256Hex } from '../src/crypto';
import { creditsToReverse, handleCheckout, handleStripeWebhook } from '../src/routes/stripe';
import { handleApi } from '../src/routes/api';
import { PREORDER, handlePreorder, parseYardSlug } from '../src/routes/preorder';
import { handleAuth } from '../src/routes/auth';
import { createSession } from '../src/session';
import { HttpError } from '../src/http';

const tick = () => new Promise((r) => setTimeout(r, 0));

// Every call yields once, like a network round trip, so parallel requests interleave.
class FakeStmt {
  params: unknown[] = [];
  constructor(private db: DatabaseSync, readonly sql: string) {}
  bind(...p: unknown[]) { this.params = p; return this; }
  exec() { return this.db.prepare(this.sql).run(...(this.params as any[])); }
  async run() { await tick(); const r = this.exec(); return { success: true, meta: { changes: Number(r.changes) } }; }
  async first<T>() { await tick(); return (this.db.prepare(this.sql).get(...(this.params as any[])) ?? null) as T | null; }
  async all<T>() { await tick(); return { results: this.db.prepare(this.sql).all(...(this.params as any[])) as T[] }; }
}
class FakeD1 {
  db = new DatabaseSync(':memory:');
  constructor() {
    for (const f of ['0001_init.sql', '0002_launch.sql', '0003_stripe_customer.sql', '0004_preorders.sql']) this.db.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
  }
  prepare(sql: string) { return new FakeStmt(this.db, sql); }
  async batch(stmts: FakeStmt[]) {
    await tick();
    this.db.exec('BEGIN');
    try { const out = stmts.map((s) => s.exec()); this.db.exec('COMMIT'); return out; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  q<T = any>(sql: string, ...p: any[]) { return this.db.prepare(sql).get(...p) as T; }
}

let d1: FakeD1;
let env: Env;
const SECRET = 'whsec_test';

beforeEach(() => {
  d1 = new FakeD1();
  env = {
    DB: d1 as unknown as D1Database, ASSETS: {} as Fetcher, APP_ORIGIN: 'https://example.test',
    FREE_MONTHLY: '5', DAILY_COST_CEILING_USD: '1', PAID_DAILY_COST_CEILING_USD: '5',
    REQUIRE_EMAIL_VERIFICATION: '1', PBKDF2_ITERATIONS: '1000',
    ANTHROPIC_API_KEY: 'test', STRIPE_WEBHOOK_SECRET: SECRET,
  };
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function addUser(opts: { credits?: number; freeUsed?: number; verified?: boolean } = {}): number {
  const month = new Date().toISOString().slice(0, 10);
  const r = d1.db.prepare('INSERT INTO users (email, password_hash, credits, free_credits_used, free_period_start, email_verified_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`u${Math.random()}@example.test`, 'x', opts.credits ?? 0, opts.freeUsed ?? 0, month, opts.verified === false ? null : month);
  return Number(r.lastInsertRowid);
}
const user = (id: number) => d1.q<{ credits: number; free_credits_used: number; email_verified_at: string | null; stripe_customer_id: string | null }>('SELECT * FROM users WHERE id = ?', id);

async function webhook(event: unknown): Promise<Response> {
  const payload = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = await hmacSha256Hex(SECRET, `${t}.${payload}`);
  return handleStripeWebhook(new Request('https://example.test/stripe-webhook.php', { method: 'POST', body: payload, headers: { 'Stripe-Signature': `t=${t},v1=${sig}` } }), env);
}
const completed = (userId: number, credits = 30, customer: string | null = null) => ({
  type: 'checkout.session.completed',
  data: { object: { id: 'cs_1', payment_intent: 'pi_1', payment_status: 'paid', amount_total: 500, customer, metadata: { user_id: String(userId), credits: String(credits) } } },
});
const refunded = (amountRefunded: number, full = false) => ({
  type: 'charge.refunded', data: { object: { id: 'ch_1', payment_intent: 'pi_1', amount: 500, amount_refunded: amountRefunded, refunded: full } },
});

describe('creditsToReverse', () => {
  it('takes all on a full refund and a rounded-up share on a partial one', () => {
    expect(creditsToReverse(30, 500, 500, true)).toBe(30);
    expect(creditsToReverse(30, 500, 250, false)).toBe(15);
    expect(creditsToReverse(30, 500, 1, false)).toBe(1);
    expect(creditsToReverse(30, 500, 0, false)).toBe(0);
  });
});

describe('Stripe webhook', () => {
  it('credits a purchase once, even when Stripe retries', async () => {
    const id = addUser();
    expect((await webhook(completed(id))).status).toBe(200);
    expect((await webhook(completed(id))).status).toBe(200);
    expect(user(id).credits).toBe(30);
    expect(d1.q('SELECT payment_intent FROM purchases').payment_intent).toBe('pi_1');
  });

  it("saves the buyer's Stripe customer ID, and keeps it when a session has none", async () => {
    const id = addUser();
    await webhook(completed(id, 30, 'cus_123'));
    expect(user(id).stripe_customer_id).toBe('cus_123');
    d1.db.prepare('DELETE FROM purchases').run();
    d1.db.prepare('DELETE FROM credit_events').run();
    await webhook(completed(id, 30, null));
    expect(user(id).stripe_customer_id).toBe('cus_123');
  });

  it('takes credits back on partial then full refunds, idempotently', async () => {
    const id = addUser();
    await webhook(completed(id));
    await webhook(refunded(250));
    await webhook(refunded(250)); // retry
    expect(user(id).credits).toBe(15);
    await webhook(refunded(500, true));
    expect(user(id).credits).toBe(0);
    expect(d1.q("SELECT COUNT(*) n FROM credit_events WHERE reason = 'refund'").n).toBe(2);
  });

  it('never takes the balance below zero when credits were already spent', async () => {
    const id = addUser();
    await webhook(completed(id));
    d1.db.prepare('UPDATE users SET credits = 4 WHERE id = ?').run(id);
    await webhook(refunded(500, true));
    expect(user(id).credits).toBe(0);
  });

  it('takes credits on a dispute and gives them back when it is won', async () => {
    const id = addUser();
    await webhook(completed(id));
    const dispute = { id: 'du_1', payment_intent: 'pi_1', charge: 'ch_1' };
    await webhook({ type: 'charge.dispute.created', data: { object: { ...dispute, status: 'needs_response' } } });
    expect(user(id).credits).toBe(0);
    await webhook({ type: 'charge.dispute.closed', data: { object: { ...dispute, status: 'won' } } });
    await webhook({ type: 'charge.dispute.closed', data: { object: { ...dispute, status: 'won' } } }); // retry
    expect(user(id).credits).toBe(30);
  });

  it('leaves credits alone when a dispute is lost', async () => {
    const id = addUser();
    await webhook(completed(id));
    await webhook({ type: 'charge.dispute.created', data: { object: { id: 'du_2', payment_intent: 'pi_1', status: 'needs_response' } } });
    await webhook({ type: 'charge.dispute.closed', data: { object: { id: 'du_2', payment_intent: 'pi_1', status: 'lost' } } });
    expect(user(id).credits).toBe(0);
  });

  it('rejects a forged signature and answers 503 without a secret', async () => {
    const bad = () => new Request('https://example.test/stripe-webhook.php', { method: 'POST', body: '{}', headers: { 'Stripe-Signature': `t=${Math.floor(Date.now() / 1000)},v1=00` } });
    expect((await handleStripeWebhook(bad(), env)).status).toBe(400);
    expect((await handleStripeWebhook(bad(), { ...env, STRIPE_WEBHOOK_SECRET: undefined })).status).toBe(503);
  });
});

describe('checkout', () => {
  async function checkout(userId: number, method = 'POST', e: Env = { ...env, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_PUBLISHABLE_KEY: 'pk_test_x' }): Promise<Response> {
    const cookie = (await createSession(env.DB, userId)).split(';')[0];
    return handleCheckout(new Request('https://example.test/checkout.php?pack=small', { method, headers: { Cookie: cookie } }), e);
  }

  it('creates an embedded-form session with the Checkout Studio settings and returns its client secret', async () => {
    const stripeFetch = vi.fn(async () => new Response(JSON.stringify({ id: 'cs_test_1', client_secret: 'cs_test_1_secret_abc' }), { status: 200 }));
    vi.stubGlobal('fetch', stripeFetch);
    const id = addUser();
    const res = await checkout(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ client_secret: 'cs_test_1_secret_abc', publishable_key: 'pk_test_x' });

    const [url, init] = stripeFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.stripe.com/v1/checkout/sessions');
    expect((init.headers as Record<string, string>)['Stripe-Version']).toBe('2026-03-25.dahlia');
    const p = new URLSearchParams(String(init.body));
    expect(Object.fromEntries(p)).toMatchObject({
      mode: 'payment', ui_mode: 'form', return_url: 'https://example.test/yp2.html?checkout=success',
      billing_address_collection: 'auto', 'phone_number_collection[enabled]': 'false', 'automatic_tax[enabled]': 'false',
      submit_type: 'auto', 'saved_payment_method_options[payment_method_save]': 'enabled', customer_creation: 'always',
      'name_collection[individual][enabled]': 'true', 'name_collection[individual][optional]': 'true',
      integration_identifier: 'custom_embedded_web_0001', client_reference_id: String(id),
      'line_items[0][price_data][unit_amount]': '500', 'metadata[user_id]': String(id), 'metadata[credits]': '30',
    });
    for (const gone of ['success_url', 'cancel_url', 'payment_method_collection', 'customer']) expect(p.has(gone)).toBe(false);
    expect(p.get('customer_email')).toMatch(/@example\.test$/);
  });

  it('reuses the stored Stripe customer instead of creating a new one', async () => {
    const stripeFetch = vi.fn(async () => new Response(JSON.stringify({ client_secret: 'sec' }), { status: 200 }));
    vi.stubGlobal('fetch', stripeFetch);
    const id = addUser();
    d1.db.prepare("UPDATE users SET stripe_customer_id = 'cus_saved' WHERE id = ?").run(id);
    expect((await checkout(id)).status).toBe(200);
    const p = new URLSearchParams(String((stripeFetch.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(p.get('customer')).toBe('cus_saved');
    for (const gone of ['customer_creation', 'customer_email']) expect(p.has(gone)).toBe(false);
  });

  it('forgets a stored customer Stripe no longer knows and creates a fresh one', async () => {
    const stripeFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'resource_missing', param: 'customer' } }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ client_secret: 'sec' }), { status: 200 }));
    vi.stubGlobal('fetch', stripeFetch);
    const id = addUser();
    d1.db.prepare("UPDATE users SET stripe_customer_id = 'cus_gone' WHERE id = ?").run(id);
    expect((await checkout(id)).status).toBe(200);
    expect(stripeFetch).toHaveBeenCalledTimes(2);
    const retry = new URLSearchParams(String((stripeFetch.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(retry.has('customer')).toBe(false);
    expect(retry.get('customer_creation')).toBe('always');
    expect(user(id).stripe_customer_id).toBeNull();
  });

  it('refuses GET, signed-out users, and missing keys without calling Stripe', async () => {
    const stripeFetch = vi.fn();
    vi.stubGlobal('fetch', stripeFetch);
    const id = addUser();
    expect((await checkout(id, 'GET')).status).toBe(405);
    expect((await handleCheckout(new Request('https://example.test/checkout.php?pack=small', { method: 'POST' }), env)).status).toBe(401);
    expect((await checkout(id, 'POST', { ...env, STRIPE_SECRET_KEY: 'sk_test_x' })).status).toBe(503);
    expect(stripeFetch).not.toHaveBeenCalled();
  });
});

describe('analysis credits and ceilings', () => {
  const anthropicOk = () => new Response(JSON.stringify({ content: [{ type: 'text', text: '[]' }], usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200 });
  async function analyze(userId: number): Promise<number> {
    const cookie = (await createSession(env.DB, userId)).split(';')[0];
    const req = new Request('https://example.test/api.php', {
      method: 'POST', headers: { Cookie: cookie, 'CF-Connecting-IP': `10.0.0.${userId}` },
      body: JSON.stringify({ mode: 'analyze', vehicles: [{ year: '2010', make: 'TOYOTA', model: 'PRIUS' }] }),
    });
    try { return (await handleApi(req, env)).status; } catch (e) { if (e instanceof HttpError) return e.status; throw e; }
  }

  it('lets only one of two parallel requests spend the last credit', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => anthropicOk()));
    const id = addUser({ credits: 1, freeUsed: 5 });
    const results = await Promise.all([analyze(id), analyze(id)]);
    expect(results.sort()).toEqual([200, 402]);
    expect(user(id).credits).toBe(0);
  });

  it('gives the credit back when the Anthropic call fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":{}}', { status: 529 })));
    const id = addUser({ freeUsed: 4 });
    expect(await analyze(id)).toBe(502);
    expect(user(id).free_credits_used).toBe(4);
  });

  it('stops free users at the free ceiling but not users holding paid credits', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => anthropicOk()));
    d1.db.prepare('INSERT INTO daily_cost (day, usd) VALUES (?, 2)').run(new Date().toISOString().slice(0, 10));
    expect(await analyze(addUser())).toBe(503);
    const payer = addUser({ credits: 3 });
    expect(await analyze(payer)).toBe(200);
    d1.db.prepare('UPDATE daily_cost SET usd = 6').run();
    expect(await analyze(payer)).toBe(503);
  });

  it('asks unverified users to confirm their email before free analyses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => anthropicOk()));
    const id = addUser({ verified: false });
    expect(await analyze(id)).toBe(403);
    expect(user(id).free_credits_used).toBe(0);
    // Bought credits still work without a confirmed email.
    d1.db.prepare('UPDATE users SET credits = 1 WHERE id = ?').run(id);
    expect(await analyze(id)).toBe(200);
    expect(user(id).credits).toBe(0);
  });
});

describe('email verification', () => {
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    handleAuth(new Request('https://example.test/auth.php', { method: 'POST', body: JSON.stringify(body), headers: { 'CF-Connecting-IP': '10.1.1.1', ...headers } }), env);

  it('signs up unverified with no free credits, then a valid link unlocks them once', async () => {
    const r = await post({ action: 'register', email: 'new@example.test', password: 'longenough' });
    const body: any = await r.json();
    expect(body.user).toMatchObject({ verified: false, free: 0, credits: 0 });
    const uid = d1.q('SELECT id FROM users WHERE email = ?', 'new@example.test').id;
    // The emailed token can't be read back, so plant a known one.
    d1.db.prepare("INSERT INTO email_verifications (user_id, token_hash, expires_at) VALUES (?, ?, datetime('now', '+1 day'))").run(uid, await sha256Hex('tok'));
    const v: any = await (await post({ action: 'verify', token: 'tok' })).json();
    expect(v.user).toMatchObject({ verified: true, free: 5 });
    expect((await post({ action: 'verify', token: 'tok' })).status).toBe(400);
  });

  it('treats everyone as verified while the setting is off', async () => {
    env.REQUIRE_EMAIL_VERIFICATION = '0';
    const body: any = await (await post({ action: 'register', email: 'off@example.test', password: 'longenough' })).json();
    expect(body.user).toMatchObject({ verified: true, free: 5 });
  });
});

describe('pull-list pre-order', () => {
  const YARD = 'https://www.pyp.com/inventory/chula-vista-1264/';
  const preorder = (body: unknown, e: Env = { ...env, STRIPE_SECRET_KEY: 'sk_test_x' }, method = 'POST') =>
    handlePreorder(new Request('https://example.test/preorder.php', { method, body: method === 'POST' ? JSON.stringify(body) : undefined, headers: { 'CF-Connecting-IP': '1.2.3.4' } }), e);
  const paid = (id: string, pi: string, extra: Record<string, string> = {}) => ({
    type: 'checkout.session.completed',
    data: { object: { id, payment_intent: pi, payment_status: 'paid', amount_total: PREORDER.usd_cents, customer: 'cus_p', customer_details: { email: 'buyer@example.test' }, metadata: { kind: 'preorder', yard: 'chula-vista-1264', ...extra } } },
  });

  it('reads the yard slug from a pyp.com inventory link', () => {
    expect(parseYardSlug(YARD)).toBe('chula-vista-1264');
    expect(parseYardSlug('https://pyp.com/inventory/Chula-Vista-1264')).toBe('chula-vista-1264');
    expect(parseYardSlug('https://evil.example/inventory/chula-vista-1264/')).toBeNull();
    expect(parseYardSlug('chula vista')).toBeNull();
    expect(parseYardSlug(42)).toBeNull();
  });

  it('creates a hosted checkout with the yard and source in metadata', async () => {
    const stripeFetch = vi.fn(async () => new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_test_p' }), { status: 200 }));
    vi.stubGlobal('fetch', stripeFetch);
    const res = await preorder({ yard: YARD, src: 'Skool-ASH' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_test_p' });
    const p = new URLSearchParams(String((stripeFetch.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(Object.fromEntries(p)).toMatchObject({
      mode: 'payment', success_url: 'https://example.test/pull-list.html?preorder=success', cancel_url: 'https://example.test/pull-list.html?preorder=cancel',
      customer_creation: 'always', 'line_items[0][price_data][unit_amount]': String(PREORDER.usd_cents),
      'metadata[kind]': 'preorder', 'metadata[yard]': 'chula-vista-1264', 'metadata[source]': 'skool-ash',
    });
    expect(p.has('ui_mode')).toBe(false);
  });

  it('refuses a bad yard link, GET and missing keys without calling Stripe', async () => {
    const stripeFetch = vi.fn();
    vi.stubGlobal('fetch', stripeFetch);
    expect((await preorder({ yard: 'not a link' })).status).toBe(400);
    expect((await preorder({ yard: YARD }, { ...env, STRIPE_SECRET_KEY: undefined })).status).toBe(503);
    expect((await preorder(null, undefined, 'GET')).status).toBe(405);
    expect(stripeFetch).not.toHaveBeenCalled();
  });

  it('records a paid pre-order once, frees the spot on a full refund, and closes when spots run out', async () => {
    expect((await webhook(paid('cs_p1', 'pi_p1', { source: 'fb' }))).status).toBe(200);
    expect((await webhook(paid('cs_p1', 'pi_p1', { source: 'fb' }))).status).toBe(200); // retry
    expect(d1.q('SELECT COUNT(*) AS n FROM preorders').n).toBe(1);
    expect(d1.q('SELECT * FROM preorders')).toMatchObject({ email: 'buyer@example.test', yard: 'chula-vista-1264', source: 'fb', amount_cents: PREORDER.usd_cents, refunded_at: null });
    expect(d1.q('SELECT COUNT(*) AS n FROM credit_events').n).toBe(0);

    await webhook({ type: 'charge.refunded', data: { object: { id: 'ch_p1', payment_intent: 'pi_p1', amount: PREORDER.usd_cents, amount_refunded: PREORDER.usd_cents, refunded: true } } });
    expect(d1.q('SELECT refunded_at FROM preorders').refunded_at).not.toBeNull();

    for (let i = 0; i < PREORDER.spots; i++) await webhook(paid(`cs_f${i}`, `pi_f${i}`));
    const stripeFetch = vi.fn();
    vi.stubGlobal('fetch', stripeFetch);
    expect((await preorder({ yard: YARD })).status).toBe(409);
    expect(stripeFetch).not.toHaveBeenCalled();
  });
});
