import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  computeAuditChainHash,
  computeTotpCode,
  decryptDepartmentField,
  DUMMY_PASSWORD_HASH,
  encryptDepartmentField,
  encryptRootSecret,
  decryptRootSecret,
  generateEventBadgeKeyPair,
  generateTenantDek,
  generateTotpSecretBase32,
  hashPassword,
  signQrBadgeToken,
  unwrapTenantDek,
  verifyAuditChain,
  verifyPassword,
  verifyQrBadgeToken,
  verifyTotpCodeWithStep,
  wrapTenantDek
} from './index.js';

const KEK_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const AUDIT_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

test('scrypt password hashing verifies valid passwords and timing-safe dummy rejects mismatches', () => {
  const hash = hashPassword('CampMeeting#2026!Secure');
  assert.equal(verifyPassword('CampMeeting#2026!Secure', hash), true);
  assert.equal(verifyPassword('WrongPassword', hash), false);
  assert.equal(verifyPassword('AnyAttempt', DUMMY_PASSWORD_HASH), false);
});

test('Per-tenant DEK wrapping and department AAD binding prevent cross-department ciphertext transplant', () => {
  const tenantId = randomUUID();
  const dek = generateTenantDek();
  const wrapped = wrapTenantDek(dek, KEK_HEX, tenantId);
  const unwrapped = unwrapTenantDek(wrapped, KEK_HEX, tenantId);
  assert.deepEqual(unwrapped, dek);

  // Wrong tenant AAD fails unwrap
  assert.throws(() => unwrapTenantDek(wrapped, KEK_HEX, randomUUID()));

  const medicalCipher = encryptDepartmentField(
    'Patient experiencing acute dehydration, IV fluids started',
    unwrapped,
    {
      tenantId,
      departmentCode: 'MEDICAL',
      table: 'medical_confidential_cases',
      column: 'clinical_triage_ciphertext'
    }
  );

  assert.equal(
    decryptDepartmentField(medicalCipher, unwrapped, {
      tenantId,
      departmentCode: 'MEDICAL',
      table: 'medical_confidential_cases',
      column: 'clinical_triage_ciphertext'
    }),
    'Patient experiencing acute dehydration, IV fluids started'
  );

  // Attempting to decrypt MEDICAL ciphertext under WELFARE or REGISTRATION department AAD fails
  assert.throws(() =>
    decryptDepartmentField(medicalCipher, unwrapped, {
      tenantId,
      departmentCode: 'WELFARE',
      table: 'medical_confidential_cases',
      column: 'clinical_triage_ciphertext'
    })
  );
});

test('Ed25519 zero-secret offline QR badge tokens verify validly and reject tampering or wrong event keys', () => {
  const eventAKeys = generateEventBadgeKeyPair();
  const eventBKeys = generateEventBadgeKeyPair();

  const wrappedPriv = encryptRootSecret(eventAKeys.privateKeyPkcs8Base64, KEK_HEX, 'event:1');
  const recoveredPriv = decryptRootSecret(wrappedPriv, KEK_HEX, 'event:1');

  const now = Math.floor(Date.now() / 1000);
  const token = signQrBadgeToken(
    {
      v: 1,
      tid: randomUUID(),
      eid: randomUUID(),
      bid: randomUUID(),
      sub: randomUUID(),
      cat: 'VIP',
      name: 'Bishop Samuel Okonkwo',
      grp: 'Lagos Mainland Province',
      iat: now,
      exp: now + 86400 * 7
    },
    recoveredPriv
  );

  const verified = verifyQrBadgeToken<{ cat: string; name: string; exp: number }>(
    token,
    eventAKeys.publicKeySpkiBase64,
    now + 60
  );
  assert.equal(verified.valid, true);
  if (verified.valid) {
    assert.equal(verified.claims.cat, 'VIP');
  }

  // Wrong event public key rejects
  const wrongKeyResult = verifyQrBadgeToken(token, eventBKeys.publicKeySpkiBase64, now + 60);
  assert.equal(wrongKeyResult.valid, false);

  // Tampered payload (upgrading DELEGATE -> VIP) rejects
  const parts = token.split('.');
  const forgedPayload = Buffer.from(JSON.stringify({ cat: 'VIP', exp: now + 99999 })).toString('base64url');
  const forgedToken = `CV1.${forgedPayload}.${parts[2]}`;
  const tamperedResult = verifyQrBadgeToken(forgedToken, eventAKeys.publicKeySpkiBase64, now + 60);
  assert.equal(tamperedResult.valid, false);
  if (!tamperedResult.valid) {
    assert.equal(tamperedResult.reason, 'INVALID_SIGNATURE');
  }

  // Expired badge rejects
  const expiredResult = verifyQrBadgeToken(token, eventAKeys.publicKeySpkiBase64, now + 86400 * 10);
  assert.equal(expiredResult.valid, false);
  if (!expiredResult.valid) {
    assert.equal(expiredResult.reason, 'BADGE_EXPIRED');
  }
});

test('RFC 6238 TOTP blocks same-step replay via monotonic step tracking', () => {
  const secret = generateTotpSecretBase32();
  const nowMs = 1_797_000_000_000;
  const step = Math.floor(nowMs / 30_000);
  const code = computeTotpCode(secret, step);

  const first = verifyTotpCodeWithStep(secret, code, null, nowMs);
  assert.equal(first.valid, true);
  if (first.valid) {
    const replay = verifyTotpCodeWithStep(secret, code, first.matchedStep, nowMs);
    assert.equal(replay.valid, false);
  }
});

test('HMAC-SHA256 hash-chained audit ledger detects mutation at exact sequence number', () => {
  const tenantId = randomUUID();
  const e1Base = {
    tenantId,
    sequenceNo: 1,
    prevHash: 'GENESIS',
    actorUserId: randomUUID(),
    departmentCode: 'PROTOCOL',
    action: 'VIP_BADGE_ACCREDITED',
    targetType: 'delegate',
    targetId: randomUUID(),
    metadataCanonicalJson: '{"clearance":"PLATFORM_CLERGY"}',
    createdAtIso: '2026-12-14T12:00:00.000Z'
  };
  const h1 = computeAuditChainHash(AUDIT_HEX, e1Base);
  const e2Base = {
    tenantId,
    sequenceNo: 2,
    prevHash: h1,
    actorUserId: e1Base.actorUserId,
    departmentCode: 'EXECUTIVE',
    action: 'BUDGET_EXPENDITURE_APPROVED',
    targetType: 'expenditure',
    targetId: randomUUID(),
    metadataCanonicalJson: '{"amountMinor":25000000}',
    createdAtIso: '2026-12-14T12:05:00.000Z'
  };
  const h2 = computeAuditChainHash(AUDIT_HEX, e2Base);

  const ok = verifyAuditChain(AUDIT_HEX, [
    { ...e1Base, entryHash: h1 },
    { ...e2Base, entryHash: h2 }
  ]);
  assert.equal(ok.valid, true);

  const tampered = verifyAuditChain(AUDIT_HEX, [
    { ...e1Base, entryHash: h1 },
    { ...e2Base, metadataCanonicalJson: '{"amountMinor":99000000}', entryHash: h2 }
  ]);
  assert.equal(tampered.valid, false);
  assert.equal(tampered.brokenAtSequence, 2);
});
