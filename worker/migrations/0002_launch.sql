-- Launch fixes: email verification and a purchase ledger for refunds.

-- NULL until the user clicks the link in the verification email.
-- Existing accounts are treated as verified so nobody loses access.
ALTER TABLE users ADD COLUMN email_verified_at TEXT NULL;
UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL;

CREATE TABLE IF NOT EXISTS email_verifications (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,                     -- sha256(raw token), hex
    expires_at TEXT NOT NULL,
    used_at    TEXT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_email_verifications_token ON email_verifications(token_hash);

-- One row per paid Stripe Checkout session, so a refund or dispute
-- (which only names the payment intent) can find the user and credits.
CREATE TABLE IF NOT EXISTS purchases (
    session_id       TEXT PRIMARY KEY,
    payment_intent   TEXT NOT NULL UNIQUE,
    user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credits          INTEGER NOT NULL,
    amount_cents     INTEGER NOT NULL,
    credits_reversed INTEGER NOT NULL DEFAULT 0,
    created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_purchases_user ON purchases(user_id);
