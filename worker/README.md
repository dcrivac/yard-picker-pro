# Yard Picker Pro on Cloudflare Workers

A TypeScript port of the PHP backend, built for the Workers **free plan**.
The `*.php` URLs are kept, so `yp2.html` and `index.html` run unchanged.

| PHP file | Worker module |
| --- | --- |
| auth.php, db.php | `src/routes/auth.ts`, `src/session.ts`, `src/password.ts` |
| api.php, analyze-lib.php, ebay-prices.php | `src/routes/api.ts`, `src/lib/analyze.ts`, `src/lib/ebay.ts` |
| scrape.php, prices.php | `src/routes/scrape.ts`, `src/routes/misc.ts`, `src/lib/pyp.ts` |
| tracker.php | `src/routes/tracker.ts` |
| checkout.php, stripe-webhook.php | `src/routes/stripe.ts` |
| vin.php, vin-lib.php | `src/routes/misc.ts`, `src/lib/vin.ts` |
| ebay.php, ebay-deletion.php | `src/routes/misc.ts` |
| MySQL (schema.sql) and temp files | D1 (`migrations/0001_init.sql`) |

## Free-plan limits and how the code fits them

- **50 outside fetches per request.** Every call to Anthropic, pyp.com, eBay
  and vPIC goes through `Budget` (`src/lib/budget.ts`). An analysis spends
  1 on Anthropic, up to 1 on the yard's price list and up to 2 on the eBay
  token; the rest go to eBay. Every part first gets its own category lookup;
  the broad-category retry runs only while budget is left. Results are cached
  in D1 for 24 hours (D1 calls have their own limit of 1,000), so repeat
  cars cost far less. A part with no lookup keeps the AI estimate, exactly
  as when eBay fails in the PHP app.
- **10 ms CPU per request.** Waiting on fetches doesn't count. Inventory pages
  are parsed with `indexOf` instead of a regex over the whole page.
- **Passwords.** New hashes use PBKDF2-SHA256 (WebCrypto, 100,000
  iterations, the Workers maximum). Old `$2y$` bcrypt hashes from MySQL
  still work: the first login checks it with bcryptjs and stores a PBKDF2
  hash. That one bcrypt check costs more CPU than 10 ms, so it can fail
  with error 1102 for a few users; "Forgot password" always works because
  it never reads the old hash. `PBKDF2_ITERATIONS` can be lowered if normal
  logins ever hit the CPU limit.
- **No cron.** About 1 request in 200 sweeps expired cache, rate-limit and
  session rows after its response is sent.
- Sessions are a D1 table and an `HttpOnly` cookie, so people signed in on
  the PHP site sign in once more after the switch.

## Run locally

```sh
npm install
npm run assets                      # copies the site's HTML into public/
npm run db:migrate:local
npx wrangler dev --env dev          # http://localhost:8787
npm test && npm run typecheck
```

Put local secrets in `.dev.vars` (git-ignored), one `NAME=value` per line.

## Test Worker

`npm run deploy:dev` builds the site, applies the D1 migration to
`yardpicker-dev` and deploys the `yardpicker-dev` Worker to
https://yardpicker-dev.davidcrivac.workers.dev.
Run `npx wrangler login` once first. To deploy from GitHub instead, connect
the repo in Workers & Pages (Workers Builds, free plan: 3,000 build minutes
a month) with root directory `/worker`, build command `npm run assets`, deploy
command `npx wrangler deploy --env dev` and preview command
`npx wrangler preview --env dev` (or preview builds turned off). The build token that
Cloudflare creates for Workers Builds has no D1 permission, so database
migrations run from your own machine (`npm run deploy:dev`), or after you
add D1 Edit to that token under My Profile > API Tokens.

## Secrets

Set each with `npx wrangler secret put NAME` (add `--env dev` for the test
Worker). None are stored in this repo.

| Name | Needed for |
| --- | --- |
| `ANTHROPIC_API_KEY` | analyses and VIN photos |
| `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET` | eBay prices |
| `EBAY_VERIFICATION_TOKEN` | eBay account-deletion endpoint |
| `STRIPE_SECRET_KEY` | checkout |
| `STRIPE_WEBHOOK_SECRET` | the webhook (a new one, from the new endpoint) |
| `RESEND_API_KEY`, `RESEND_FROM` | password-reset and email-confirmation email |

## Settings (vars in `wrangler.jsonc`)

| Name | What it does |
| --- | --- |
| `FREE_MONTHLY` | free analyses per account per calendar month |
| `DAILY_COST_CEILING_USD` | daily Anthropic spend at which free use stops |
| `PAID_DAILY_COST_CEILING_USD` | daily spend at which everything stops; users holding paid credits keep going until here |
| `REQUIRE_EMAIL_VERIFICATION` | `"1"`: free credits only after the emailed link is clicked. Turn on only once Resend works, or new signups get no free credits |

## Deploy and cut over

1. The `yardpicker` D1 database exists on the Davidcrivac@gmail account with
   the schema applied (id in `wrangler.jsonc`).
2. Copy the data: see the top of `scripts/mysql-to-d1.py`.
3. Set the secrets above, then `npm run deploy`. It applies any new D1
   migration to `yardpicker` before deploying, because the code expects the
   new columns.
4. `yardpicker.crivac.com` is set as a Custom Domain in `wrangler.jsonc`, so
   the first deploy adds its DNS record on the crivac.com zone.
5. In Stripe, add a webhook endpoint for
   `https://yardpicker.crivac.com/stripe-webhook.php` with the events
   `checkout.session.completed`, `charge.refunded`, `charge.dispute.created`
   and `charge.dispute.closed`, and set its signing secret as
   `STRIPE_WEBHOOK_SECRET`. The PHP setup notes used
   `crivac.com/stripe-webhook.php`; delete any endpoint left at that address.
   Refunds and disputes take the purchase's credits back (never below 0);
   a won dispute gives them back.
6. The eBay deletion endpoint is also a new URL:
   `https://yardpicker.crivac.com/ebay-deletion.php`. Enter it in eBay's
   developer portal (Alerts & Notifications) with the same verification
   token as `EBAY_VERIFICATION_TOKEN`, and let eBay verify it.
7. In Resend, verify the sending domain, set `RESEND_API_KEY` and
   `RESEND_FROM`, then set `REQUIRE_EMAIL_VERIFICATION` to `"1"`.
