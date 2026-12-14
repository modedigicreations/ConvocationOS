import {
  QrBadgeClaimsSchema,
  type OfflineMutation,
  type QrBadgeClaims
} from '@convocationos/contracts';

const DB_NAME = 'convocationos_offline_vault_v1';
const DB_VERSION = 1;
const KEY_STORE = 'crypto_keys';
const OUTBOX_STORE = 'encrypted_outbox';
const MANIFEST_STORE = 'event_manifests';
const LOCAL_KEY_ID = 'device_outbox_aes_gcm_v1';

export interface OfflineFieldManifest {
  eventId: string;
  eventName: string;
  badgePublicKeySpkiBase64: string;
  blockedBadgeIds: string[];
  sessions: Array<{
    id: string;
    title: string;
    dayNumber: number;
    period: string;
    venueId: string;
  }>;
  venues: Array<{
    id: string;
    name: string;
    code: string;
    category: string;
  }>;
  welfareInventory: Array<{
    id: string;
    skuCode: string;
    itemName: string;
    remainingQuantity: number;
  }>;
  manifestGeneratedAt: string;
}

interface EncryptedOutboxRecord {
  clientMutationId: string;
  eventId: string;
  ivBase64: string;
  ciphertextBase64: string;
  createdAtIso: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function base64UrlToBytes(b64Url: string): Uint8Array {
  const padded = b64Url.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return base64ToBytes(padded + '='.repeat(padLen));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KEY_STORE)) {
        db.createObjectStore(KEY_STORE);
      }
      if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
        const store = db.createObjectStore(OUTBOX_STORE, { keyPath: 'clientMutationId' });
        store.createIndex('by_event', 'eventId', { unique: false });
      }
      if (!db.objectStoreNames.contains(MANIFEST_STORE)) {
        db.createObjectStore(MANIFEST_STORE, { keyPath: 'eventId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB offline vault'));
  });
}

async function getOrCreateNonExtractableAesKey(db: IDBDatabase): Promise<CryptoKey> {
  const existing = await new Promise<CryptoKey | undefined>((resolve, reject) => {
    const tx = db.transaction(KEY_STORE, 'readonly');
    const getReq = tx.objectStore(KEY_STORE).get(LOCAL_KEY_ID);
    getReq.onsuccess = () => resolve(getReq.result as CryptoKey | undefined);
    getReq.onerror = () => reject(getReq.error);
  });
  if (existing) {
    return existing;
  }
  // Standard W3C Web Crypto AES-GCM 256-bit non-extractable key
  const generated = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(KEY_STORE, 'readwrite');
    tx.objectStore(KEY_STORE).put(generated, LOCAL_KEY_ID);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return generated;
}

export async function saveOfflineManifest(manifest: OfflineFieldManifest): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openVaultDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(MANIFEST_STORE, 'readwrite');
      tx.objectStore(MANIFEST_STORE).put(manifest);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function loadOfflineManifest(eventId: string): Promise<OfflineFieldManifest | null> {
  if (typeof indexedDB === 'undefined') return null;
  const db = await openVaultDb();
  try {
    return await new Promise<OfflineFieldManifest | null>((resolve, reject) => {
      const tx = db.transaction(MANIFEST_STORE, 'readonly');
      const req = tx.objectStore(MANIFEST_STORE).get(eventId);
      req.onsuccess = () => resolve((req.result as OfflineFieldManifest | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export async function enqueueEncryptedOfflineMutation(
  eventId: string,
  mutation: OfflineMutation
): Promise<void> {
  const db = await openVaultDb();
  try {
    const key = await getOrCreateNonExtractableAesKey(db);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(JSON.stringify(mutation));
    const aad = new TextEncoder().encode(`outbox:${eventId}:${mutation.clientMutationId}`);
    const encryptedBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      key,
      toArrayBuffer(encoded)
    );
    const record: EncryptedOutboxRecord = {
      clientMutationId: mutation.clientMutationId,
      eventId,
      ivBase64: bytesToBase64(iv),
      ciphertextBase64: bytesToBase64(new Uint8Array(encryptedBuf)),
      createdAtIso: new Date().toISOString()
    };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OUTBOX_STORE, 'readwrite');
      tx.objectStore(OUTBOX_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function readDecryptedOfflineOutbox(eventId: string): Promise<OfflineMutation[]> {
  if (typeof indexedDB === 'undefined') return [];
  const db = await openVaultDb();
  try {
    const key = await getOrCreateNonExtractableAesKey(db);
    const records = await new Promise<EncryptedOutboxRecord[]>((resolve, reject) => {
      const tx = db.transaction(OUTBOX_STORE, 'readonly');
      const idx = tx.objectStore(OUTBOX_STORE).index('by_event');
      const req = idx.getAll(eventId);
      req.onsuccess = () => resolve((req.result as EncryptedOutboxRecord[]) ?? []);
      req.onerror = () => reject(req.error);
    });

    const out: OfflineMutation[] = [];
    for (const rec of records.sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso))) {
      const iv = base64ToBytes(rec.ivBase64);
      const cipher = base64ToBytes(rec.ciphertextBase64);
      const aad = new TextEncoder().encode(`outbox:${rec.eventId}:${rec.clientMutationId}`);
      const plainBuf = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
        key,
        toArrayBuffer(cipher)
      );
      out.push(JSON.parse(new TextDecoder().decode(plainBuf)) as OfflineMutation);
    }
    return out;
  } finally {
    db.close();
  }
}

export async function removeSyncedMutationsFromOutbox(mutationIds: string[]): Promise<void> {
  if (typeof indexedDB === 'undefined' || mutationIds.length === 0) return;
  const db = await openVaultDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OUTBOX_STORE, 'readwrite');
      const store = tx.objectStore(OUTBOX_STORE);
      for (const id of mutationIds) {
        store.delete(id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function clearOfflineVault(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

export type OfflineQrVerifyOutcome =
  | {
      valid: true;
      claims: QrBadgeClaims;
      verifiedCryptographically: boolean;
    }
  | {
      valid: false;
      reason: string;
    };

/**
 * Verifies an Ed25519-signed CV1 QR badge 100% offline using only the Event's
 * public SPKI key cached in the field manifest (zero secret material on device).
 */
export async function verifyQrBadgeOffline(
  qrToken: string,
  manifest: OfflineFieldManifest
): Promise<OfflineQrVerifyOutcome> {
  const parts = qrToken.trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'CV1' || !parts[1] || !parts[2]) {
    return { valid: false, reason: 'Malformed QR badge format (expected CV1.<payload>.<sig>)' };
  }

  let claims: QrBadgeClaims;
  let spkiBytes: Uint8Array;
  let sigBytes: Uint8Array;
  try {
    const decodedJson = new TextDecoder().decode(base64UrlToBytes(parts[1]));
    const parsed = QrBadgeClaimsSchema.safeParse(JSON.parse(decodedJson));
    if (!parsed.success) {
      return { valid: false, reason: 'Invalid QR badge claims schema' };
    }
    claims = parsed.data;
    spkiBytes = base64ToBytes(manifest.badgePublicKeySpkiBase64);
    sigBytes = base64UrlToBytes(parts[2]);
  } catch {
    return { valid: false, reason: 'Corrupted QR badge payload or signature encoding' };
  }

  if (sigBytes.byteLength !== 64) {
    return { valid: false, reason: 'Invalid Ed25519 signature length' };
  }
  if (claims.eid !== manifest.eventId) {
    return { valid: false, reason: 'QR badge was issued for a different convention' };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec > claims.exp) {
    return { valid: false, reason: 'QR badge has expired' };
  }
  if (manifest.blockedBadgeIds.includes(claims.bid)) {
    return {
      valid: false,
      reason: 'Badge is REVOKED or awaiting Protocol VIP accreditation approval'
    };
  }

  try {
    const pubKey = await crypto.subtle.importKey(
      'spki',
      toArrayBuffer(spkiBytes),
      { name: 'Ed25519' },
      false,
      ['verify']
    );
    const payloadAscii = new TextEncoder().encode(parts[1]);
    const ok = await crypto.subtle.verify(
      { name: 'Ed25519' },
      pubKey,
      toArrayBuffer(sigBytes),
      toArrayBuffer(payloadAscii)
    );
    if (!ok) {
      return {
        valid: false,
        reason: 'Ed25519 cryptographic signature verification FAILED (forged badge)'
      };
    }
    return { valid: true, claims, verifiedCryptographically: true };
  } catch {
    return {
      valid: false,
      reason: 'Ed25519 cryptographic verification unavailable or rejected by Web Crypto'
    };
  }
}
