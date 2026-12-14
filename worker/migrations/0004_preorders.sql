-- Founding-member pre-orders for the weekly pull list (the 30-day test).
-- One row per paid Stripe Checkout session. No account is needed to
-- pre-order, so the buyer is identified by the email Stripe collects.
CREATE TABLE IF NOT EXISTS preorders (
    session_id         TEXT PRIMARY KEY,
    payment_intent     TEXT NOT NULL UNIQUE,
    email              TEXT NULL,
    yard               TEXT NOT NULL,             -- pyp.com inventory slug, e.g. chula-vista-1264
    source             TEXT NULL,                 -- ?src= tag from the link the buyer came from
    amount_cents       INTEGER NOT NULL,
    stripe_customer_id TEXT NULL,
    refunded_at        TEXT NULL,                 -- set on a full refund; refunded rows free their spot
    created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
