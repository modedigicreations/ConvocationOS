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
