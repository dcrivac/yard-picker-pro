-- Stripe Customer ID for each buyer, saved from their first paid checkout,
-- so cards they chose to save show up again on later purchases.
ALTER TABLE users ADD COLUMN stripe_customer_id TEXT NULL;
