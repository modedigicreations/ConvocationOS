# ConvocationOS

**The Operations Management Platform for Large Religious Gatherings and Major Events**

ConvocationOS provides permanent organisational accounts, department-isolated workspaces, multi-venue logistics, offline-first field operations with zero-secret `Ed25519` QR badge verification, and privacy-preserving executive accountability.

## Architecture & Monorepo Workspaces

- `packages/contracts`: Shared Zod DTOs, RBAC & Department capability matrix, Step-Up MFA permissions, `CV1` offline QR badge & batch sync contracts.
- `packages/crypto`: `scrypt` password hashing, per-tenant `AES-256-GCM` DEK envelope encryption with department AAD binding, Master-KEK wrapping, `Ed25519` QR badge signing/verification, RFC 6238 TOTP, and `HMAC-SHA256` hash-chained audit ledger.
- `packages/db`: PostgreSQL migrations, `convocation_app` (`NOBYPASSRLS`) role provisioning, `ENABLE` + `FORCE ROW LEVEL SECURITY` on all operational tables, department-privacy RLS helpers, and `SECURITY DEFINER` privacy-safe executive rollups.
- `packages/adapters`: Printable SVG Delegate/VIP/Volunteer QR badge generator and credit-metered SMS/WhatsApp notification dispatcher.
- `apps/api`: NestJS 11 REST API covering Auth/MFA/Step-Up, Permanent Org & Multi-Venue Facilities, Reusable Convention Duplication, Custom-Branded Public Registration Portal, All 6 Operational Pillars, and Offline Batch Sync.
- `apps/web`: Next.js 16 App Router Installable PWA (`manifest.webmanifest` + Service Worker), Web Crypto `Ed25519` offline QR verifier, `AES-GCM` encrypted IndexedDB offline outbox, Convention Command Centre, Department Workspaces, Event Cloner, and Public Branded Registration Portal.
- `tests/security`: Live ephemeral PostgreSQL + NestJS HTTP adversarial security, department-privacy RLS, and offline-sync verification suite.

## Commands

```bash
npm install
npm run build
npm run typecheck
npm run test
npm run test:security
```

## Local development: database & super-admin

ConvocationOS needs a PostgreSQL 16 database. The API auto-runs migrations and
provisions the `convocation_app` (`NOBYPASSRLS`) runtime role on boot, so you
only need to supply an **existing** database reachable by a superuser URL.

1. **Configure environment.** Copy `.env.example` to `.env` and fill in the
   generated secrets (the file documents the `openssl rand` commands). At
   minimum set `POSTGRES_PASSWORD`, `DATABASE_ADMIN_URL`, `DATABASE_APP_URL`,
   `DB_APP_ROLE_PASSWORD`, `CONVOCATION_MASTER_KEK_HEX`, `CONVOCATION_JWT_SECRET`
   and `CONVOCATION_AUDIT_HMAC_HEX`.

2. **Start PostgreSQL** (Docker Compose — reads `POSTGRES_PASSWORD` from `.env`):

   ```bash
   npm run db:up
   ```

   This runs `postgres:16` on `127.0.0.1:5432` with database `convocationos`
   and a persistent named volume. Use `npm run db:down` to stop it and
   `npm run db:reset` to wipe the volume and start fresh. (Any PostgreSQL 16
   cluster works — Compose is just the convenient default.)

3. **Boot the API**, which migrates on startup:

   ```bash
   npm run dev:api
   ```

4. **Seed the super-admin organisation** (idempotent — safe to re-run):

   ```bash
   SEED_ADMIN_PASSWORD='<a-strong-12+-char-password>' npm run seed:superadmin
   ```

   Defaults seed owner `info@modedigitalcreations.ng` into the
   `mode-digital-creations` organisation. Override via `SEED_ADMIN_EMAIL`,
   `SEED_ADMIN_FULLNAME`, `SEED_ORG_NAME`, `SEED_ORG_SLUG`. The script logs in
   first and only bootstraps if the account does not yet exist; it never prints
   the password. Sign in at `/console` with the email, password and
   organisation slug.

## Deploying the API to Railway

The repo ships a `railway.json` (Nixpacks build, start command, health check on
`/api/v1/health`, restart-on-failure). The API binds `0.0.0.0` by default so
Railway can route to it.

1. **Add a PostgreSQL database** to the Railway project (New → Database →
   PostgreSQL). Railway's Postgres role is a superuser on its own database, which
   is what the migration bootstrap needs.

2. **Set the API service variables** (Service → Variables). Reference the
   database with Railway's variable references so host/port/password stay in
   sync. Replace the crypto secrets with freshly generated values
   (`openssl rand -hex 32`); the API refuses to start under `NODE_ENV=production`
   if any dev-default secret is used.

   ```bash
   NODE_ENV=production
   # Railway sets PORT automatically — do not hardcode it.
   WEB_ORIGIN=https://<your-web-domain>

   # Superuser URL (runs migrations + provisions the convocation_app role).
   # Prefer the private network host to avoid egress fees and TLS fuss:
   DATABASE_ADMIN_URL=postgresql://postgres:${{Postgres.PGPASSWORD}}@${{Postgres.RAILWAY_PRIVATE_DOMAIN}}:5432/railway
   # Runtime NOBYPASSRLS role URL — same host/db, convocation_app role:
   DATABASE_APP_URL=postgresql://convocation_app:<APP_PW>@${{Postgres.RAILWAY_PRIVATE_DOMAIN}}:5432/railway
   DB_APP_ROLE_PASSWORD=<APP_PW>          # must equal the password in DATABASE_APP_URL

   # If you use the PUBLIC Postgres host instead of the private domain, add:
   # DATABASE_SSL=require

   CONVOCATION_MASTER_KEK_HEX=<openssl rand -hex 32>
   CONVOCATION_JWT_SECRET=<openssl rand -hex 32>   # ≥32 chars
   CONVOCATION_AUDIT_HMAC_HEX=<openssl rand -hex 32>
   ```

   `<APP_PW>` is any strong password you choose; the migration creates the
   `convocation_app` role with it on first boot, so `DB_APP_ROLE_PASSWORD` and
   the password embedded in `DATABASE_APP_URL` must be identical.

3. **Deploy.** The health check turns green once migrations finish and the
   service answers on `/api/v1/health`.

4. **Seed the super-admin** once (from your machine, against the public API
   domain, or via `railway run`):

   ```bash
   API_BASE_URL=https://<your-api-domain> \
     SEED_ADMIN_PASSWORD='<strong-password>' npm run seed:superadmin
   ```

> If you later add a **web** service from this same repo, override its start
> command (the root `railway.json` / `start` script targets the API).
