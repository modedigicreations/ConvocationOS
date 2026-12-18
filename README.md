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
