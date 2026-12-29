/**
 * Unificación idempotente de órdenes históricas de WhatsApp (`wa_*` guest)
 * al vincular o confirmar un teléfono en una cuenta real de Firebase Auth.
 *
 * Reglas estrictas:
 *  - Solo reclama órdenes guest (`uid.startsWith('whatsapp:')`, o `isGuestWhatsapp === true`
 *    sin un Firebase Auth `uid` real). Jamás reasigna órdenes de otro `uid` real.
 *  - Jamás modifica `metricsAccounted` ni dispara eventos en `dailyStats`.
 *  - Usa `whatsappLoyaltyClaimed: true` para garantizar idempotencia exacta al sumar
 *    `stats`, `points` y `tier` (reutilizando `activeLadder()` y `tiers.tierForSpend()`).
 *  - Pagina en lotes atómicos de máximo 399 órdenes + 1 escritura a `users/{uid}` (400 writes).
 */
import { FieldValue } from 'firebase-admin/firestore';
import { db, now, orders, Timestamp, users } from '../config/firebase';
import { log } from '../lib/logger';
import { round } from '../lib/money';
import { normalizeWhatsappPhoneE164 } from '../lib/phone';
import * as tiers from '../lib/tiers';
import { activeLadder } from './users';
import type { Order, TierDefinition, UserTier } from '../types/models';

/** 399 órdenes + 1 doc `users/{uid}` = 400 escrituras máximo por lote/transacción. */
export const CLAIM_BATCH_MAX_ORDERS = 399;

export interface ClaimGuestWhatsappOrdersInput {
  uid: string;
  normalizedPhone: string;
  userEmail?: string | null;
  displayName?: string | null;
  photoURL?: string | null;
  claimedVia: 'whatsapp_reverse' | 'backfill';
  dryRun?: boolean;
}

export interface ClaimGuestWhatsappOrdersResult {
  claimedCount: number;
  batchCount: number;
  totalPointsAdded: number;
  totalUsdAdded: number;
  durationMs: number;
  dryRun: boolean;
}

export function maskPhoneForLog(raw: string | null | undefined): string {
  const s = String(raw ?? '').trim();
  if (!s) return '***';
  if (s.length <= 6) return '***';
  return `${s.slice(0, 4)}***${s.slice(-3)}`;
}

function extractPhoneForClaim(data: Partial<Order> | null | undefined): string | null {
  if (!data) return null;
  const uidPhone =
    typeof data.uid === 'string' && data.uid.startsWith('whatsapp:')
      ? data.uid.slice('whatsapp:'.length)
      : null;
  const candidates = [
    data.customerPhoneNormalized,
    data.customerPhone,
    data.contactPhone,
    data.clienteContacto,
    uidPhone,
  ];
  for (const raw of candidates) {
    const normalized = normalizeWhatsappPhoneE164(raw);
    if (normalized) return normalized;
  }
  return null;
}

function isClaimableGuestOrder(
  data: Partial<Order> & { whatsappLoyaltyClaimed?: boolean },
  normalizedPhone: string
): boolean {
  const uid = typeof data.uid === 'string' ? data.uid.trim() : '';
  const hasRealOwnerUid = uid.length > 0 && !uid.startsWith('whatsapp:');
  if (hasRealOwnerUid) return false;

  const isGuest = uid.startsWith('whatsapp:') || data.isGuestWhatsapp === true;
  if (!isGuest) return false;

  const orderPhone = extractPhoneForClaim(data);
  return orderPhone === normalizedPhone;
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
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return 0;
}

function pickHigherTier(
  existingTier: string | undefined,
  computedTier: UserTier,
  ladder: TierDefinition[]
): UserTier {
  const order = tiers.TIER_ORDER;
  const currentIdx = existingTier ? order.indexOf(existingTier as UserTier) : -1;
  const computedIdx = order.indexOf(computedTier);
  if (currentIdx > computedIdx && currentIdx >= 0) {
    return order[currentIdx];
  }
  if (computedIdx >= 0) return computedTier;
  return tiers.tierForSpend(0, ladder);
}

function orderUsdAmount(data: Partial<Order>): number {
  const raw = Number(data.pricing?.totalUsd ?? data.montoUsd ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return round(raw, 2);
}

/**
 * Busca y reclama todas las órdenes `wa_*` guest del teléfono normalizado hacia `uid`.
 * Reutiliza `activeLadder()` + `tiers.tierForSpend()` de `users.ts` y la fórmula de
 * puntos por orden completada `Math.max(0, Math.round(montoUsd * 10))`.
 */
export async function claimGuestWhatsappOrdersForUser(
  input: ClaimGuestWhatsappOrdersInput
): Promise<ClaimGuestWhatsappOrdersResult> {
  const startedAt = Date.now();
  const dryRun = input.dryRun === true;
  const normalizedPhone = normalizeWhatsappPhoneE164(input.normalizedPhone);
  if (!input.uid || input.uid.startsWith('whatsapp:') || !normalizedPhone) {
    return {
      claimedCount: 0,
      batchCount: 0,
      totalPointsAdded: 0,
      totalUsdAdded: 0,
      durationMs: Date.now() - startedAt,
      dryRun,
    };
  }

  // Queries simples de 1 campo para no exigir índices compuestos nuevos.
  const [byGuestUid, byNormalizedPhone] = await Promise.all([
    orders().where('uid', '==', `whatsapp:${normalizedPhone}`).get(),
    orders().where('customerPhoneNormalized', '==', normalizedPhone).get(),
  ]);

  const seenDocs = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
  for (const snap of [byGuestUid, byNormalizedPhone]) {
    for (const doc of snap.docs) {
      if (!seenDocs.has(doc.id)) seenDocs.set(doc.id, doc);
    }
  }

  const eligibleRefs: Array<{
    ref: FirebaseFirestore.DocumentReference;
    data: Partial<Order> & { whatsappLoyaltyClaimed?: boolean };
  }> = [];

  for (const doc of seenDocs.values()) {
    const data = doc.data() as Partial<Order> & { whatsappLoyaltyClaimed?: boolean };
    if (isClaimableGuestOrder(data, normalizedPhone)) {
      eligibleRefs.push({ ref: doc.ref, data });
    }
  }

  if (eligibleRefs.length === 0) {
    const durationMs = Date.now() - startedAt;
    log.info('[WhatsappOrderClaim]', {
      uid: input.uid,
      normalizedPhone: maskPhoneForLog(normalizedPhone),
      claimedCount: 0,
      batchCount: 0,
      totalPointsAdded: 0,
      totalUsdAdded: 0,
      durationMs,
      dryRun,
    });
    return {
      claimedCount: 0,
      batchCount: 0,
      totalPointsAdded: 0,
      totalUsdAdded: 0,
      durationMs,
      dryRun,
    };
  }

  const ladder = await activeLadder();
  const userRef = users().doc(input.uid);

  let claimedCount = 0;
  let batchCount = 0;
  let totalPointsAdded = 0;
  let totalUsdAdded = 0;

  if (dryRun) {
    let simulatedBatchCount = 0;
    for (let i = 0; i < eligibleRefs.length; i += CLAIM_BATCH_MAX_ORDERS) {
      simulatedBatchCount += 1;
      const slice = eligibleRefs.slice(i, i + CLAIM_BATCH_MAX_ORDERS);
      for (const item of slice) {
        claimedCount += 1;
        if (item.data.whatsappLoyaltyClaimed === true) continue;
        if (item.data.status === 'completed') {
          const usd = orderUsdAmount(item.data);
          totalUsdAdded = round(totalUsdAdded + usd, 2);
          totalPointsAdded += Math.max(0, Math.round(usd * 10));
        }
      }
    }
    const durationMs = Date.now() - startedAt;
    return {
      claimedCount,
      batchCount: simulatedBatchCount,
      totalPointsAdded,
      totalUsdAdded,
      durationMs,
      dryRun: true,
    };
  }

  const userSnapshot = {
    email: input.userEmail ?? null,
    displayName: input.displayName ?? null,
    photoURL: input.photoURL ?? null,
  };

  for (let i = 0; i < eligibleRefs.length; i += CLAIM_BATCH_MAX_ORDERS) {
    const chunk = eligibleRefs.slice(i, i + CLAIM_BATCH_MAX_ORDERS);

    const chunkOutcome = await db.runTransaction(async (tx) => {
      // Todas las lecturas antes de cualquier escritura (regla de transacciones Firestore).
      const userSnap = await tx.get(userRef);
      const orderSnaps = await Promise.all(chunk.map((item) => tx.get(item.ref)));

      const userData = userSnap.exists ? (userSnap.data() ?? {}) : {};
      const existingSpent = Number(userData.stats?.totalSpentUsd ?? 0);
      const existingTier = typeof userData.tier === 'string' ? userData.tier : undefined;
      const existingLastOrderMs = toMillis(userData.stats?.lastOrderAt);

      const ts = now();
      let chunkClaimed = 0;
      let chunkTotalOrders = 0;
      let chunkCompletedOrders = 0;
      let chunkUsdAdded = 0;
      let chunkPointsAdded = 0;
      let maxOrderCreatedMs = existingLastOrderMs;

      for (const snap of orderSnaps) {
        if (!snap.exists) continue;
        const data = (snap.data() ?? {}) as Partial<Order> & { whatsappLoyaltyClaimed?: boolean };
        // Re-validación estricta dentro de la transacción para concurrencia segura.
        if (!isClaimableGuestOrder(data, normalizedPhone)) continue;

        const alreadyLoyaltyClaimed = data.whatsappLoyaltyClaimed === true;
        const orderPatch: Record<string, unknown> = {
          uid: input.uid,
          userId: input.uid,
          customerSource: 'whatsapp_registered',
          isGuestWhatsapp: false,
          customerEmail: input.userEmail ?? null,
          user: userSnapshot,
          claimedAt: ts,
          claimedVia: input.claimedVia,
          updatedAt: ts,
        };

        if (!alreadyLoyaltyClaimed) {
          orderPatch.whatsappLoyaltyClaimed = true;
          chunkTotalOrders += 1;

          const createdMs = toMillis(data.createdAt);
          if (createdMs > maxOrderCreatedMs) {
            maxOrderCreatedMs = createdMs;
          }

          if (data.status === 'completed') {
            chunkCompletedOrders += 1;
            const usd = orderUsdAmount(data);
            if (usd > 0) {
              chunkUsdAdded = round(chunkUsdAdded + usd, 2);
              chunkPointsAdded += Math.max(0, Math.round(usd * 10));
            }
          }
        }

        // Nunca se modifica `metricsAccounted` ni se llama `dailyStats`.
        tx.set(snap.ref, orderPatch, { merge: true });
        chunkClaimed += 1;
      }

      if (chunkClaimed > 0 && chunkTotalOrders > 0) {
        const nextSpent = round(existingSpent + chunkUsdAdded, 2);
        const computedTier = tiers.tierForSpend(nextSpent, ladder);
        const nextTier = pickHigherTier(existingTier, computedTier, ladder);

        const statsPatch: Record<string, unknown> = {
          totalOrders: FieldValue.increment(chunkTotalOrders),
        };
        if (chunkCompletedOrders > 0) {
          statsPatch.completedOrders = FieldValue.increment(chunkCompletedOrders);
        }
        if (chunkUsdAdded > 0) {
          statsPatch.totalSpentUsd = FieldValue.increment(chunkUsdAdded);
        }
        // Solo avanzar lastOrderAt si existe una orden reclamada más reciente; nunca usar now().
        if (maxOrderCreatedMs > existingLastOrderMs && maxOrderCreatedMs > 0) {
          statsPatch.lastOrderAt = Timestamp.fromMillis(maxOrderCreatedMs);
        }

        const userPatch: Record<string, unknown> = {
          stats: statsPatch,
          tier: nextTier,
          updatedAt: ts,
        };
        if (chunkPointsAdded > 0) {
          userPatch.points = FieldValue.increment(chunkPointsAdded);
        }

        tx.set(userRef, userPatch, { merge: true });
      }

      return {
        chunkClaimed,
        chunkUsdAdded,
        chunkPointsAdded,
      };
    });

    if (chunkOutcome.chunkClaimed > 0) {
      batchCount += 1;
      claimedCount += chunkOutcome.chunkClaimed;
      totalUsdAdded = round(totalUsdAdded + chunkOutcome.chunkUsdAdded, 2);
      totalPointsAdded += chunkOutcome.chunkPointsAdded;
    }
  }

  const durationMs = Date.now() - startedAt;
  log.info('[WhatsappOrderClaim]', {
    uid: input.uid,
    normalizedPhone: maskPhoneForLog(normalizedPhone),
    claimedCount,
    batchCount,
    totalPointsAdded,
    totalUsdAdded,
    durationMs,
  });

  return {
    claimedCount,
    batchCount,
    totalPointsAdded,
    totalUsdAdded,
    durationMs,
    dryRun: false,
  };
}
