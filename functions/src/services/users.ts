/**
 * Perfiles de usuario.
 *
 * El documento se crea la primera vez que el usuario toca la API tras iniciar
 * sesión con Google (`ensureProfile`). No se usa un trigger de Auth porque el
 * flujo de compra necesita el perfil ya listo en ese mismo instante.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { auth, db, phoneLocks, users, registrationRequests, privateSecurityConfigDoc, now } from '../config/firebase';
import {
  canonicalizeEmail,
  generateReferralCode,
  hasEmailPlusAlias,
  isBlockedEmailDomain,
  isGmailEmail,
  isOwnReservedEmail,
} from '../lib/ids';
import {
  conflict,
  emailNotVerified,
  failedPrecondition,
  forbidden,
  invalidArgument,
  notFound,
  phoneVerificationRequired,
} from '../lib/errors';
import { log } from '../lib/logger';
import { round } from '../lib/money';
import * as stats from './stats';
import * as tiers from '../lib/tiers';
import { getPhoneLookupVariants, normalizePhone, normalizeWhatsappPhoneE164 } from '../lib/phone';
import { getConfig } from './settings';
import { sendWelcomeEmail } from './welcomeEmail';
import type { AuthUser } from '../middleware/auth';
import type {
  LoyaltyDiscountGroup,
  TierDefinition,
  UserProfile,
  UserRole,
  UserTier,
  WalletTransaction,
} from '../types/models';

/**
 * Escalera vigente: la que el administrador dejó guardada, ya saneada.
 *
 * `getConfig` cachea en memoria unos segundos, así que llamar a esto en cada
 * compra no agrega una lectura de Firestore por orden.
 */
export async function activeLadder(): Promise<TierDefinition[]> {
  const config = await getConfig();
  return tiers.normalizeLadder(config.tiers);
}

/** Nivel que le toca a un gasto acumulado, con la escalera vigente. */
export async function tierForSpend(totalSpentUsd: number): Promise<UserTier> {
  return tiers.tierForSpend(totalSpentUsd, await activeLadder());
}

/** Ambos porcentajes de descuento del nivel, con la escalera vigente. */
export async function tierDiscountRates(
  tier: UserTier
): Promise<{ directPercent: number; otherPercent: number }> {
  return tiers.tierDiscountRates(tier, await activeLadder());
}

/** Descuento permanente del nivel, con la escalera vigente. */
export async function tierDiscountPercent(
  tier: UserTier,
  group: LoyaltyDiscountGroup = 'direct_game'
): Promise<number> {
  return tiers.tierDiscountPercent(tier, await activeLadder(), group);
}


/**
 * Perfil recién nacido, con todos los campos poblados.
 *
 * Se extrajo para que `setRole` pueda sembrarlo también: escribía sólo
 * `{ role, updatedAt }` con `merge`, así que nombrar staff a alguien que aún no
 * había entrado creaba un documento de dos campos. Sin `createdAt` ni `stats`
 * ese perfil quedaba **invisible en el listado del panel**, porque `orderBy`
 * omite los documentos que no tienen el campo por el que se ordena.
 */
function blankProfile(input: {
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  phone?: string | null;
  role: UserRole;
  approvalStatus?: UserProfile['approvalStatus'];
  requireEmailVerification?: boolean;
  timestamp: FirebaseFirestore.Timestamp;
}): Omit<UserProfile, 'uid'> {
  const canonicalEmail = canonicalizeEmail(input.email);
  const phoneNormalized = normalizeWhatsappPhoneE164(input.phone ?? null);
  return {
    email: input.email,
    ...(canonicalEmail ? { canonicalEmail } : {}),
    displayName: input.displayName,
    photoURL: input.photoURL,
    phone: input.phone ?? null,
    phoneNormalized,
    role: input.role,
    banned: false,
    bannedReason: null,
    ...(input.approvalStatus ? { approvalStatus: input.approvalStatus } : {}),
    ...(input.requireEmailVerification ? { requireEmailVerification: true } : {}),
    walletBalanceUsd: 0,
    points: 0,
    tier: tiers.BASE_TIER,
    referralCode: generateReferralCode(),
    referredBy: null,
    referralCount: 0,
    stats: {
      totalOrders: 0,
      completedOrders: 0,
      totalSpentUsd: 0,
      lastOrderAt: null,
    },
    preferences: {
      notifyEmail: true,
      notifyOrderUpdates: true,
    },
    createdAt: input.timestamp,
    updatedAt: input.timestamp,
    lastLoginAt: input.timestamp,
  };
}

export const NON_GMAIL_APPROVAL_MESSAGE =
  'Tu cuenta requiere aprobación de un administrador por no usar correo @gmail.com.';

export const BLOCKED_CANONICAL_EMAIL_MESSAGE =
  'Este correo electrónico no está autorizado para registrarse.';

/**
 * Valida que el correo canonizado (sin puntos ni `+tag` en Gmail) no esté en
 * `privateConfig/security.blockedEmails` ni pertenezca a un usuario bloqueado o rechazado.
 */
export async function assertCanonicalEmailNotBlocked(
  email: string | null | undefined
): Promise<void> {
  const canonical = canonicalizeEmail(email);
  if (!canonical) return;

  const secSnap = await privateSecurityConfigDoc().get();
  if (secSnap.exists) {
    const data = secSnap.data() as { blockedEmails?: unknown } | undefined;
    if (Array.isArray(data?.blockedEmails)) {
      const blockedSet = new Set(
        data.blockedEmails
          .filter((item): item is string => typeof item === 'string')
          .map((item) => canonicalizeEmail(item))
          .filter((item): item is string => Boolean(item))
      );
      if (blockedSet.has(canonical)) {
        throw forbidden(BLOCKED_CANONICAL_EMAIL_MESSAGE);
      }
    }
  }

  const existingSnap = await users().where('canonicalEmail', '==', canonical).limit(10).get();
  for (const doc of existingSnap.docs) {
    const existing = doc.data() as Partial<UserProfile>;
    if (existing.banned === true || existing.approvalStatus === 'rejected') {
      throw forbidden(BLOCKED_CANONICAL_EMAIL_MESSAGE);
    }
  }
}

export interface EnsureProfileMeta {
  ip?: string | null;
  userAgent?: string | null;
}

/** Devuelve el perfil, creándolo si es la primera vez que entra el usuario. */
export async function ensureProfile(
  authUser: AuthUser,
  meta?: EnsureProfileMeta
): Promise<UserProfile> {
  const ref = users().doc(authUser.uid);
  const snap = await ref.get();
  const timestamp = now();

  if (snap.exists) {
    const profile = { uid: snap.id, ...snap.data() } as UserProfile;

    if (profile.approvalStatus === 'pending' || profile.approvalStatus === 'rejected') {
      throw forbidden(NON_GMAIL_APPROVAL_MESSAGE);
    }

    // Mantiene sincronizados los datos que Google puede haber cambiado.
    const patch: Record<string, unknown> = { lastLoginAt: timestamp };
    if (authUser.email && profile.email !== authUser.email) patch.email = authUser.email;
    const hasCustomPhoto =
      typeof profile.photoURL === 'string' &&
      (profile.photoURL.includes('firebasestorage.googleapis.com') ||
        profile.photoURL.includes('avatars/'));
    if (!profile.photoURL && !hasCustomPhoto && authUser.photoURL) {
      patch.photoURL = authUser.photoURL;
    }
    if (!profile.displayName && authUser.displayName) patch.displayName = authUser.displayName;
    if (profile.role !== authUser.role) patch.role = authUser.role;
    if (profile.requireEmailVerification === true && authUser.emailVerified === true) {
      patch.requireEmailVerification = false;
    }

    // Completa lo que falte en perfiles a medio crear.
    //
    // `setRole` escribe el documento con sólo `role` y `updatedAt`, así que al
    // nombrar un administrador desde el arranque el perfil nacía incompleto y
    // esta rama nunca lo arreglaba. Sin `createdAt`, además, el usuario
    // desaparecía del listado: `orderBy` omite los documentos que no tienen el
    // campo por el que se ordena.
    if (!profile.createdAt) patch.createdAt = timestamp;
    if (profile.walletBalanceUsd === undefined) patch.walletBalanceUsd = 0;
    if (profile.points === undefined) patch.points = 0;
    if (!profile.tier) patch.tier = tiers.BASE_TIER;
    if (!profile.referralCode) patch.referralCode = generateReferralCode();
    if (profile.referredBy === undefined) patch.referredBy = null;
    if (profile.referralCount === undefined) patch.referralCount = 0;
    if (profile.banned === undefined) patch.banned = false;
    if (profile.bannedReason === undefined) patch.bannedReason = null;
    if (profile.phone === undefined) patch.phone = null;
    if (profile.phoneNormalized === undefined) {
      patch.phoneNormalized = normalizeWhatsappPhoneE164(profile.phone ?? null);
    }
    if (!profile.stats) {
      patch.stats = { totalOrders: 0, completedOrders: 0, totalSpentUsd: 0, lastOrderAt: null };
    }
    if (!profile.preferences) {
      patch.preferences = { notifyEmail: true, notifyOrderUpdates: true };
    }

    await ref.set(patch, { merge: true });
    return { ...profile, ...(patch as Partial<UserProfile>) };
  }

  if (
    isBlockedEmailDomain(authUser.email) ||
    (!authUser.isAdmin &&
      !authUser.isStaff &&
      (isOwnReservedEmail(authUser.email) || hasEmailPlusAlias(authUser.email)))
  ) {
    throw invalidArgument(
      'No se permiten alias con "+" ni correos de dominios de prueba, desechables o reservados.'
    );
  }

  if (!authUser.isAdmin && !authUser.isStaff) {
    try {
      await assertCanonicalEmailNotBlocked(authUser.email);
    } catch (error) {
      await auth.updateUser(authUser.uid, { disabled: true }).catch(() => undefined);
      await auth.revokeRefreshTokens(authUser.uid).catch(() => undefined);
      throw error;
    }
  }

  const needsEmailVerification =
    !authUser.isAdmin && !authUser.isStaff && authUser.emailVerified !== true;

  // Candado anti-bypass: cualquier cuenta nueva fuera de @gmail.com creada
  // directamente en Firebase Auth (app móvil o scripts) queda pendiente de
  // aprobación administrativa y no puede operar.
  if (!authUser.isAdmin && !authUser.isStaff && !isGmailEmail(authUser.email)) {
    const cleanEmail = authUser.email?.trim().toLowerCase() ?? '';
    const pendingProfile = blankProfile({
      email: cleanEmail || authUser.email,
      displayName: authUser.displayName,
      photoURL: authUser.photoURL,
      role: authUser.role,
      approvalStatus: 'pending',
      requireEmailVerification: needsEmailVerification,
      timestamp,
    });
    await ref.set(pendingProfile);

    if (cleanEmail) {
      const existingReq = await registrationRequests()
        .where('email', '==', cleanEmail)
        .where('status', '==', 'pending')
        .limit(1)
        .get();
      if (!existingReq.empty) {
        await existingReq.docs[0].ref.set(
          {
            uid: authUser.uid,
            source: 'auth_bypass',
            displayName: authUser.displayName ?? existingReq.docs[0].data().displayName ?? null,
            ip: meta?.ip ?? existingReq.docs[0].data().ip ?? null,
            userAgent: meta?.userAgent ?? existingReq.docs[0].data().userAgent ?? null,
            updatedAt: timestamp,
          },
          { merge: true }
        );
      } else {
        await registrationRequests().add({
          email: cleanEmail,
          displayName: authUser.displayName ?? null,
          phone: null,
          uid: authUser.uid,
          source: 'auth_bypass',
          ip: meta?.ip ?? null,
          userAgent: meta?.userAgent ?? null,
          status: 'pending',
          reviewedBy: null,
          reviewedAt: null,
          blockedIp: null,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }
    }

    await auth.updateUser(authUser.uid, { disabled: true }).catch(() => undefined);
    await auth.revokeRefreshTokens(authUser.uid).catch(() => undefined);
    log.warn('Registro no-Gmail bloqueado en espera de aprobación', {
      uid: authUser.uid,
      email: cleanEmail || authUser.email,
      ip: meta?.ip ?? null,
    });
    throw forbidden(NON_GMAIL_APPROVAL_MESSAGE);
  }

  const profile = blankProfile({
    email: authUser.email,
    displayName: authUser.displayName,
    photoURL: authUser.photoURL,
    role: authUser.role,
    approvalStatus: 'approved',
    requireEmailVerification: needsEmailVerification,
    timestamp,
  });

  await ref.set(profile);
  await stats.trackEvent({ type: 'user_created' });
  log.info('Perfil de usuario creado', { uid: authUser.uid });

  if (profile.email) {
    void sendWelcomeEmail(profile.email, profile.displayName);
  }

  return { uid: authUser.uid, ...profile };
}

/** Crea o aprueba el perfil de un usuario tras la autorización de un administrador. */
export async function approveProfile(input: {
  uid: string;
  email: string;
  displayName?: string | null;
  phone?: string | null;
}): Promise<UserProfile> {
  const ref = users().doc(input.uid);
  const snap = await ref.get();
  const timestamp = now();

  if (snap.exists) {
    const current = { uid: snap.id, ...snap.data() } as UserProfile;
    const patch: Record<string, unknown> = {
      approvalStatus: 'approved',
      updatedAt: timestamp,
    };
    if (input.displayName && !current.displayName) patch.displayName = input.displayName;
    if (input.phone && !current.phone) {
      patch.phone = input.phone;
      patch.phoneNormalized = normalizeWhatsappPhoneE164(input.phone);
    } else if (current.phone && current.phoneNormalized === undefined) {
      patch.phoneNormalized = normalizeWhatsappPhoneE164(current.phone);
    }
    await ref.set(patch, { merge: true });
    return { ...current, ...(patch as Partial<UserProfile>) };
  }

  const profile = blankProfile({
    email: input.email,
    displayName: input.displayName ?? null,
    photoURL: null,
    phone: input.phone ?? null,
    role: 'user',
    approvalStatus: 'approved',
    timestamp,
  });
  await ref.set(profile);
  await stats.trackEvent({ type: 'user_created' });
  return { uid: input.uid, ...profile };
}

export async function getProfile(uid: string): Promise<UserProfile> {
  const snap = await users().doc(uid).get();
  if (!snap.exists) throw notFound('Usuario no encontrado.');
  return { uid: snap.id, ...snap.data() } as UserProfile;
}

export async function getProfileOrNull(uid: string | null | undefined): Promise<UserProfile | null> {
  if (!uid || uid.startsWith('whatsapp:')) return null;
  const snap = await users().doc(uid).get();
  return snap.exists ? ({ uid: snap.id, ...snap.data() } as UserProfile) : null;
}

/** Rechaza la operación si la cuenta está bloqueada o pendiente de aprobación. */
export function assertNotBanned(profile: UserProfile): void {
  if (profile.approvalStatus === 'pending' || profile.approvalStatus === 'rejected') {
    throw forbidden(NON_GMAIL_APPROVAL_MESSAGE);
  }
  if (profile.banned) {
    throw failedPrecondition(
      profile.bannedReason
        ? `Tu cuenta está suspendida: ${profile.bannedReason}`
        : 'Tu cuenta está suspendida. Contacta al soporte.'
    );
  }
}

/**
 * Exige correo verificado únicamente para cuentas nuevas marcadas con
 * `requireEmailVerification: true`. Las cuentas existentes/legacy (sin ese campo
 * en `users/{uid}`) quedan exentas para no afectar a ningún cliente actual.
 */
export async function assertEmailVerified(user: AuthUser, profile: UserProfile): Promise<void> {
  if (user.isAdmin || user.isStaff || profile.requireEmailVerification !== true) {
    return;
  }
  if (user.emailVerified === true) {
    await users()
      .doc(user.uid)
      .set({ requireEmailVerification: false, updatedAt: now() }, { merge: true })
      .catch(() => undefined);
    return;
  }
  const authRecord = await auth.getUser(user.uid).catch(() => null);
  if (authRecord?.emailVerified === true) {
    await users()
      .doc(user.uid)
      .set({ requireEmailVerification: false, updatedAt: now() }, { merge: true })
      .catch(() => undefined);
    return;
  }
  throw emailNotVerified();
}

/** Recompensa en saldo que recibe quien refirió, en la primera compra del referido. */
export const REFERRAL_REWARD_USD = 0.3;

/** Acumula la compra en las estadísticas del usuario y recalcula su nivel. */
export async function registerCompletedPurchase(
  uid: string | null | undefined,
  amountUsd: number
): Promise<void> {
  if (!uid || uid.startsWith('whatsapp:')) return;

  const ref = users().doc(uid);
  const snap = await ref.get();
  if (!snap.exists) return;

  const data = snap.data() ?? {};
  const current = (data.stats?.totalSpentUsd as number | undefined) ?? 0;
  const completedBefore = (data.stats?.completedOrders as number | undefined) ?? 0;
  const referredBy = (data.referredBy as string | null | undefined) ?? null;
  const cleanAmount = round(amountUsd, 2);
  const newTotal = round(current + cleanAmount, 2);
  const ladder = await activeLadder();

  await ref.set(
    {
      stats: {
        completedOrders: FieldValue.increment(1),
        totalSpentUsd: FieldValue.increment(cleanAmount),
        lastOrderAt: now(),
      },
      // 1 punto por cada 0,10 USD gastados.
      points: FieldValue.increment(Math.round(cleanAmount * 10)),
      tier: tiers.tierForSpend(newTotal, ladder),
      updatedAt: now(),
    },
    { merge: true }
  );

  // La recompensa por referido se paga una sola vez: en la primera compra
  // completada de quien fue referido.
  if (referredBy && completedBefore === 0) {
    try {
      await moveWallet({
        uid: referredBy,
        deltaUsd: REFERRAL_REWARD_USD,
        reason: 'Recompensa por referido',
      });
      log.info('Recompensa de referido acreditada', { referrer: referredBy, uid });
    } catch (error) {
      log.warn('No se pudo acreditar la recompensa de referido', {
        referrer: referredBy,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export async function registerCreatedOrder(uid: string | null | undefined): Promise<void> {
  if (!uid || uid.startsWith('whatsapp:')) return;

  await users()
    .doc(uid)
    .set(
      { stats: { totalOrders: FieldValue.increment(1) }, updatedAt: now() },
      { merge: true }
    );
}

/**
 * Cambia el rol. El claim del token es la fuente de verdad para las reglas de
 * seguridad; el campo en Firestore existe sólo para poder listar y filtrar.
 */
export async function setRole(uid: string, role: UserRole): Promise<void> {
  const claims =
    role === 'admin'
      ? { admin: true, staff: true }
      : role === 'staff'
        ? { admin: false, staff: true }
        : { admin: false, staff: false };

  await auth.setCustomUserClaims(uid, claims);

  // Nombrar a alguien que todavía no ha entrado a la tienda no puede dejar un
  // documento a medias: se siembra el perfil entero la primera vez.
  const ref = users().doc(uid);
  const snap = await ref.get();
  if (snap.exists) {
    await ref.set({ role, updatedAt: now() }, { merge: true });
  } else {
    const authUser = await auth.getUser(uid).catch(() => null);
    await ref.set(
      blankProfile({
        email: authUser?.email ?? null,
        displayName: authUser?.displayName ?? null,
        photoURL: authUser?.photoURL ?? null,
        role,
        timestamp: now(),
      })
    );
  }
  // Fuerza a que el navegador pida un token nuevo con los claims actualizados.
  await auth.revokeRefreshTokens(uid);
}

export async function setBanned(
  uid: string,
  banned: boolean,
  reason: string | null
): Promise<void> {
  await users()
    .doc(uid)
    .set({ banned, bannedReason: banned ? reason : null, updatedAt: now() }, { merge: true });

  await auth.updateUser(uid, { disabled: banned });
  if (banned) await auth.revokeRefreshTokens(uid);
}

// ---------------------------------------------------------------------------
// Cartera
// ---------------------------------------------------------------------------

export interface WalletMovementInput {
  uid: string;
  /** Positivo acredita, negativo debita. */
  deltaUsd: number;
  reason: string;
  orderId?: string | null;
  orderCode?: string | null;
  actorUid?: string | null;
  /** ID determinístico opcional para `users/{uid}/wallet/{movementId}`. */
  movementId?: string;
}

export interface WalletTxReadState {
  userRef: FirebaseFirestore.DocumentReference;
  userSnap: FirebaseFirestore.DocumentSnapshot;
  movementRef: FirebaseFirestore.DocumentReference;
  movementSnap: FirebaseFirestore.DocumentSnapshot | null;
}

/**
 * Fase de lectura en una transacción existente.
 *
 * Permite ejecutar todas las lecturas de Firestore (`tx.get`) antes de realizar
 * cualquier escritura en la misma transacción.
 */
export async function readWalletInTx(
  tx: FirebaseFirestore.Transaction,
  uid: string,
  movementId?: string
): Promise<WalletTxReadState> {
  const userRef = users().doc(uid);
  const movementRef = movementId
    ? userRef.collection('wallet').doc(movementId)
    : userRef.collection('wallet').doc();

  const [userSnap, movementSnap] = await Promise.all([
    tx.get(userRef),
    movementId ? tx.get(movementRef) : Promise.resolve(null),
  ]);

  return { userRef, userSnap, movementRef, movementSnap };
}

/**
 * Fase de escritura sobre una transacción existente tras haber leído con `readWalletInTx`.
 * Si el documento determinístico (`movementId`) ya existe, no vuelve a mover el saldo.
 */
export function writeWalletInTx(
  tx: FirebaseFirestore.Transaction,
  state: WalletTxReadState,
  input: WalletMovementInput
): {
  balanceUsd: number;
  transactionId: string;
  alreadyExisted: boolean;
} {
  if (!state.userSnap.exists) throw notFound('Usuario no encontrado.');

  const current = (state.userSnap.data()?.walletBalanceUsd as number | undefined) ?? 0;

  if (state.movementSnap?.exists) {
    return {
      balanceUsd: round(current, 2),
      transactionId: state.movementRef.id,
      alreadyExisted: true,
    };
  }

  const delta = round(input.deltaUsd, 2);
  const next = round(current + delta, 2);
  if (next < 0) throw failedPrecondition('Saldo insuficiente.');

  const timestamp = now();
  tx.set(state.userRef, { walletBalanceUsd: next, updatedAt: timestamp }, { merge: true });
  tx.set(state.movementRef, {
    type: delta >= 0 ? 'credit' : 'debit',
    amountUsd: Math.abs(delta),
    balanceAfterUsd: next,
    reason: input.reason,
    orderId: input.orderId ?? null,
    orderCode: input.orderCode ?? null,
    actorUid: input.actorUid ?? null,
    createdAt: timestamp,
  });

  return {
    balanceUsd: next,
    transactionId: state.movementRef.id,
    alreadyExisted: false,
  };
}

/**
 * Variante de `moveWallet` que recibe una transacción existente de Firestore
 * sin anidar transacciones.
 */
export async function moveWalletInTx(
  tx: FirebaseFirestore.Transaction,
  input: WalletMovementInput,
  preRead?: WalletTxReadState
): Promise<{
  balanceUsd: number;
  transactionId: string;
  alreadyExisted: boolean;
}> {
  const state = preRead ?? (await readWalletInTx(tx, input.uid, input.movementId));
  return writeWalletInTx(tx, state, input);
}

/**
 * Mueve el saldo de un usuario y deja constancia del movimiento.
 *
 * Va en una transacción porque dos compras simultáneas leerían el mismo saldo y
 * ambas creerían tenerlo disponible: sin esto, un usuario con $2 podría pagar
 * dos órdenes de $2 al mismo tiempo. La transacción también escribe el asiento
 * en `users/{uid}/wallet`, de modo que saldo y libro nunca se separan.
 */
export async function moveWallet(input: WalletMovementInput): Promise<{
  balanceUsd: number;
  transactionId: string;
}> {
  const result = await db.runTransaction((tx) => moveWalletInTx(tx, input));
  return { balanceUsd: result.balanceUsd, transactionId: result.transactionId };
}

function getPhoneLocksCol() {
  if (typeof phoneLocks === 'function') return phoneLocks();
  return db.collection('phoneLocks');
}

/**
 * Actualiza (o elimina) el teléfono del usuario garantizando unicidad atómica
 * mediante candado `phoneLocks/{e164}` en una transacción de Firestore.
 * Libera el candado anterior si el usuario cambia o borra su número y responde
 * HTTP 409 si el teléfono ya pertenece a otra cuenta.
 */
export async function updateUserPhoneAtomically(
  uid: string,
  rawPhone: string | null,
  options?: { allowVerifiedChange?: boolean }
): Promise<{ phone: string | null; phoneNormalized: string | null }> {
  const isClearing = rawPhone === null || rawPhone.trim() === '';
  const normalized = isClearing
    ? null
    : (normalizeWhatsappPhoneE164(rawPhone) ?? normalizePhone(rawPhone));

  if (!isClearing && !normalized) {
    throw invalidArgument('Número de teléfono inválido.');
  }

  const normalizedE164 = normalized ? normalizeWhatsappPhoneE164(normalized) : null;
  const lockKey = normalizedE164 ?? normalized;

  // Chequeo previo contra cuentas legacy que pudieran tener el teléfono sin doc en `phoneLocks`.
  if (normalized) {
    const variants = getPhoneLookupVariants(normalized);
    const [byNormalized, byLegacyPhone] = await Promise.all([
      users().where('phoneNormalized', '==', normalized).limit(2).get(),
      variants.length > 0
        ? users().where('phone', 'in', variants.slice(0, 10)).limit(2).get()
        : users().where('phone', '==', normalized).limit(2).get(),
    ]);
    const isDuplicate = [...byNormalized.docs, ...byLegacyPhone.docs].some(
      (doc) => doc.id !== uid
    );
    if (isDuplicate) {
      throw conflict('Este número de teléfono ya está registrado en otra cuenta.');
    }
  }

  const locksCol = getPhoneLocksCol();
  const userRef = users().doc(uid);

  await db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    const currentData = userSnap.data() as
      | { phone?: string | null; phoneNormalized?: string | null; phoneVerified?: boolean }
      | undefined;
    const oldRaw = currentData?.phoneNormalized ?? currentData?.phone ?? null;
    const oldKey = oldRaw
      ? (normalizeWhatsappPhoneE164(oldRaw) ?? normalizePhone(oldRaw) ?? null)
      : null;

    if (
      currentData?.phoneVerified === true &&
      !options?.allowVerifiedChange &&
      (isClearing || oldKey !== lockKey)
    ) {
      throw phoneVerificationRequired(
        'Tu teléfono ya está verificado por WhatsApp. Para cambiarlo, verifica el nuevo número por WhatsApp.'
      );
    }

    const newLockRef = lockKey ? locksCol.doc(lockKey) : null;
    const oldLockRef = oldKey && oldKey !== lockKey ? locksCol.doc(oldKey) : null;

    const [newLockSnap, oldLockSnap] = await Promise.all([
      newLockRef ? tx.get(newLockRef) : Promise.resolve(null),
      oldLockRef ? tx.get(oldLockRef) : Promise.resolve(null),
    ]);

    if (newLockSnap?.exists) {
      const ownerUid = newLockSnap.data()?.uid as string | undefined;
      if (ownerUid && ownerUid !== uid) {
        throw conflict('Este número de teléfono ya está registrado en otra cuenta.');
      }
    }

    const timestamp = now();
    if (oldLockRef && oldLockSnap?.exists && oldLockSnap.data()?.uid === uid) {
      tx.delete(oldLockRef);
    }
    if (newLockRef && lockKey) {
      tx.set(newLockRef, { uid, phone: lockKey, updatedAt: timestamp }, { merge: true });
    }
    const phoneChanged = oldKey !== lockKey;
    const userPatch: Record<string, unknown> = {
      phone: normalized,
      phoneNormalized: normalizedE164,
      updatedAt: timestamp,
    };
    if (phoneChanged || isClearing) {
      userPatch.phoneVerified = false;
      userPatch.phoneVerifiedAt = null;
      userPatch.phoneVerifiedVia = null;
    }
    tx.set(userRef, userPatch, { merge: true });
  });

  return { phone: normalized, phoneNormalized: normalizedE164 };
}

/** Ajuste manual de saldo desde el panel (reembolsos, cortesías). */
export async function adjustWallet(
  uid: string,
  deltaUsd: number,
  options: { reason?: string; orderId?: string | null; orderCode?: string | null; actorUid?: string | null } = {}
): Promise<number> {
  const { balanceUsd } = await moveWallet({
    uid,
    deltaUsd,
    reason: options.reason ?? 'Ajuste manual del equipo',
    orderId: options.orderId ?? null,
    orderCode: options.orderCode ?? null,
    actorUid: options.actorUid ?? null,
  });
  return balanceUsd;
}

/** Últimos movimientos de la cartera, para la vista de cuenta y el panel. */
export async function listWalletTransactions(
  uid: string,
  limit = 30
): Promise<WalletTransaction[]> {
  const snap = await users()
    .doc(uid)
    .collection('wallet')
    .orderBy('createdAt', 'desc')
    .limit(limit)
    .get();

  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }) as WalletTransaction);
}

/** Aplica un código de referido si el usuario aún no tiene uno. */
export async function applyReferral(uid: string, code: string): Promise<void> {
  const normalized = code.trim().toUpperCase();
  const profile = await getProfile(uid);

  if (profile.referredBy) throw failedPrecondition('Ya usaste un código de referido.');
  if (profile.referralCode === normalized) {
    throw failedPrecondition('No puedes usar tu propio código.');
  }

  const match = await users().where('referralCode', '==', normalized).limit(1).get();
  if (match.empty) throw notFound('Ese código de referido no existe.');

  const referrer = match.docs[0];
  await users().doc(uid).set({ referredBy: referrer.id, updatedAt: now() }, { merge: true });
  await referrer.ref.set(
    { referralCount: FieldValue.increment(1), updatedAt: now() },
    { merge: true }
  );
}

export interface TierRecalculation {
  total: number;
  changed: Array<{
    uid: string;
    email: string | null;
    totalSpentUsd: number;
    from: UserTier | null;
    to: UserTier;
    discountFrom: number;
    discountTo: number;
  }>;
}

/**
 * Recalcula el nivel de todos los perfiles con la escalera vigente.
 *
 * El nivel guardado sólo se refresca al comprar, así que después de mover un
 * umbral hay que pasar por todos: si no, un cliente conserva un descuento que
 * la tabla nueva ya no le da (o deja de recibir uno que sí le tocaría) hasta su
 * próxima orden.
 *
 * Con `dryRun` no escribe nada y devuelve igual el detalle, para poder revisar
 * el impacto antes de aplicarlo.
 */
export async function recalculateAllTiers(
  options: { dryRun?: boolean } = {}
): Promise<TierRecalculation> {
  const ladder = await activeLadder();
  const snap = await users().get();
  const changed: TierRecalculation['changed'] = [];

  for (const doc of snap.docs) {
    const data = doc.data();
    const spent = (data.stats?.totalSpentUsd as number | undefined) ?? 0;
    const from = (data.tier as UserTier | undefined) ?? null;
    const to = tiers.tierForSpend(spent, ladder);
    if (from === to) continue;

    changed.push({
      uid: doc.id,
      email: (data.email as string | undefined) ?? null,
      totalSpentUsd: spent,
      from,
      to,
      discountFrom: from ? tiers.tierDiscountPercent(from, ladder) : 0,
      discountTo: tiers.tierDiscountPercent(to, ladder),
    });
  }

  if (!options.dryRun && changed.length > 0) {
    // Firestore topea los lotes en 500 escrituras; 400 deja margen de sobra.
    for (let index = 0; index < changed.length; index += 400) {
      const batch = db.batch();
      for (const entry of changed.slice(index, index + 400)) {
        batch.set(users().doc(entry.uid), { tier: entry.to, updatedAt: now() }, { merge: true });
      }
      await batch.commit();
    }
  }

  return { total: snap.size, changed };
}
