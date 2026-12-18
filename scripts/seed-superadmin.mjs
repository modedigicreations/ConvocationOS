#!/usr/bin/env node
/**
 * Seed (or verify) the ConvocationOS super-admin organisation and owner login.
 *
 * This talks to the running API's public bootstrap/login endpoints, so it mints
 * the owner exactly the way the product does — no direct DB writes, no password
 * hashing reimplemented here.
 *
 * Usage:
 *   SEED_ADMIN_PASSWORD='<strong password>' node scripts/seed-superadmin.mjs
 *
 * Environment:
 *   API_BASE_URL         default http://127.0.0.1:4300
 *   SEED_ADMIN_EMAIL     default info@modedigitalcreations.ng
 *   SEED_ADMIN_PASSWORD  required (min 12 chars) — never commit this
 *   SEED_ADMIN_FULLNAME  default "Mode Digital Creations Admin"
 *   SEED_ORG_NAME        default "Mode Digital Creations"
 *   SEED_ORG_SLUG        default "mode-digital-creations"
 *
 * The script is idempotent: if the owner can already sign in, it does nothing.
 */

const API_BASE_URL = process.env.API_BASE_URL ?? 'http://127.0.0.1:4300';
const email = process.env.SEED_ADMIN_EMAIL ?? 'info@modedigitalcreations.ng';
const password = process.env.SEED_ADMIN_PASSWORD ?? '';
const fullName = process.env.SEED_ADMIN_FULLNAME ?? 'Mode Digital Creations Admin';
const orgName = process.env.SEED_ORG_NAME ?? 'Mode Digital Creations';
const orgSlug = process.env.SEED_ORG_SLUG ?? 'mode-digital-creations';

function die(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

if (!password || password.length < 12) {
  die('SEED_ADMIN_PASSWORD is required and must be at least 12 characters.');
}

async function api(path, body) {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* no body */
  }
  return { status: res.status, data };
}

async function main() {
  console.log(`→ Target API: ${API_BASE_URL}`);
  console.log(`→ Owner: ${email}  ·  Org: ${orgName} (${orgSlug})`);

  // 1. Already provisioned? Then we're done.
  const existing = await api('/api/v1/auth/login', { email, password, organisationSlug: orgSlug });
  if (existing.status === 200 || existing.status === 201) {
    console.log('\n✔ Super-admin already exists and the password works. Nothing to do.');
    return;
  }

  // 2. Bootstrap the organisation + owner.
  const boot = await api('/api/v1/auth/bootstrap', {
    organisationName: orgName,
    organisationSlug: orgSlug,
    primaryColorHex: '#0f766e',
    ownerFullName: fullName,
    ownerEmail: email,
    ownerPassword: password
  });

  if (boot.status === 201 || boot.status === 200) {
    console.log('\n✔ Super-admin organisation created.');
    console.log('  Sign in at /console with:');
    console.log(`    Organisation slug: ${orgSlug}`);
    console.log(`    Email:             ${email}`);
    console.log('    Password:          (the SEED_ADMIN_PASSWORD you provided)');
    return;
  }

  if (boot.status === 409) {
    die(
      `An organisation with slug "${orgSlug}" already exists, but the provided password did not ` +
        'sign in. Use the correct password, or choose a different SEED_ORG_SLUG.'
    );
  }

  die(`Bootstrap failed (HTTP ${boot.status}): ${JSON.stringify(boot.data)}`);
}

main().catch((err) => die(err instanceof Error ? err.message : String(err)));
