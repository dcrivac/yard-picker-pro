# Stripe integration TODO

This is the single list of what is left before the embedded checkout form takes real payments.

## Values to Replace

None. The Checkout Session call already had real values for the two sample-only fields, so they were kept:

**Files containing these values:**
- [worker/src/routes/stripe.ts](worker/src/routes/stripe.ts)

| Field | Current Value | Notes |
|-------|--------------|-------|
| mode | `payment` | Credit packs are one-time purchases. Keep it. |
| line_items | inline `price_data` from `PACKS` (30 for $5, 100 for $15) | No Price IDs needed. To manage prices in the Dashboard instead, create two Prices and swap `price_data` for `line_items[0][price]`. |

## Configured Parameters

These came from Checkout Studio and are set on every Checkout Session.

**Files containing these parameters:**
- [worker/src/routes/stripe.ts](worker/src/routes/stripe.ts) (server)
- [yp2.html](yp2.html) (appearance and form layout)

| Parameter | Value |
|-----------|-------|
| ui_mode | `form` |
| billing_address_collection | `auto` |
| phone_number_collection.enabled | `false` |
| automatic_tax.enabled | `false` |
| submit_type | `auto` |
| saved_payment_method_options.payment_method_save | `enabled` |
| name_collection.individual.enabled | `true` |
| name_collection.individual.optional | `true` |
| integration_identifier | `custom_embedded_web_0001` |
| payment_method_collection | not sent. Stripe accepts it only in `subscription` mode, and this is `payment` mode. |

### Changed or removed from the old call

| Parameter | Before | Now | Why |
|-----------|--------|-----|-----|
| success_url | `{APP_ORIGIN}/yp2.html?checkout=success` | removed | Belongs to the hosted page. Replaced by `return_url` with the same address. |
| cancel_url | `{APP_ORIGIN}/yp2.html?checkout=cancelled` | removed | Not used by the embedded form. Cancelling now means closing the Buy credits window. |
| return_url | (none) | `{APP_ORIGIN}/yp2.html?checkout=success` | Where the form sends the buyer after paying. |
| customer | (none) | the buyer's stored Stripe Customer ID | Saved cards show up again. Sent only once the user has one. See "Saved cards" below. |
| customer_creation | (none) | `always`, only when no Customer ID is stored yet | Saving a card needs a Stripe Customer. |
| name_collection | (none) | individual name, optional | Added in Checkout Studio. The form shows an optional full-name field; Stripe saves it on the Customer (`individual_name`). |
| Stripe-Version header | (account default) | `2026-03-25.dahlia` | `ui_mode: form` needs Dahlia or later. |

Kept as they were: `client_reference_id`, `metadata[user_id]`, `metadata[credits]`, `line_items`. `customer_email` is still sent on a user's first purchase, and dropped once `customer` is sent, because Stripe refuses the two together.

## Setup

### 1. Keys on both Workers

Set these on `yardpicker-dev` (test keys) and `yardpicker` (live keys), in the dashboard under Worker > Settings > Variables and Secrets, type Secret, or with `npx wrangler secret put NAME [--env dev]`:

| Name | Value | New? |
|------|-------|------|
| `STRIPE_SECRET_KEY` | `sk_test_...` / `sk_live_...` | already listed in wrangler.jsonc |
| `STRIPE_PUBLISHABLE_KEY` | `pk_test_...` / `pk_live_...` | **new**. The Worker sends it to the browser with each session. |
| `STRIPE_WEBHOOK_SECRET` | `whsec_...` | already listed |

Keys: https://dashboard.stripe.com/apikeys. Use Secret type even for the publishable key, because `wrangler deploy` replaces plain dashboard variables with the ones in wrangler.jsonc. Until both Stripe keys are set, Buy credits shows "Payments are not configured yet."

### 2. Webhook endpoint

Credits are added only by the webhook. Create an endpoint at `https://yardpicker.crivac.com/stripe-webhook.php` (and one at the dev Worker's address in test mode) with these events:

- `checkout.session.completed`
- `charge.refunded`
- `charge.dispute.created`
- `charge.dispute.closed`

Use a Snapshot payload, not Thin. Any recent API version works for the endpoint (the Dashboard may not list `2026-03-25.dahlia`); the newest offered is fine. The webhook only reads fields that are the same across recent versions: type, metadata, customer, payment_intent, payment_status, amounts, refunded and dispute status.

### 3. Wallet buttons (optional)

Apple Pay and Google Pay show in the form only on registered domains. Add `yardpicker.crivac.com` at https://dashboard.stripe.com/settings/payment_method_domains.

### 4. Privacy page

`privacy.html` says checkout "happens on Stripe's page". The form now sits inside Yard Picker Pro (still a Stripe frame), buyers can choose to let Stripe save their card, and the form asks for an optional full name. Update that sentence before going live.

## Saved cards

`payment_method_save: enabled` lets a buyer tick "save my card". Stripe only saves a card onto a Customer, so:

- First purchase: the session sets `customer_creation: always` and `customer_email`, and Stripe makes a Customer.
- The `checkout.session.completed` webhook stores that Customer ID in the new `users.stripe_customer_id` column (migration `0003_stripe_customer.sql`).
- Later purchases pass `customer`, so the cards the buyer saved are offered again.
- If Stripe says the stored Customer no longer exists (deleted, or saved with test keys and now running on live ones), the Worker clears it and starts a new one, so checkout still works.

Test and live mode have separate Customers. `yardpicker-dev` and `yardpicker` have separate databases, so they never mix.

### Migration before the live deploy

The new code reads `users.stripe_customer_id`, so migration 0003 must be on a database before that Worker's code goes out. `npm run deploy` and `npm run deploy:dev` apply it first. A Workers Builds deploy does not (its token has no D1 permission), so apply it by hand first: `npx wrangler d1 migrations apply yardpicker --remote`.

## How it works

1. Signed-in user opens Buy credits and picks a pack.
2. The page POSTs to `/checkout.php?pack=small|large`. The Worker creates a Checkout Session (`ui_mode: form`) and returns `{ client_secret, publishable_key }`.
3. The page loads Stripe.js from `https://js.stripe.com/dahlia/stripe.js`, calls `initCheckoutFormSdk`, and mounts the form in `#checkout-form` inside the modal.
4. On confirm, Stripe charges the card and sends the buyer to `yp2.html?checkout=success`, which refreshes the credit count.
5. Stripe calls `/stripe-webhook.php` with `checkout.session.completed`, and the Worker adds the credits and stores the buyer's Stripe Customer ID.

New files: this one and `worker/migrations/0003_stripe_customer.sql`. `/checkout.php` now answers POST only (GET returns 405).

The old PHP `checkout.php` in the repo root still uses the hosted page. It is not deployed on Workers and was left alone.

## Testing

Use test keys on `yardpicker-dev`, then:

| Card | Result |
|------|--------|
| 4242 4242 4242 4242 | succeeds |
| 4000 0025 0000 3155 | asks for 3D Secure |
| 4000 0000 0000 9995 | declined |

Any future expiry, any CVC, any ZIP. Check that the credit count goes up after the redirect (needs the test webhook from step 2).

Automated: `cd worker && npm test` covers the session parameters and the 405/401/503 cases with Stripe mocked.

## Next steps

- Store the Stripe Customer ID if you want saved cards to come back (see above).
- Watch conversion for `custom_embedded_web_0001` in Checkout Studio.

## Resources

- https://support.stripe.com
- https://docs.stripe.com/mcp
- https://docs.stripe.com/checkout/form/quickstart
