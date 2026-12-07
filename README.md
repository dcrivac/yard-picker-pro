# 🔧 Yard Picker Pro

**AI-powered junkyard profitability analyzer for Pick Your Part (pyp.com)**

Find the most valuable cars at your local salvage yard — and roughly what each part could net you on eBay, with the math shown. No car knowledge needed.

→ **[Live App](https://yardpicker.crivac.com/yp2.html)** · **[Landing Page](https://yardpicker.crivac.com)**

-----

## What it does

You walk into a Pick Your Part junkyard with 200+ cars. Which ones are worth pulling parts from? Which should you skip?

Yard Picker Pro answers that in 30 seconds:

1. Paste your yard’s inventory URL from pyp.com
1. Search and select the cars you want analyzed
1. Get a ranked pull list — 5 most profitable parts per car, with full profit math

Every number is shown with its source: eBay price (live listings or an AI estimate), LKQ cost (published PYP list), your labor, eBay fees, shipping. Each part links directly to eBay sold listings so you can verify before pulling.

-----

## How it works technically

The app runs on Cloudflare Workers (free plan) with a D1 database. The front end is plain HTML with no build step; a TypeScript Worker serves it and handles the backend.

```
Browser (yp2.html) → Worker /scrape.php → pyp.com inventory → vehicle list
Browser (yp2.html) → Worker /api.php    → Anthropic (Claude Haiku) + eBay → ranked pull list
```

- **`yp2.html`**: the whole app in one file
- **`index.html`**: the landing page
- **`worker/`**: the Worker. It keeps the old `*.php` URLs, so the HTML didn't need to change. It also handles accounts, credits, the profit tracker, VIN lookup, eBay prices and Stripe checkout.
- **D1**: users, credits, tracked parts, sessions, rate limits and a 24-hour cache

The Anthropic key and other secrets live in Worker secrets, never in the browser or the repo. See [`worker/README.md`](worker/README.md) for how the code fits the free plan's limits.

-----

## Run it yourself

### Requirements

- A Cloudflare account (the Workers free plan is enough)
- Node.js 22.12 or newer (what Wrangler needs)
- An [Anthropic API key](https://console.anthropic.com)

### Local development

```sh
cd worker
npm install
npm run assets                 # copies the HTML into public/
npm run db:migrate:local
npx wrangler dev --env dev     # http://localhost:8787
```

Put local secrets in `worker/.dev.vars` (git-ignored), one `NAME=value` per line. At minimum set `ANTHROPIC_API_KEY`.

### Deploy

1. Create a D1 database (`npx wrangler d1 create <name>`) and put its id in `worker/wrangler.jsonc`.
1. Set secrets with `npx wrangler secret put NAME`. The full list is in [`worker/README.md`](worker/README.md#secrets).
1. Run `npm run deploy`, or connect the repo in Workers Builds with root directory `/worker`, build command `npm run assets` and deploy command `npx wrangler deploy`.

-----

## Daily use

1. Open [pyp.com](https://www.pyp.com) → your yard → View Inventory
1. Copy the URL from your browser’s address bar
1. Paste it into Yard Picker Pro → tap **Fetch Full Inventory**
1. Search or tap vehicles → tap **Analyze**
1. Pull list appears ranked by profit potential

-----

## Cost

Every account gets **5 free analyses a month**. After that, credit packs are $5 for 30 analyses or $15 for 100. One analysis covers up to 5 vehicles. Fetching a yard's inventory is free.

-----

## Project structure

```
yard-picker-pro/
├── yp2.html          # The full app (single file)
├── index.html        # Landing page
├── privacy.html, terms.html
├── worker/           # Cloudflare Worker (TypeScript) and D1 migrations
│   ├── src/
│   ├── migrations/
│   └── wrangler.jsonc
├── tests/            # Tests for the PHP helpers
└── *.php             # Original PHP backend, kept for reference
```

-----

## Contributing

Pull requests welcome. Here are the most impactful things to work on:

### 🔥 High priority

- **Better eBay matching**: match more parts to live eBay listings instead of falling back to AI estimates
- **U-Pull-It support** — add scraper for upullit.com
- **Pull-A-Part support** — add scraper for pullapart.com

### 📋 Good first issues

- Add more parts to the LKQ price list (the `LKQ` object in `yp2.html`)
- Add more labor time estimates (the `LAB` object in `yp2.html`)
- Improve the AI prompt for better part recommendations
- Add a “history” tab to save past pull lists

### 💡 Ideas

- Offline mode / PWA
- Push notifications when high-value cars are added to yard
- Part condition notes
- Photo documentation of pulled parts

-----

## How the profit math works

```
Net Profit = eBay price          (median of current listings, or AI estimate)
           − LKQ part cost       (published PYP price list)
           − Labor cost          (pull hours × your hourly rate)
           − eBay fees           (13.25% of sale price)
           − Estimated shipping  ($25 flat estimate)
```

eBay prices come from live eBay listings where a match is found (asking prices, not sold prices), and fall back to an AI estimate otherwise. Always verify on eBay before pulling — each part links directly to eBay completed listings.

-----

## License

MIT — use it, fork it, improve it. See [LICENSE](LICENSE).

-----

## Disclaimer

Not affiliated with LKQ, Pick Your Part, or eBay. eBay prices may be AI estimates, and actual prices vary. Always verify before pulling parts.