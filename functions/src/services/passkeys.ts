/**
 * Servicio de Llaves de acceso (Passkeys / FIDO2 / WebAuthn).
 *
 * Compatible con navegadores Web (`@simplewebauthn/browser`) y con Android
 * Credential Manager (`android:apk-key-hash:<base64url(sha256)>`).
 *
 * Invariantes de seguridad:
 *  - Los challenges son aleatorios, viven en `passkeyChallenges/{id}` con TTL de
 *    5 minutos y se eliminan atómicamente en una transacción antes de verificar
 *    la firma (un solo uso, inmunes a replay y carreras).
 *  - El contador anti-clonación se valida dentro de la verificación WebAuthn y
 *    se re-valida atómicamente en transacción al actualizar `userPasskeys/{id}`
 *    (los passkeys sincronizados con `counter === 0` se permiten conforme a WebAuthn).
 *  - `listUserPasskeys` jamás expone `publicKey`.
 *  - `deleteUserPasskey` verifica pertenencia estricta al `uid` autenticado.
 *  - En login, usuarios deshabilitados en Firebase Auth o baneados en Firestore
 *    son rechazados antes de emitir `createCustomToken(uid)`.
 */
import { randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
  type VerifiedAuthenticationResponse,
  type VerifiedRegistrationResponse,
} from '@simplewebauthn/server';
import { passkeyExpectedOrigins, passkeyRpId, passkeyRpName } from '../config/env';
import {
  auth,
  db,
  now,
  passkeyChallenges,
  Timestamp,
  userPasskeys,
  users,
} from '../config/firebase';
import {
  failedPrecondition,
  forbidden,
  invalidArgument,
  notFound,
  unauthenticated,
} from '../lib/errors';
import { log } from '../lib/logger';
import * as audit from './audit';

export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60_000;
const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{8,1024}$/;
const ALLOWED_TRANSPORTS = new Set([
  'ble',
  'cable',
  'hybrid',
  'internal',
  'nfc',
  'smart-card',
  'usb',
]);

export type PasskeyChallengeType = 'register' | 'authenticate';

export interface StoredPasskey {
  uid: string;
  credentialId: string;
  publicKey: string; // base64url
  counter: number;
  transports: string[];
  deviceType: string;
  backedUp: boolean;
  label: string;
  createdAt: Timestamp | FirebaseFirestore.FieldValue | unknown;
  lastUsedAt: Timestamp | FirebaseFirestore.FieldValue | unknown | null;
}

export interface PublicPasskeyItem {
  id: string;
  label: string;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
  createdAt: unknown;
  lastUsedAt: unknown | null;
}

export interface PasskeyChallengeRecord {
  challenge: string;
  type: PasskeyChallengeType;
  uid?: string | null;
  expiresAt: Timestamp | { toMillis(): number } | number;
  used: boolean;
}

export interface PasskeyStore {
  saveChallenge(id: string, record: PasskeyChallengeRecord): Promise<void>;
  consumeChallenge(
    id: string,
    expectedType: PasskeyChallengeType,
    expectedUid?: string
  ): Promise<PasskeyChallengeRecord>;
  listByUid(uid: string): Promise<StoredPasskey[]>;
  getByCredentialId(credentialId: string): Promise<StoredPasskey | null>;
  saveCredential(record: StoredPasskey): Promise<void>;
  updateCounterAndLastUsed(
    credentialId: string,
    expectedUid: string,
    newCounter: number,
    deviceType: string,
    backedUp: boolean
  ): Promise<void>;
  deleteCredential(credentialId: string, uid: string): Promise<StoredPasskey>;
  findUidByEmail(email: string): Promise<string | null>;
  isUserBanned(uid: string): Promise<boolean>;
}

export interface PasskeyAuthAdapter {
  getUser(uid: string): Promise<{ uid: string; disabled?: boolean; email?: string | null }>;
  createCustomToken(uid: string): Promise<string>;
}

export interface PasskeyVerifierAdapter {
  generateRegistration: typeof generateRegistrationOptions;
  verifyRegistration: typeof verifyRegistrationResponse;
  generateAuthentication: typeof generateAuthenticationOptions;
  verifyAuthentication: typeof verifyAuthenticationResponse;
}

export interface PasskeyDeps {
  store: PasskeyStore;
  auth: PasskeyAuthAdapter;
  verifier: PasskeyVerifierAdapter;
  getRpId: () => string;
  getRpName: () => string;
  getExpectedOrigins: () => string[];
  nowMs: () => number;
  auditRecord: typeof audit.record;
}

function toMillis(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    return (value as { toMillis(): number }).toMillis();
  }
  if (value instanceof Date) return value.getTime();
  return 0;
}

export function sanitizeCredentialId(raw: string): string {
  const clean = raw.trim();
  if (!CREDENTIAL_ID_RE.test(clean)) {
    throw invalidArgument('Identificador de llave de acceso inválido.');
  }
  return clean;
}

export function sanitizeTransports(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase();
    if (ALLOWED_TRANSPORTS.has(clean)) out.add(clean);
    if (out.size >= 10) break;
  }
  return Array.from(out);
}

export function derivePasskeyLabel(rawLabel?: string | null, userAgent?: string | null): string {
  const clean = (rawLabel ?? '').trim().replace(/\s+/g, ' ');
  if (clean) return clean.slice(0, 60);

  const ua = (userAgent ?? '').trim();
  if (/android/i.test(ua)) {
    if (/chrome/i.test(ua)) return 'Chrome en Android';
    return 'Dispositivo Android';
  }
  if (/iphone/i.test(ua)) return 'iPhone (Face ID / Touch ID)';
  if (/ipad/i.test(ua)) return 'iPad (Face ID / Touch ID)';
  if (/mac os x|macintosh/i.test(ua)) {
    return /safari/i.test(ua) && !/chrome/i.test(ua) ? 'Safari en Mac' : 'Mac';
  }
  if (/windows/i.test(ua)) return 'Windows Hello';
  if (/linux/i.test(ua)) return 'Dispositivo Linux';
  return 'Llave de acceso';
}

export function toPublicPasskey(record: StoredPasskey): PublicPasskeyItem {
  return {
    id: record.credentialId,
    label: record.label || 'Llave de acceso',
    deviceType: record.deviceType || 'multiDevice',
    backedUp: record.backedUp === true,
    transports: Array.isArray(record.transports) ? record.transports : [],
    createdAt: record.createdAt ?? null,
    lastUsedAt: record.lastUsedAt ?? null,
  };
}

export function isCounterValid(storedCounter: number, newCounter: number): boolean {
  if (storedCounter === 0 && newCounter === 0) return true;
  if (storedCounter > 0 && newCounter <= storedCounter) return false;
  return newCounter >= 0;
}

export function isOriginAllowed(origin: string, allowedOrigins: string[]): boolean {
  const clean = origin.trim();
  if (!clean) return false;
  return allowedOrigins.includes(clean);
}

function createChallengeId(): string {
  return randomBytes(24).toString('base64url');
}

function uint8ToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function base64UrlToUint8(value: string): Uint8Array<ArrayBuffer> {
  const buf = Buffer.from(value, 'base64url');
  const out = new Uint8Array(new ArrayBuffer(buf.length));
  out.set(buf);
  return out;
}

const firestorePasskeyStore: PasskeyStore = {
  async saveChallenge(id, record) {
    await passkeyChallenges().doc(id).set(record);
  },

  async consumeChallenge(id, expectedType, expectedUid) {
    const ref = passkeyChallenges().doc(id);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw failedPrecondition('El reto de verificación expiró o ya fue usado. Intenta de nuevo.');
      }
      const data = snap.data() as PasskeyChallengeRecord;
      // Borrar siempre en la misma transacción para impedir reuso/replay.
      tx.delete(ref);

      if (data.used === true) {
        throw failedPrecondition('Este reto de verificación ya fue utilizado.');
      }
      if (data.type !== expectedType) {
        throw invalidArgument('Tipo de reto de verificación inválido.');
      }
      if (expectedUid && data.uid !== expectedUid) {
        throw forbidden('El reto de verificación no pertenece a esta cuenta.');
      }
      if (toMillis(data.expiresAt) <= Date.now()) {
        throw failedPrecondition('El reto de verificación expiró. Vuelve a intentarlo.');
      }
      return data;
    });
  },

  async listByUid(uid) {
    const snap = await userPasskeys().where('uid', '==', uid).get();
    return snap.docs.map((doc) => doc.data() as StoredPasskey);
  },

  async getByCredentialId(credentialId) {
    const snap = await userPasskeys().doc(credentialId).get();
    if (!snap.exists) return null;
    return snap.data() as StoredPasskey;
  },

  async saveCredential(record) {
    await userPasskeys().doc(record.credentialId).set(record);
  },

  async updateCounterAndLastUsed(credentialId, expectedUid, newCounter, deviceType, backedUp) {
    const ref = userPasskeys().doc(credentialId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw unauthenticated('La llave de acceso ya no está registrada.');
      }
      const current = snap.data() as StoredPasskey;
      if (current.uid !== expectedUid) {
        throw unauthenticated('La llave de acceso no coincide con la cuenta.');
      }
      const storedCounter = Number(current.counter ?? 0);
      if (!isCounterValid(storedCounter, newCounter)) {
        throw unauthenticated('Posible clonación o reuso detectado en la llave de acceso.');
      }
      tx.update(ref, {
        counter: newCounter,
        deviceType,
        backedUp,
        lastUsedAt: now(),
      });
    });
  },

  async deleteCredential(credentialId, uid) {
    const ref = userPasskeys().doc(credentialId);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw notFound('No encontramos esa llave de acceso.');
      }
      const data = snap.data() as StoredPasskey;
      if (data.uid !== uid) {
        throw forbidden('No tienes permiso para eliminar esta llave de acceso.');
      }
      tx.delete(ref);
      return data;
    });
  },

  async findUidByEmail(email) {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return null;
    try {
      const userRecord = await auth.getUserByEmail(normalized);
      return userRecord.disabled === true ? null : userRecord.uid;
    } catch {
      return null;
    }
  },

  async isUserBanned(uid) {
    const snap = await users().doc(uid).get();
    return snap.exists && snap.data()?.banned === true;
  },
};

export const defaultPasskeyDeps: PasskeyDeps = {
  store: firestorePasskeyStore,
  auth: {
    getUser: (uid) => auth.getUser(uid),
    createCustomToken: (uid) => auth.createCustomToken(uid),
  },
  verifier: {
    generateRegistration: generateRegistrationOptions,
    verifyRegistration: verifyRegistrationResponse,
    generateAuthentication: generateAuthenticationOptions,
    verifyAuthentication: verifyAuthenticationResponse,
  },
  getRpId: passkeyRpId,
  getRpName: passkeyRpName,
  getExpectedOrigins: passkeyExpectedOrigins,
  nowMs: () => Date.now(),
  auditRecord: audit.record,
};

export async function createRegistrationOptions(
  input: {
    uid: string;
    email?: string | null;
    displayName?: string | null;
  },
  deps: PasskeyDeps = defaultPasskeyDeps
) {
  const existing = await deps.store.listByUid(input.uid);
  const userName = (input.email ?? '').trim() || input.uid;
  const userDisplayName = (input.displayName ?? '').trim() || userName;
  const userIdBytes = new Uint8Array(Buffer.from(input.uid, 'utf8'));

  const options = await deps.verifier.generateRegistration({
    rpName: deps.getRpName(),
    rpID: deps.getRpId(),
    userID: userIdBytes,
    userName,
    userDisplayName,
    attestationType: 'none',
    timeout: 60_000,
    excludeCredentials: existing.map((item) => ({
      id: item.credentialId,
      ...(item.transports.length > 0 ? { transports: item.transports } : {}),
    })),
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
  });

  const challengeId = createChallengeId();
  await deps.store.saveChallenge(challengeId, {
    challenge: options.challenge,
    type: 'register',
    uid: input.uid,
    expiresAt: Timestamp.fromMillis(deps.nowMs() + PASSKEY_CHALLENGE_TTL_MS),
    used: false,
  });

  return { challengeId, options };
}

export async function verifyAndSaveRegistration(
  input: {
    uid: string;
    email?: string | null;
    challengeId: string;
    response: RegistrationResponseJSON;
    label?: string | null;
    userAgent?: string | null;
    ip?: string | null;
  },
  deps: PasskeyDeps = defaultPasskeyDeps
): Promise<PublicPasskeyItem> {
  const challengeDoc = await deps.store.consumeChallenge(input.challengeId, 'register', input.uid);

  const expectedOrigins = deps.getExpectedOrigins();
  const rpID = deps.getRpId();

  let verification: VerifiedRegistrationResponse;
  try {
    verification = await deps.verifier.verifyRegistration({
      response: input.response,
      expectedChallenge: challengeDoc.challenge,
      expectedOrigin: expectedOrigins,
      expectedRPID: rpID,
      requireUserVerification: false,
    });
  } catch (error) {
    log.warn('Fallo verificando registro WebAuthn', {
      uid: input.uid,
      error: error instanceof Error ? error.message : String(error),
    });
    throw invalidArgument('No pudimos validar la llave de acceso. Intenta nuevamente.');
  }

  if (!verification.verified || !verification.registrationInfo) {
    throw invalidArgument('La llave de acceso no superó la verificación de seguridad.');
  }

  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  const credentialId = sanitizeCredentialId(credential.id);
  const existing = await deps.store.getByCredentialId(credentialId);
  if (existing) {
    throw failedPrecondition('Esta llave de acceso ya está registrada.');
  }

  const transports = sanitizeTransports(credential.transports ?? input.response.response?.transports);
  const label = derivePasskeyLabel(input.label, input.userAgent);
  const record: StoredPasskey = {
    uid: input.uid,
    credentialId,
    publicKey: uint8ToBase64Url(credential.publicKey),
    counter: Number(credential.counter ?? 0),
    transports,
    deviceType: credentialDeviceType,
    backedUp: credentialBackedUp === true,
    label,
    createdAt: Timestamp.fromMillis(deps.nowMs()),
    lastUsedAt: null,
  };

  await deps.store.saveCredential(record);

  await deps.auditRecord({
    action: audit.ACTIONS.PASSKEY_REGISTERED,
    actorUid: input.uid,
    actorEmail: input.email ?? null,
    targetType: 'passkey',
    targetId: credentialId,
    summary: `Llave de acceso registrada (${label})`,
    data: { deviceType: record.deviceType, backedUp: record.backedUp },
    ip: input.ip ?? null,
  });

  return toPublicPasskey(record);
}

export async function listUserPasskeys(
  uid: string,
  deps: PasskeyDeps = defaultPasskeyDeps
): Promise<PublicPasskeyItem[]> {
  const items = await deps.store.listByUid(uid);
  return items
    .map(toPublicPasskey)
    .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
}

export async function deleteUserPasskey(
  input: {
    uid: string;
    email?: string | null;
    credentialId: string;
    ip?: string | null;
  },
  deps: PasskeyDeps = defaultPasskeyDeps
): Promise<{ deleted: true; id: string }> {
  const cleanId = sanitizeCredentialId(input.credentialId);
  const removed = await deps.store.deleteCredential(cleanId, input.uid);

  await deps.auditRecord({
    action: audit.ACTIONS.PASSKEY_DELETED,
    actorUid: input.uid,
    actorEmail: input.email ?? null,
    targetType: 'passkey',
    targetId: cleanId,
    summary: `Llave de acceso eliminada (${removed.label || cleanId})`,
    ip: input.ip ?? null,
  });

  return { deleted: true, id: cleanId };
}

export async function createLoginOptions(
  input: { email?: string | null },
  deps: PasskeyDeps = defaultPasskeyDeps
) {
  let allowCredentials: { id: string; transports?: string[] }[] | undefined;
  const email = (input.email ?? '').trim().toLowerCase();

  if (email) {
    const uid = await deps.store.findUidByEmail(email);
    if (uid) {
      const creds = await deps.store.listByUid(uid);
      if (creds.length > 0) {
        allowCredentials = creds.map((item) => ({
          id: item.credentialId,
          ...(item.transports.length > 0 ? { transports: item.transports } : {}),
        }));
      }
    }
  }

  const options = await deps.verifier.generateAuthentication({
    rpID: deps.getRpId(),
    timeout: 60_000,
    userVerification: 'preferred',
    ...(allowCredentials ? { allowCredentials } : {}),
  });

  const challengeId = createChallengeId();
  await deps.store.saveChallenge(challengeId, {
    challenge: options.challenge,
    type: 'authenticate',
    uid: null,
    expiresAt: Timestamp.fromMillis(deps.nowMs() + PASSKEY_CHALLENGE_TTL_MS),
    used: false,
  });

  return { challengeId, options };
}

export async function verifyLoginAndMintToken(
  input: {
    challengeId: string;
    response: AuthenticationResponseJSON;
    ip?: string | null;
  },
  deps: PasskeyDeps = defaultPasskeyDeps
): Promise<{ customToken: string }> {
  const challengeDoc = await deps.store.consumeChallenge(input.challengeId, 'authenticate');
  const credentialId = sanitizeCredentialId(input.response.id || '');
  const stored = await deps.store.getByCredentialId(credentialId);

  if (!stored) {
    throw unauthenticated('No encontramos esa llave de acceso registrada.');
  }

  let verification: VerifiedAuthenticationResponse;
  try {
    verification = await deps.verifier.verifyAuthentication({
      response: input.response,
      expectedChallenge: challengeDoc.challenge,
      expectedOrigin: deps.getExpectedOrigins(),
      expectedRPID: deps.getRpId(),
      requireUserVerification: false,
      credential: {
        id: stored.credentialId,
        publicKey: base64UrlToUint8(stored.publicKey),
        counter: Number(stored.counter ?? 0),
        transports: stored.transports,
      },
    });
  } catch (error) {
    log.warn('Fallo verificando login WebAuthn', {
      credentialId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw unauthenticated('No pudimos validar tu llave de acceso.');
  }

  if (!verification.verified || !verification.authenticationInfo) {
    throw unauthenticated('No pudimos validar tu llave de acceso.');
  }

  const { newCounter, credentialDeviceType, credentialBackedUp } = verification.authenticationInfo;
  if (!isCounterValid(Number(stored.counter ?? 0), newCounter)) {
    throw unauthenticated('Posible clonación o reuso detectado en la llave de acceso.');
  }

  // Re-valida el contador atómicamente en transacción contra carreras concurrentes.
  await deps.store.updateCounterAndLastUsed(
    stored.credentialId,
    stored.uid,
    newCounter,
    credentialDeviceType,
    credentialBackedUp === true
  );

  let authUser: { uid: string; disabled?: boolean; email?: string | null };
  try {
    authUser = await deps.auth.getUser(stored.uid);
  } catch {
    throw unauthenticated('Esta cuenta no está disponible.');
  }
  if (authUser.disabled === true) {
    throw unauthenticated('Esta cuenta está deshabilitada. Contacta al soporte.');
  }
  if (await deps.store.isUserBanned(stored.uid)) {
    throw unauthenticated('Esta cuenta está suspendida. Contacta al soporte.');
  }

  const customToken = await deps.auth.createCustomToken(stored.uid);

  await deps.auditRecord({
    action: audit.ACTIONS.PASSKEY_LOGIN,
    actorUid: stored.uid,
    actorEmail: authUser.email ?? null,
    targetType: 'passkey',
    targetId: stored.credentialId,
    summary: `Inicio de sesión con llave de acceso (${stored.label || 'dispositivo'})`,
    ip: input.ip ?? null,
  });

  return { customToken };
}
