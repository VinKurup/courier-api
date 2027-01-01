# Staging

A second copy of the platform with its own domain, database, Redis and test keys. Merges to `main` deploy here first. Production is then deployed by hand.

| Address | What | Hosted by |
| --- | --- | --- |
| `runyourtable-staging.com` | dashboard (courier-web) | Render static site |
| `api.runyourtable-staging.com` | this API | Render web service |
| `customer.runyourtable-staging.com` | shopper sign-in (storefront-web) | Render static site |
| `*.runyourtable-staging.com` | restaurant storefronts | Cloudflare Worker in front of the storefront-web site |

It needs its own domain because production's login cookie is set on `.runyourtable.com`, so browsers would also send it to anything under that domain.

Using a different domain? Replace `runyourtable-staging.com` in `render.staging.yaml` here and in `edge/wrangler.toml` in storefront-web.

## Setup

1. **Supabase:** resume the staging project, or create one in `us-east-2`. A new project needs two storage buckets: `assets` (public) and `content-media` (match production's setting). Free projects pause after about a week without activity.
2. **Domain:** buy it and add it to Cloudflare as its own zone.
3. **Render:** New → Blueprint → this repo, with Blueprint Path `render.staging.yaml`. Paste the values it asks for:
   - Database and Supabase values from the staging project. `DATABASE_URL` is the pooler on port 6543, `DIRECT_URL` is port 5432.
   - Clerk `pk_test_` / `sk_test_` and Stripe `sk_test_` / `pk_test_` keys. Never live keys.
   - For the three webhook secrets, enter `pending` for now (step 5).
   - `EMAIL_ONLY_TO`: your own address. If it's empty, the API doesn't limit who gets email.
   - New OpenRouter and Resend keys just for staging.
4. **DNS in the staging zone:** grey cloud (DNS only) for the first three, orange cloud (proxied) for the wildcard.

   | Type | Name | Target |
   | --- | --- | --- |
   | CNAME | `@` | `rt-staging-dashboard.onrender.com` |
   | CNAME | `api` | `rt-staging-api.onrender.com` |
   | CNAME | `customer` | `rt-staging-storefront.onrender.com` |
   | AAAA | `*` | `100::` |

   Render adds a suffix to an `onrender.com` name that's taken. If so, use the real one here and in `RENDER_ORIGIN` in `edge/wrangler.toml`.
5. **Webhooks:** create test-mode endpoints, then put their signing secrets in the API's environment on Render.

   | Service | URL | Events |
   | --- | --- | --- |
   | Stripe | `https://api.runyourtable-staging.com/webhooks/stripe` | the event names in `src/webhooks/webhooks.controller.ts` |
   | Clerk (operators) | `https://api.runyourtable-staging.com/webhooks/clerk` | `user.created`, `user.deleted`, `organization.created`, `organization.deleted` |
   | Clerk (shoppers) | `https://api.runyourtable-staging.com/webhooks/clerk-shopper` | same user events |
6. **Worker:** in `storefront-web/edge`, run `wrangler deploy --env staging`. Without `--env staging` it deploys production.
7. **Demo restaurant:** sign in to the staging dashboard, create an organization and copy its ID from Clerk. Don't set up a restaurant or storefront by hand first, because the seed won't change one that exists. Then, with your local `.env` pointing at the staging database:

   ```bash
   SEED_ORG_ID=org_... npx tsx prisma/seed.ts
   ```

   It creates Joe's Burgers at `joes-burgers.runyourtable-staging.com`, with a reward and three promo codes: `SAVE10` (anyone), `MEMBERS15` (signed in) and `REGULAR20` (signed in, 2+ past orders). To test card payments, connect a Stripe test account from the dashboard.

## Releasing

1. Merge to `main`. Staging deploys by itself.
2. Check the change on staging.
3. On Render, open each **production** service that changed and choose Manual Deploy → Deploy latest commit.

Production must have Auto-Deploy turned **off** for this to work. Turn it off only once staging runs, and remember that production then changes only when you deploy it.

## Good to know

- Your laptop and staging share a database if your `.env` points at it. Migrations reach staging when `main` deploys, so use a local Postgres to try out a new one.
- The edge worker has no automatic deploys. Deploy staging first, then production.
- Couriers, custom domains, video rendering and error tracking are off.
