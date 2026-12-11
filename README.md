# Taskbell

A to-do list with alarms, run as a multi-user SaaS: accounts, per-user data stored on a server, a Free and a Pro plan, and Stripe billing.

Data is stored in MongoDB (MongoDB Atlas). You need Node.js 22.13 or newer.

## Run it

1. Copy `.env.example` to `.env` and set `MONGODB_URI` to your Atlas connection string.
2. In MongoDB Atlas, under **Network Access**, allow your computer's IP address (or your server's, once deployed).
3. Install the MongoDB driver, then start the server:

```
npm install
npm start
```

Then open http://localhost:3000. The `taskbell` database and its collections (`users`, `sessions`, `tasks`) are created automatically. If the connection fails, the server stops and says why.

Use `npm run dev` to restart the server automatically when you edit `server.js`.

## Files

| File | What it does |
| --- | --- |
| `server.js` | Web server, REST API, accounts and sessions, MongoDB storage, calendar files, Stripe billing |
| `index.html` | Public landing page with pricing |
| `login.html` | Sign-in page (`/login`) |
| `signup.html` | Sign-up page (`/signup`), with password confirmation |
| `auth.js` | Script shared by the sign-in and sign-up pages |
| `app.html` and `script.js` | The to-do app for signed-in users |
| `style.css` | Styles for all pages |
| `.env.example` | Settings you can copy into `.env` |

`preview-single-file.html` is the old single-file version of the app. The server does not serve it. `taskbell.db` is from the earlier SQLite version and is no longer used.

## Plans

| | Free | Pro |
| --- | --- | --- |
| Open tasks | 20 | Unlimited |
| Alarms, sync across devices, `.ics` export | Yes | Yes |
| Live calendar feed (a subscribe link) | No | Yes |

To change the limits, edit `PLANS` at the top of `server.js`. To change the prices shown, edit the pricing section in `index.html`.

## Billing

When the Stripe settings are empty, billing runs in **demo mode**. "Upgrade to Pro" switches the plan straight away and nobody is charged. This is useful for testing.

To charge real customers:

1. In Stripe, create a product with a monthly recurring price and copy its price ID (`price_...`).
2. Add a webhook endpoint at `https://YOUR-DOMAIN/api/stripe/webhook` with these events:
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
3. Turn on the Customer Portal in Stripe's billing settings.
4. Copy `.env.example` to `.env` and fill in `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID` and `STRIPE_WEBHOOK_SECRET`.

When the webhook reports a subscription as `active` or `trialing`, the user's plan becomes Pro. Any other status, or a cancelled subscription, moves them back to Free.

To test locally, use `stripe listen --forward-to localhost:3000/api/stripe/webhook`.

## Deploying

- Set `BASE_URL` to your `https://` address. This turns on secure cookies and HSTS, and builds the calendar-feed links.
- Behind a reverse proxy or a platform load balancer, set `TRUST_PROXY=1`.
- Run `npm install` on the host, and set `MONGODB_URI` in the host's environment settings rather than uploading `.env`.
- Add the host's outbound IP addresses to Atlas **Network Access**.
- Because data lives in Atlas, the app can run on hosts with temporary filesystems. Sign-in rate limiting is kept in memory per server process, so with several instances each one counts separately.

## Security

- Passwords are hashed with scrypt.
- Sessions are random tokens in HttpOnly, SameSite=Lax cookies. Only a hash of each token is stored.
- Requests that change data must be same-origin JSON, which blocks cross-site request forgery.
- Sign-in and sign-up are limited to 10 attempts per IP address every 15 minutes.
- Pages are served with a strict Content Security Policy.
- Every query is filtered by user, so one account can never read another account's tasks.
- Stripe webhooks are checked against the signing secret.

## API

All routes except sign-up, sign-in, the webhook and the feed need a signed-in session.

| Method | Route | Purpose |
| --- | --- | --- |
| POST | `/api/signup`, `/api/login`, `/api/logout` | Accounts |
| GET | `/api/me` | Profile, plan and feed link |
| GET, POST | `/api/tasks` | List tasks, add a task |
| PATCH, DELETE | `/api/tasks/:id` | Update `done`, `fired` or `snoozeUntil`; delete a task |
| POST | `/api/tasks/import` | Import tasks saved in the browser before accounts existed |
| GET | `/api/tasks/:id.ics`, `/api/export.ics` | Download calendar files |
| GET | `/feed/:token.ics` | Live calendar feed (Pro) |
| POST | `/api/feed/rotate` | Replace the feed link |
| POST | `/api/billing/checkout`, `/api/billing/portal` | Upgrade, or manage the subscription |
| DELETE | `/api/account` | Delete the account (needs the password) |

## Known limits

- Alarms inside the page ring only while a Taskbell tab is open. For alarms when the page is closed, use "Add to calendar". The downloaded `.ics` file includes the alarm.
- Google Calendar ignores alarms in subscribed feeds, so the Pro feed syncs events but may not ring.
- There are no password-reset emails yet. That needs an email provider such as Postmark, Resend or SES.
