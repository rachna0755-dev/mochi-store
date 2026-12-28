# Mochi Store

Mochi Store is a small, server-rendered static storefront with a Node.js API. Its catalogue starts empty: a manager must publish real photographs, names, descriptions, prices, stock, and delivery notes before customers can shop.

## Run locally

Requirements: Node.js 22.5 or later (the server uses Node's built-in SQLite support).

```sh
cp .env.example .env
npm run set-manager-password
```

Copy the printed `scrypt$...` value into `MOCHI_MANAGER_PASSWORD_HASH` in `.env`. Generate a fresh data-encryption key with `node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex") + "\n")'` and set `MOCHI_ENCRYPTION_KEY` to its output. Protect and back up this key; without it, encrypted delivery details cannot be read.

For a complete local checkout, configure the remaining values from actual merchant and carrier arrangements:

- `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`: credentials from the verified Razorpay merchant account.
- `RAZORPAY_WEBHOOK_SECRET`: a webhook secret configured with Razorpay for `POST /api/webhooks/razorpay`; subscribe to `payment.captured`.
- `MOCHI_SHIPPING_PROVIDER_NAME`: the actual contracted carrier or shipping provider name.
- `MOCHI_SHIPPING_FEE_PAISE`: the real customer delivery fee, as an integer number of paise.

Without those values, checkout stays disabled and no payment or order is presented as successful. The Razorpay integration supports its checkout options for UPI, cards, and net banking, verifies order signatures and captured payment details server-side, and does not store card data. The carrier handoff is intentionally manual: a manager must enter the actual carrier tracking number and HTTPS tracking URL after dispatch. No shipment is claimed before that confirmation.

Set `NODE_ENV=production` and `MOCHI_COOKIE_SECURE=true` behind HTTPS in production. Keep `.env`, the SQLite database, and product photographs private, persist the configured data directory, back up the encryption key separately, and never commit merchant credentials. The app binds to `127.0.0.1` by default; terminate HTTPS at a trusted reverse proxy and forward requests to the local Node server.

## Product and order workflow

Use the **Manager** section to sign in, upload genuine product photos (JPEG, PNG, or WebP, max 5 MB), and add, edit, or remove catalogue items. Product prices and stock are validated by the server, and checkout rechecks both from server-side records. Customer delivery information is encrypted using AES-256-GCM before being stored. Manager sessions use HTTP-only, same-site cookies and CSRF tokens.

Orders remain awaiting payment until a captured transaction is confirmed by Razorpay's signed webhook or server-side payment lookup. Only paid orders can move to processing. A verified payment received after its stock reservation expires is held for manual review and cannot be advanced from the dashboard; reconcile the Razorpay account and inventory separately. A manager enters carrier tracking details when confirming actual dispatch. Customers can check their order with the private order reference and access token shown after verified payment; keep the token private.

## Validation

```sh
npm test
```
