# Staging

A second copy of the platform with its own database, Redis and test keys. Merges to `main` deploy here first. Production is then deployed by hand.

It runs on Render's free addresses, so it costs one API server (about $7 a month) and needs no domain.

| Address | What |
| --- | --- |
| `rt-staging-dashboard.onrender.com` | dashboard (courier-web) |
| `rt-staging-api.onrender.com` | this API |
| `rt-staging-storefront.onrender.com` | one demo restaurant's storefront (storefront-web) |

**What it can't test without a domain:**

- **Shopper sign-in and points.** The login cookie needs the API and the storefront on one domain. Test these on your laptop.
- **The Cloudflare Worker.** It only runs on a domain. Its changes go straight to production.
- **More than one storefront.** Each restaurant needs its own address.

See [Adding a domain later](#adding-a-domain-later).

## Setup

1. **Supabase:** resume the staging project, or create one in `us-east-2`. A new project needs two storage buckets: `assets` (public) and `content-media` (match production's setting). Free projects pause after about a week without activity. Use only letters and numbers in the database password, because symbols can break the connection address.
2. **Render:** New → Blueprint → this repo, with Blueprint Path `render.staging.yaml`. Paste the values it asks for:
   - Database and Supabase values from the staging project. `DATABASE_URL` is the Transaction pooler (port 6543). `DIRECT_URL` is the Session pooler (port 5432), not "Direct connection", which usually needs IPv6.
   - Clerk `pk_test_` / `sk_test_` and Stripe `sk_test_` / `pk_test_` keys. Never live keys.
   - For the three webhook secrets, enter `pending` for now (step 3).
   - `EMAIL_ONLY_TO`: your own address. If it's empty, the API doesn't limit who gets email.
   - New OpenRouter and Resend keys just for staging.

   Render adds a suffix to an `onrender.com` name that's taken. If that happens, replace the name everywhere in `render.staging.yaml`, and use the real one in the steps below.
3. **Webhooks:** create test-mode endpoints, then put their signing secrets in the API's environment on Render.

   | Service | URL | Events |
   | --- | --- | --- |
   | Stripe | `https://rt-staging-api.onrender.com/webhooks/stripe` | the event names in `src/webhooks/webhooks.controller.ts` |
   | Clerk (operators) | `https://rt-staging-api.onrender.com/webhooks/clerk` | `user.created`, `user.deleted`, `organization.created`, `organization.deleted` |
   | Clerk (shoppers) | `https://rt-staging-api.onrender.com/webhooks/clerk-shopper` | `user.deleted`, `session.ended`, `session.removed`, `session.revoked` |
4. **Demo restaurant:** sign in to the staging dashboard, create an organization and copy its ID from Clerk. Don't set up a restaurant or storefront by hand first, because the seed won't change one that exists. Then, with your local `.env` pointing at the staging database:

   ```bash
   SEED_ORG_ID=org_... npx tsx prisma/seed.ts
   ```

   If the database already has a storefront called `joes-burgers`, use that organization's ID instead. If that restaurant already has a menu, the seed stops there, so add any missing promo codes and the reward in the dashboard. The smoke check in step 6 needs the three codes.

   For a new organization it creates Joe's Burgers, with a reward (free French Fries for 20 points) and three promo codes: `SAVE10` (10% off, anyone), `MEMBERS15` (15% off, signed in) and `REGULAR20` (20% off, signed in, 2+ past orders).
5. **Storefront address:** in the staging project's SQL editor on Supabase, give the demo restaurant the storefront site as its custom domain. The storefront and the dashboard's preview don't load without it.

   ```sql
   UPDATE "Storefront" SET "customDomain" = 'rt-staging-storefront.onrender.com' WHERE "subdomain" = 'joes-burgers';
   ```
6. **Check it**, before connecting Stripe and while the demo restaurant is open:

   ```bash
   node scripts/smoke.mjs https://rt-staging-api.onrender.com rt-staging-storefront.onrender.com
   ```

To test card payments, connect a Stripe test account from the dashboard.

## Releasing

1. Merge to `main`. Staging deploys by itself.
2. Check the change on staging.
3. On Render, open each **production** service that changed and choose Manual Deploy → Deploy latest commit.

Production must have Auto-Deploy turned **off** for this to work. Turn it off only once staging runs, and remember that production then changes only when you deploy it.

## Adding a domain later

Use a domain that nothing else runs on. Don't use a subdomain of `runyourtable.com`: production's login cookie is set on `.runyourtable.com`, so browsers would send it to staging too. The steps use `runyourtable-staging.com`. For another name, also change `edge/wrangler.toml` in storefront-web.

1. Add the domain to Cloudflare as its own zone.
2. In `render.staging.yaml`, give each service its `domains:` entry (`runyourtable-staging.com` for the dashboard, `api.` and `customer.` for the others) and change these values:

   | Service | Setting | Value |
   | --- | --- | --- |
   | API | `STOREFRONT_BASE_DOMAIN` | `runyourtable-staging.com` |
   | API | `STOREFRONT_PUBLIC_BASE`, `CORS_ALLOWED_ORIGINS` | `https://runyourtable-staging.com` |
   | API | `APP_PUBLIC_URL` | `https://api.runyourtable-staging.com/v1` |
   | API | `APP_API_PUBLIC_URL` | `https://api.runyourtable-staging.com` |
   | API | `CONTENT_UPLOAD_BASE_URL` | `https://customer.runyourtable-staging.com` |
   | both sites | `VITE_API_URL` | `https://api.runyourtable-staging.com` |
   | both sites | `VITE_BASE_DOMAIN` | `runyourtable-staging.com` |
   | dashboard | `VITE_STOREFRONT_BASE_DOMAIN` | `runyourtable-staging.com` |
   | storefront | `VITE_PRIMARY_HOST` | `customer.runyourtable-staging.com` |
   | storefront | `VITE_DASHBOARD_ORIGIN` | `https://runyourtable-staging.com` |
3. Add DNS records: grey cloud (DNS only) for the first three, orange cloud (proxied) for the wildcard.

   | Type | Name | Target |
   | --- | --- | --- |
   | CNAME | `@` | `rt-staging-dashboard.onrender.com` |
   | CNAME | `api` | `rt-staging-api.onrender.com` |
   | CNAME | `customer` | `rt-staging-storefront.onrender.com` |
   | AAAA | `*` | `100::` |
4. In `storefront-web/edge`, check `RENDER_ORIGIN` and run `wrangler deploy --env staging`. Without `--env staging` it deploys production.
5. Set the demo restaurant's `customDomain` back to `NULL`. It's then at `joes-burgers.runyourtable-staging.com`.
6. Move the webhooks to the new API address.

## Good to know

- Your laptop and staging share a database if your `.env` points at it. Migrations reach staging when `main` deploys, so use a local Postgres to try out a new one.
- Couriers, connecting custom domains from the dashboard, video rendering and error tracking are off.
