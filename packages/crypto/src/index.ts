import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  createHash,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify
} from 'node:crypto';

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const SCRYPT_KEYLEN = 64;

function parseHexKey32(hexKey: string, label: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) {
    throw new Error(`${label} must be a 64-character hex string (32 bytes)`);
  }
  return Buffer.from(hexKey, 'hex');
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function generateOpaqueToken(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url');
}

/**
 * Deterministic, tenant-scoped blind index for a phone number.
 *
 * Phone numbers are stored only as per-tenant AES-256-GCM ciphertext, so they
 * cannot be queried by plaintext. This HMAC (keyed by the tenant DEK) lets the
 * WhatsApp inbound router find the delegate who sent a message WITHOUT ever
 * persisting the plaintext phone or enabling cross-tenant correlation: the same
 * phone yields different indexes under different tenants' DEKs.
 */
export function computePhoneBlindIndex(normalizedPhone: string, dek: Buffer): string {
  return createHmac('sha256', dek)
    .update(`phone-blind-index:v1:${normalizedPhone}`)
    .digest('hex');
}

// ============================================================================
// 1. Password Hashing (scrypt + timing-safe dummy verification)
// ============================================================================

export function hashPassword(plainPassword: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(plainPassword, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  return `scrypt$16384$8$1$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export const DUMMY_PASSWORD_HASH: string = hashPassword(
  'convocationos-timing-safe-dummy-baseline-password'
);

export function verifyPassword(plainPassword: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltB64 = parts[4];
  const hashB64 = parts[5];
  if (!saltB64 || !hashB64 || !Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) {
    return false;
  }
  const salt = Buffer.from(saltB64, 'base64url');
  const expected = Buffer.from(hashB64, 'base64url');
  if (expected.length !== SCRYPT_KEYLEN) {
    return false;
  }
  const candidate = scryptSync(plainPassword, salt, SCRYPT_KEYLEN, {
    N,
    r,
    p,
    maxmem: 64 * 1024 * 1024
  });
  return timingSafeEqual(candidate, expected);
}

// ============================================================================
// 2. AES-256-GCM Envelope Encryption (Master-KEK + Per-Tenant DEK + Dept AAD)
// ============================================================================

function aes256GcmEncrypt(plaintext: Buffer, key32: Buffer, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key32, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function aes256GcmDecrypt(envelope: string, key32: Buffer, aad: string): Buffer {
  const parts = envelope.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid AES-256-GCM ciphertext envelope');
  }
  const iv = Buffer.from(parts[1]!, 'base64url');
  const tag = Buffer.from(parts[2]!, 'base64url');
  const ciphertext = Buffer.from(parts[3]!, 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Malformed AES-256-GCM IV or auth tag');
  }
  const decipher = createDecipheriv('aes-256-gcm', key32, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function generateTenantDek(): Buffer {
  return randomBytes(32);
}

export function wrapTenantDek(dek: Buffer, masterKekHex: string, tenantId: string): string {
  if (dek.length !== 32) {
    throw new Error('Tenant DEK must be 32 bytes');
  }
  const kek = parseHexKey32(masterKekHex, 'CONVOCATION_MASTER_KEK_HEX');
  return aes256GcmEncrypt(dek, kek, `tenant-dek:${tenantId}`);
}

export function unwrapTenantDek(wrappedDek: string, masterKekHex: string, tenantId: string): Buffer {
  const kek = parseHexKey32(masterKekHex, 'CONVOCATION_MASTER_KEK_HEX');
  return aes256GcmDecrypt(wrappedDek, kek, `tenant-dek:${tenantId}`);
}

export function encryptRootSecret(plaintext: string, masterKekHex: string, contextAad: string): string {
  const kek = parseHexKey32(masterKekHex, 'CONVOCATION_MASTER_KEK_HEX');
  return aes256GcmEncrypt(Buffer.from(plaintext, 'utf8'), kek, `root-secret:${contextAad}`);
}

export function decryptRootSecret(envelope: string, masterKekHex: string, contextAad: string): string {
  const kek = parseHexKey32(masterKekHex, 'CONVOCATION_MASTER_KEK_HEX');
  return aes256GcmDecrypt(envelope, kek, `root-secret:${contextAad}`).toString('utf8');
}

export interface DepartmentFieldAad {
  tenantId: string;
  departmentCode: string;
  table: string;
  column: string;
}

function formatDepartmentAad(aad: DepartmentFieldAad): string {
  return `${aad.tenantId}:${aad.departmentCode}:${aad.table}:${aad.column}`;
}

export function encryptDepartmentField(
  plaintext: string,
  tenantDek: Buffer,
  aad: DepartmentFieldAad
): string {
  if (tenantDek.length !== 32) {
    throw new Error('Tenant DEK must be 32 bytes');
  }
  return aes256GcmEncrypt(Buffer.from(plaintext, 'utf8'), tenantDek, formatDepartmentAad(aad));
}

export function decryptDepartmentField(
  envelope: string,
  tenantDek: Buffer,
  aad: DepartmentFieldAad
): string {
  if (tenantDek.length !== 32) {
    throw new Error('Tenant DEK must be 32 bytes');
  }
  return aes256GcmDecrypt(envelope, tenantDek, formatDepartmentAad(aad)).toString('utf8');
}

// ============================================================================
// 3. Asymmetric Ed25519 Zero-Secret Offline QR Badge Signing & Verification
// ============================================================================

export interface EventEd25519KeyPair {
  publicKeySpkiBase64: string;
  privateKeyPkcs8Base64: string;
}

export function generateEventBadgeKeyPair(): EventEd25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const pkcs8Der = privateKey.export({ type: 'pkcs8', format: 'der' });
  return {
    publicKeySpkiBase64: Buffer.from(spkiDer).toString('base64'),
    privateKeyPkcs8Base64: Buffer.from(pkcs8Der).toString('base64')
  };
}

export function signQrBadgeToken<T extends Record<string, unknown>>(
  claims: T,
  privateKeyPkcs8Base64: string
): string {
  const payloadB64Url = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const privateKey = createPrivateKey({
    key: Buffer.from(privateKeyPkcs8Base64, 'base64'),
    format: 'der',
    type: 'pkcs8'
  });
  const signature = cryptoSign(null, Buffer.from(payloadB64Url, 'utf8'), privateKey);
  return `CV1.${payloadB64Url}.${signature.toString('base64url')}`;
}

export type VerifiedQrBadgeResult<T> =
  | { valid: true; claims: T }
  | { valid: false; reason: 'MALFORMED_TOKEN' | 'INVALID_SIGNATURE' | 'BADGE_EXPIRED' };

export function verifyQrBadgeToken<T extends { exp?: number }>(
  qrToken: string,
  publicKeySpkiBase64: string,
  nowUnixSeconds = Math.floor(Date.now() / 1000)
): VerifiedQrBadgeResult<T> {
  const parts = qrToken.trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'CV1' || !parts[1] || !parts[2]) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(publicKeySpkiBase64, 'base64'),
      format: 'der',
      type: 'spki'
    });
    const sigBuf = Buffer.from(parts[2], 'base64url');
    const isSigValid = cryptoVerify(null, Buffer.from(parts[1], 'utf8'), publicKey, sigBuf);
    if (!isSigValid) {
      return { valid: false, reason: 'INVALID_SIGNATURE' };
    }
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as T;
    if (typeof claims.exp === 'number' && nowUnixSeconds > claims.exp) {
      return { valid: false, reason: 'BADGE_EXPIRED' };
    }
    return { valid: true, claims };
  } catch {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }
}

// ============================================================================
// 4. RFC 6238 TOTP MFA (Base32 + Monotonic Step Replay Prevention)
// ============================================================================

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function decodeBase32(encoded: string): Buffer {
  const clean = encoded.replace(/=+$/g, '').toUpperCase().replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error('Invalid Base32 character in TOTP secret');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecretBase32(byteLength = 20): string {
  return encodeBase32(randomBytes(byteLength));
}

export function buildOtpAuthUri(params: {
  issuer: string;
  accountEmail: string;
  secretBase32: string;
}): string {
  const issuerEnc = encodeURIComponent(params.issuer);
  const accountEnc = encodeURIComponent(params.accountEmail);
  return `otpauth://totp/${issuerEnc}:${accountEnc}?secret=${params.secretBase32}&issuer=${issuerEnc}&algorithm=SHA1&digits=6&period=30`;
}

export function computeTotpCode(secretBase32: string, step: number): string {
  const key = decodeBase32(secretBase32);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export function verifyTotpCodeWithStep(
  secretBase32: string,
  candidateCode: string,
  lastAcceptedStep: number | null,
  nowMs = Date.now(),
  windowSteps = 1
): { valid: true; matchedStep: number } | { valid: false } {
  if (!/^\d{6}$/.test(candidateCode)) {
    return { valid: false };
  }
  const currentStep = Math.floor(nowMs / 30_000);
  const candidateBuf = Buffer.from(candidateCode, 'utf8');
  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const step = currentStep + delta;
    if (lastAcceptedStep !== null && step <= lastAcceptedStep) {
      continue;
    }
    const expectedBuf = Buffer.from(computeTotpCode(secretBase32, step), 'utf8');
    if (timingSafeEqual(candidateBuf, expectedBuf)) {
      return { valid: true, matchedStep: step };
    }
  }
  return { valid: false };
}

// ============================================================================
// 5. Immutable HMAC-SHA256 Hash-Chained Audit Ledger
// ============================================================================

export interface AuditChainEntryInput {
  tenantId: string;
  sequenceNo: number;
  prevHash: string;
  actorUserId: string | null;
  departmentCode: string | null;
  action: string;
  targetType: string;
  targetId: string;
  metadataCanonicalJson: string;
  createdAtIso: string;
}

export function computeAuditChainHash(hmacKeyHex: string, entry: AuditChainEntryInput): string {
  const key = parseHexKey32(hmacKeyHex, 'CONVOCATION_AUDIT_HMAC_HEX');
  const canonical = [
    entry.tenantId,
    String(entry.sequenceNo),
    entry.prevHash,
    entry.actorUserId ?? 'PUBLIC_OR_SYSTEM',
    entry.departmentCode ?? 'ORG_WIDE',
    entry.action,
    entry.targetType,
    entry.targetId,
    entry.metadataCanonicalJson,
    entry.createdAtIso
  ].join('|');
  return createHmac('sha256', key).update(canonical, 'utf8').digest('hex');
}

export function verifyAuditChain(
  hmacKeyHex: string,
  entries: ReadonlyArray<AuditChainEntryInput & { entryHash: string }>
): { valid: boolean; brokenAtSequence?: number } {
  let expectedPrev = 'GENESIS';
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (e.sequenceNo !== i + 1 || e.prevHash !== expectedPrev) {
      return { valid: false, brokenAtSequence: e.sequenceNo };
    }
    const recomputed = computeAuditChainHash(hmacKeyHex, e);
    if (
      recomputed.length !== e.entryHash.length ||
      !timingSafeEqual(Buffer.from(recomputed, 'hex'), Buffer.from(e.entryHash, 'hex'))
    ) {
      return { valid: false, brokenAtSequence: e.sequenceNo };
    }
    expectedPrev = e.entryHash;
  }
  return { valid: true };
}
