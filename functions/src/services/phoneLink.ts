/**
 * Vinculación inversa de teléfono por WhatsApp.
 *
 * Flujo:
 *  1. El cliente autenticado llama a `POST /api/me/phone/link/start`, recibe
 *     `{ challengeId, code, expiresAt, waUrl }` (`VINC-XXXXXX`).
 *  2. El cliente envía ese código por WhatsApp al número oficial de RefillBot.
 *  3. RefillBot (SIN conectarse a Firebase) reenvía `{ code, phone }` a
 *     `POST /api/webhooks/whatsapp-link` firmado con `X-Bot-Link-Secret`.
 *  4. El backend verifica el secreto en tiempo constante, normaliza el teléfono
 *     (rechazando `@lid`), y en una transacción atómica reclama `phoneLocks`,
 *     actualiza `users/{uid}` con `phoneVerified: true` y marca el reto.
 *  5. La web hace polling a `GET /api/me/phone/link/status/:challengeId`.
 */
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import {
  db,
  now,
  phoneLinkChallenges,
  phoneLinkCodes,
  phoneLocks,
  Timestamp,
  users,
} from '../config/firebase';
import { whatsappLinkWebhookSecret } from '../config/env';
import { AppError, notFound } from '../lib/errors';
import { log } from '../lib/logger';
import { getPhoneLookupVariants, isLidIdentifier, normalizePhone, normalizeWhatsappPhoneE164 } from '../lib/phone';
import { getConfig } from './settings';
import { normalizeWhatsappNumber } from './whatsapp';
import { claimGuestWhatsappOrdersForUser, maskPhoneForLog } from './whatsappOrderClaim';
import type { PhoneLinkStatus } from '../types/models';

export const PHONE_LINK_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PHONE_LINK_CODE_PREFIX = 'VINC-';
export const PHONE_LINK_CODE_LENGTH = 6;
export const PHONE_LINK_TTL_MS = 5 * 60_000;
export const PHONE_LINK_CODE_REGEX = /^VINC-[A-Z0-9]{6}$/i;

export interface StartPhoneLinkResult {
  challengeId: string;
  code: string;
  expiresAt: string;
  waUrl: string;
}

export interface PhoneLinkStatusResult {
  status: PhoneLinkStatus;
  phone: string | null;
  reason: string | null;
}

export interface PhoneLinkWebhookResult {
  ok: boolean;
  status: 'verified' | 'conflict' | 'expired';
  phone?: string;
}

function getChallengesCol() {
  if (typeof phoneLinkChallenges === 'function') return phoneLinkChallenges();
  return db.collection('phoneLinkChallenges');
}

function getCodesCol() {
  if (typeof phoneLinkCodes === 'function') return phoneLinkCodes();
  return db.collection('phoneLinkCodes');
}

function getLocksCol() {
  if (typeof phoneLocks === 'function') return phoneLocks();
  return db.collection('phoneLocks');
}

function requireWebhookSecret(): string {
  const secret = whatsappLinkWebhookSecret();
  if (!secret) {
    throw new AppError(
      'maintenance',
      'La vinculación por WhatsApp no está configurada temporalmente.'
    );
  }
  return secret;
}

/** Comparación en tiempo constante sobre digest SHA-256 para evitar filtrar longitud o prefijo. */
export function constantTimeSecretEquals(expected: string, received: string): boolean {
  const keyA = createHash('sha256').update(expected, 'utf8').digest();
  const keyB = createHash('sha256').update(received, 'utf8').digest();
  return timingSafeEqual(keyA, keyB);
}

/** Valida el header `X-Bot-Link-Secret` de forma fail-closed. */
export function verifyWhatsappLinkSecret(
  headerValue: string | string[] | undefined
): { ok: true; secret: string } | { ok: false; status: 401 | 503; reason: string } {
  const expected = whatsappLinkWebhookSecret();
  if (!expected) {
    return { ok: false, status: 503, reason: 'webhook_not_configured' };
  }
  const receivedRaw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  const received = typeof receivedRaw === 'string' ? receivedRaw.trim() : '';
  if (!received || !constantTimeSecretEquals(expected, received)) {
    return { ok: false, status: 401, reason: 'unauthorized' };
  }
  return { ok: true, secret: expected };
}

export function normalizeLinkCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  return PHONE_LINK_CODE_REGEX.test(trimmed) ? trimmed : null;
}

export function generateLinkCode(): string {
  let suffix = '';
  for (let i = 0; i < PHONE_LINK_CODE_LENGTH; i += 1) {
    suffix += PHONE_LINK_ALPHABET[randomInt(0, PHONE_LINK_ALPHABET.length)];
  }
  return `${PHONE_LINK_CODE_PREFIX}${suffix}`;
}

export function hashLinkCode(code: string, secret: string): string {
  return createHmac('sha256', secret).update(code.trim().toUpperCase(), 'utf8').digest('hex');
}

function toMillis(value: unknown): number {
  if (!value) return 0;
  if (value instanceof Timestamp) return value.toMillis();
  if (typeof value === 'object' && value !== null) {
    const maybe = value as { toMillis?: () => number; seconds?: number; _seconds?: number };
    if (typeof maybe.toMillis === 'function') return maybe.toMillis();
    if (typeof maybe.seconds === 'number') return maybe.seconds * 1000;
    if (typeof maybe._seconds === 'number') return maybe._seconds * 1000;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (typeof value === 'number') return value;
  return 0;
}

/**
 * Crea un reto de vinculación inversa para el usuario autenticado, invalidando
 * cualquier reto `pending` anterior del mismo `uid`.
 */
export async function startPhoneLinkChallenge(uid: string): Promise<StartPhoneLinkResult> {
  const secret = requireWebhookSecret();
  const config = await getConfig();
  const botDigits = normalizeWhatsappNumber(config.whatsapp?.supportNumber ?? '');
  if (!botDigits || !/^[1-9]\d{7,14}$/.test(botDigits)) {
    throw new AppError(
      'maintenance',
      'El número oficial de WhatsApp de la tienda no está configurado.'
    );
  }

  const challengesCol = getChallengesCol();
  const codesCol = getCodesCol();

  // Invalida retos pendientes previos y limpia su índice temporal de código.
  const prevPending = await challengesCol
    .where('uid', '==', uid)
    .where('status', '==', 'pending')
    .get();

  const timestamp = now();
  const expiresAtMs = Date.now() + PHONE_LINK_TTL_MS;
  const expiresAt = Timestamp.fromMillis(expiresAtMs);

  let challengeId = '';
  let code = '';
  let codeHash = '';

  // Reintenta en el caso extremadamente improbable de colisión de código.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidateCode = generateLinkCode();
    const candidateHash = hashLinkCode(candidateCode, secret);
    const existingCode = await codesCol.doc(candidateHash).get();
    if (!existingCode.exists) {
      code = candidateCode;
      codeHash = candidateHash;
      challengeId = randomBytes(16).toString('hex');
      break;
    }
  }

  if (!challengeId || !code || !codeHash) {
    throw new AppError('internal', 'No pudimos generar un código único. Intenta nuevamente.');
  }

  const batch = db.batch();
  for (const doc of prevPending.docs) {
    const prevData = doc.data() as { codeHash?: string } | undefined;
    batch.set(
      doc.ref,
      {
        status: 'expired',
        reason: 'superseded',
        updatedAt: timestamp,
      },
      { merge: true }
    );
    if (prevData?.codeHash) {
      batch.delete(codesCol.doc(prevData.codeHash));
    }
  }

  batch.set(challengesCol.doc(challengeId), {
    uid,
    codeHash,
    status: 'pending',
    createdAt: timestamp,
    expiresAt,
    linkedPhone: null,
    reason: null,
  });

  batch.set(codesCol.doc(codeHash), {
    challengeId,
    expiresAt,
  });

  await batch.commit();

  const waUrl = `https://wa.me/${botDigits}?text=${encodeURIComponent(code)}`;
  return {
    challengeId,
    code,
    expiresAt: new Date(expiresAtMs).toISOString(),
    waUrl,
  };
}

/**
 * Consulta el estado de un reto verificando estrictamente que pertenezca a `uid`.
 */
export async function getPhoneLinkStatus(
  uid: string,
  challengeId: string
): Promise<PhoneLinkStatusResult> {
  if (!/^[0-9a-f]{32,64}$/i.test(challengeId)) {
    throw notFound('Reto de vinculación no encontrado.');
  }
  const snap = await getChallengesCol().doc(challengeId).get();
  if (!snap.exists) {
    throw notFound('Reto de vinculación no encontrado.');
  }
  const data = snap.data() as {
    uid?: string;
    status?: PhoneLinkStatus;
    expiresAt?: unknown;
    linkedPhone?: string | null;
    reason?: string | null;
  };
  if (data.uid !== uid) {
    throw notFound('Reto de vinculación no encontrado.');
  }

  const currentStatus: PhoneLinkStatus = data.status ?? 'expired';
  if (currentStatus === 'pending' && toMillis(data.expiresAt) <= Date.now()) {
    return {
      status: 'expired',
      phone: null,
      reason: 'expired',
    };
  }

  return {
    status: currentStatus,
    phone: data.linkedPhone ?? null,
    reason: data.reason ?? null,
  };
}

/**
 * Normaliza y valida un teléfono enviado por RefillBot. Rechaza explícitamente
 * `@lid`, grupos, broadcasts y cualquier valor que no sea un E.164 real.
 */
export function normalizeVerifiedWhatsappPhone(rawPhone: unknown): string | null {
  if (typeof rawPhone !== 'string') return null;
  const trimmed = rawPhone.trim();
  if (!trimmed || isLidIdentifier(trimmed)) return null;
  const e164 = normalizeWhatsappPhoneE164(trimmed);
  if (!e164 || !/^\+[1-9]\d{7,14}$/.test(e164)) return null;
  return e164;
}

/**
 * Procesa `{ code, phone }` desde el webhook firmado de RefillBot en una
 * transacción atómica. Nunca revela información sensible de otras cuentas.
 */
export async function consumePhoneLinkWebhook(input: {
  rawCode: unknown;
  rawPhone: unknown;
  secret: string;
}): Promise<PhoneLinkWebhookResult> {
  const code = normalizeLinkCode(input.rawCode);
  const normalizedPhone = normalizeVerifiedWhatsappPhone(input.rawPhone);
  if (!code || !normalizedPhone) {
    return { ok: false, status: 'expired' };
  }

  const codeHash = hashLinkCode(code, input.secret);
  const codesCol = getCodesCol();
  const challengesCol = getChallengesCol();
  const locksCol = getLocksCol();
  const codeRef = codesCol.doc(codeHash);

  // Lectura preliminar para chequear posibles cuentas legacy sin `phoneLocks`.
  const preCodeSnap = await codeRef.get();
  if (!preCodeSnap.exists) {
    return { ok: false, status: 'expired' };
  }
  const preChallengeId = (preCodeSnap.data() as { challengeId?: string } | undefined)?.challengeId;
  if (!preChallengeId) {
    return { ok: false, status: 'expired' };
  }

  const preChallengeSnap = await challengesCol.doc(preChallengeId).get();
  if (!preChallengeSnap.exists) {
    await codeRef.delete().catch(() => undefined);
    return { ok: false, status: 'expired' };
  }
  const preChallenge = preChallengeSnap.data() as {
    uid?: string;
    status?: string;
    expiresAt?: unknown;
  };
  if (!preChallenge.uid) {
    return { ok: false, status: 'expired' };
  }

  const variants = getPhoneLookupVariants(normalizedPhone);
  const [byNormalized, byLegacyPhone] = await Promise.all([
    users().where('phoneNormalized', '==', normalizedPhone).limit(2).get(),
    variants.length > 0
      ? users().where('phone', 'in', variants.slice(0, 10)).limit(2).get()
      : users().where('phone', '==', normalizedPhone).limit(2).get(),
  ]);
  const legacyConflict = [...byNormalized.docs, ...byLegacyPhone.docs].some(
    (doc) => doc.id !== preChallenge.uid
  );

  const result = await db.runTransaction<{
    response: PhoneLinkWebhookResult;
    uid?: string;
    challengeId?: string;
    userSnapshot?: {
      email: string | null;
      displayName: string | null;
      photoURL: string | null;
    };
  }>(async (tx) => {
    const codeSnap = await tx.get(codeRef);
    if (!codeSnap.exists) {
      return { response: { ok: false, status: 'expired' } };
    }
    const challengeId = (codeSnap.data() as { challengeId?: string } | undefined)?.challengeId;
    if (!challengeId) {
      tx.delete(codeRef);
      return { response: { ok: false, status: 'expired' } };
    }

    const challengeRef = challengesCol.doc(challengeId);
    const challengeSnap = await tx.get(challengeRef);
    if (!challengeSnap.exists) {
      tx.delete(codeRef);
      return { response: { ok: false, status: 'expired' } };
    }

    const challenge = challengeSnap.data() as {
      uid?: string;
      status?: PhoneLinkStatus;
      expiresAt?: unknown;
    };
    const uid = challenge.uid;
    if (!uid || challenge.status !== 'pending') {
      tx.delete(codeRef);
      return { response: { ok: false, status: 'expired' } };
    }

    const timestamp = now();
    if (toMillis(challenge.expiresAt) <= Date.now()) {
      tx.set(
        challengeRef,
        { status: 'expired', reason: 'expired', updatedAt: timestamp },
        { merge: true }
      );
      tx.delete(codeRef);
      return { response: { ok: false, status: 'expired' } };
    }

    const userRef = users().doc(uid);
    const newLockRef = locksCol.doc(normalizedPhone);
    const [userSnap, newLockSnap] = await Promise.all([
      tx.get(userRef),
      tx.get(newLockRef),
    ]);

    const lockOwnerUid = newLockSnap.exists
      ? (newLockSnap.data()?.uid as string | undefined)
      : undefined;
    if (legacyConflict || (lockOwnerUid && lockOwnerUid !== uid)) {
      tx.set(
        challengeRef,
        { status: 'conflict', reason: 'phone_in_use', updatedAt: timestamp },
        { merge: true }
      );
      tx.delete(codeRef);
      return { response: { ok: false, status: 'conflict' } };
    }

    const currentUserData = userSnap.data() as
      | {
          phone?: string | null;
          phoneNormalized?: string | null;
          email?: string | null;
          displayName?: string | null;
          photoURL?: string | null;
        }
      | undefined;
    const oldRaw = currentUserData?.phoneNormalized ?? currentUserData?.phone ?? null;
    const oldKey = oldRaw
      ? (normalizeWhatsappPhoneE164(oldRaw) ?? normalizePhone(oldRaw) ?? null)
      : null;

    let oldLockRef: FirebaseFirestore.DocumentReference | null = null;
    let oldLockSnap: FirebaseFirestore.DocumentSnapshot | null = null;
    if (oldKey && oldKey !== normalizedPhone) {
      oldLockRef = locksCol.doc(oldKey);
      oldLockSnap = await tx.get(oldLockRef);
    }

    if (oldLockRef && oldLockSnap?.exists && oldLockSnap.data()?.uid === uid) {
      tx.delete(oldLockRef);
    }

    tx.set(
      newLockRef,
      {
        uid,
        phone: normalizedPhone,
        verified: true,
        verifiedVia: 'whatsapp_reverse',
        updatedAt: timestamp,
      },
      { merge: true }
    );

    tx.set(
      userRef,
      {
        phone: normalizedPhone,
        phoneNormalized: normalizedPhone,
        phoneVerified: true,
        phoneVerifiedAt: timestamp,
        phoneVerifiedVia: 'whatsapp_reverse',
        updatedAt: timestamp,
      },
      { merge: true }
    );

    tx.set(
      challengeRef,
      {
        status: 'verified',
        linkedPhone: normalizedPhone,
        reason: null,
        verifiedAt: timestamp,
        updatedAt: timestamp,
      },
      { merge: true }
    );

    tx.delete(codeRef);

    return {
      response: { ok: true, status: 'verified', phone: normalizedPhone },
      uid,
      challengeId,
      userSnapshot: {
        email: currentUserData?.email ?? null,
        displayName: currentUserData?.displayName ?? null,
        photoURL: currentUserData?.photoURL ?? null,
      },
    };
  });

  if (result.response.status === 'verified' && result.uid && result.challengeId) {
    // Unificación de órdenes históricas `wa_*` guest fuera de la tx principal,
    // con await antes de responder `verified` (try/catch: si falla, el vínculo sigue válido).
    try {
      const claim = await claimGuestWhatsappOrdersForUser({
        uid: result.uid,
        normalizedPhone,
        userEmail: result.userSnapshot?.email ?? null,
        displayName: result.userSnapshot?.displayName ?? null,
        photoURL: result.userSnapshot?.photoURL ?? null,
        claimedVia: 'whatsapp_reverse',
      });
      await challengesCol.doc(result.challengeId).set(
        {
          claimedOrdersCount: claim.claimedCount,
          updatedAt: now(),
        },
        { merge: true }
      );
    } catch (err) {
      log.error('[WhatsappOrderClaim] Error unificando órdenes históricas tras verified', {
        uid: result.uid,
        normalizedPhone: maskPhoneForLog(normalizedPhone),
        error: err instanceof Error ? err.message : String(err),
      });
    }
    log.info('Teléfono vinculado vía WhatsApp inverso', {
      phoneSuffix: normalizedPhone.slice(-4),
    });
  } else {
    log.info('Reto de vinculación WhatsApp no completado', { status: result.response.status });
  }

  return result.response;
}
