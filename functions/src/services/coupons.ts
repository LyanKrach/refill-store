/** Cupones de descuento: validación y consumo. */
import { FieldValue } from 'firebase-admin/firestore';
import { couponRedemptions, coupons, db, orders, now, Timestamp } from '../config/firebase';
import { failedPrecondition, notFound } from '../lib/errors';
import { round } from '../lib/money';
import type { Coupon, OrderStatus } from '../types/models';

const COUPON_LOCK_SCAN_CAP = 20;

function getRedemptionsCol() {
  if (typeof couponRedemptions === 'function') return couponRedemptions();
  return db.collection('couponRedemptions');
}

function sanitizeLockSegment(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_').slice(0, 80);
}

export interface CouponLineItem {
  itemId: string;
  gameId: string;
  productId: string;
  subtotalUsd: number;
  playerId?: string | null;
}

function evaluateCouponRules(
  coupon: Coupon,
  options: {
    subtotalUsd: number;
    gameId: string;
    productId: string;
    clientPlatform?: 'web' | 'app';
    items?: CouponLineItem[];
  }
): {
  discountUsd: number;
  eligibleItems: CouponLineItem[];
  eligibleSubtotalUsd: number;
} {
  if (!coupon.active) throw failedPrecondition('Ese cupón ya no está activo.');
  const audience = coupon.audience ?? 'both';
  if (audience !== 'both' && audience !== (options.clientPlatform ?? 'web')) {
    throw failedPrecondition(
      audience === 'app'
        ? 'Ese cupón sólo se puede usar desde la app.'
        : 'Ese cupón sólo se puede usar desde la web.'
    );
  }

  const nowMs = Date.now();
  const from = toMillis(coupon.validFrom);
  const until = toMillis(coupon.validUntil);
  if (from !== null && nowMs < from) throw failedPrecondition('Ese cupón todavía no es válido.');
  if (until !== null && nowMs > until) throw failedPrecondition('Ese cupón ya venció.');

  const restrictedGames = coupon.gameIds ?? [];
  const restrictedProducts = coupon.productIds ?? [];
  const lineItems = Array.isArray(options.items) && options.items.length > 0 ? options.items : null;

  let eligibleItems: CouponLineItem[] = [];
  let eligibleSubtotalUsd = options.subtotalUsd;

  if (lineItems) {
    eligibleItems = lineItems.filter((item) => {
      const gameOk = restrictedGames.length === 0 || restrictedGames.includes(item.gameId);
      const productOk = restrictedProducts.length === 0 || restrictedProducts.includes(item.productId);
      return gameOk && productOk;
    });
    if (eligibleItems.length === 0) {
      throw failedPrecondition(
        restrictedGames.length > 0
          ? 'Ese cupón no aplica para ninguno de los juegos de tu carrito.'
          : 'Ese cupón no aplica para ninguno de los productos de tu carrito.'
      );
    }
    eligibleSubtotalUsd = round(
      eligibleItems.reduce((sum, item) => sum + Math.max(0, item.subtotalUsd), 0),
      4
    );
  } else {
    if (restrictedGames.length > 0 && !restrictedGames.includes(options.gameId)) {
      throw failedPrecondition('Ese cupón no aplica para este juego.');
    }
    if (restrictedProducts.length > 0 && !restrictedProducts.includes(options.productId)) {
      throw failedPrecondition('Ese cupón no aplica para este producto.');
    }
  }

  if (eligibleSubtotalUsd < coupon.minOrderUsd) {
    throw failedPrecondition(
      `Ese cupón aplica en compras desde $${coupon.minOrderUsd.toFixed(2)}.`
    );
  }

  let discountUsd =
    coupon.type === 'percent'
      ? (eligibleSubtotalUsd * coupon.value) / 100
      : coupon.value;

  if (coupon.maxDiscountUsd !== null && coupon.maxDiscountUsd !== undefined) {
    discountUsd = Math.min(discountUsd, coupon.maxDiscountUsd);
  }

  // Nunca dejar el subtotal elegible en cero o negativo.
  discountUsd = Math.min(discountUsd, round(Math.max(0, eligibleSubtotalUsd - 0.01), 2));
  return {
    discountUsd: round(Math.max(discountUsd, 0), 2),
    eligibleItems,
    eligibleSubtotalUsd,
  };
}

export interface CouponReservationPlan {
  coupon: Coupon;
  discountUsd: number;
  eligibleItemIds?: string[];
  eligibleSubtotalUsd?: number;
  reservationKeys: string[];
  applyWrites: (tx: FirebaseFirestore.Transaction) => void;
}

export interface CouponEvaluation {
  coupon: Coupon;
  discountUsd: number;
  eligibleItemIds?: string[];
  eligibleSubtotalUsd?: number;
}

/**
 * Estados en los que una orden gasta un uso del cupón.
 *
 * Incluye las que todavía se pueden pagar, no sólo las cobradas: si sólo
 * contaran las pagadas, alguien podría crear varias órdenes a la vez con el
 * mismo cupón y pagarlas todas, saltándose el límite.
 *
 * Y deja fuera `cancelled` y `expired`, que es lo que estaba mal: se contaba
 * cualquier orden creada con el cupón, así que abandonar el pago quemaba el uso
 * y el cliente se quedaba sin poder aprovecharlo. `refunded` sí cuenta, para que
 * no se pueda reciclar el cupón pidiendo la devolución.
 */
const COUNTS_AS_USE: OrderStatus[] = [
  'awaiting_payment',
  'verifying',
  'payment_rejected',
  'paid',
  'dispatching',
  'awaiting_manual',
  'in_review',
  'completed',
  'failed',
  'refunded',
];

function toMillis(value: unknown): number | null {
  if (value && typeof value === 'object' && 'toMillis' in value) {
    return (value as Timestamp).toMillis();
  }
  return null;
}

/**
 * Cuenta cuántas veces se gastó ya el cupón bajo un criterio.
 *
 * Se traen los estados y se filtran en memoria en lugar de pedirle a Firestore
 * un `count()` con `in`: el conjunto es diminuto (lo acota el propio límite del
 * cupón) y así no hace falta un índice compuesto por cada combinación.
 */
async function countUses(
  code: string,
  criterio: { uid?: string; gameId?: string; playerId?: string }
): Promise<number> {
  let query = orders().where('pricing.couponCode', '==', code);

  if (criterio.uid) query = query.where('uid', '==', criterio.uid);
  if (criterio.gameId) query = query.where('gameId', '==', criterio.gameId);
  if (criterio.playerId) query = query.where('playerId', '==', criterio.playerId);

  const snap = await query.select('status').limit(50).get();
  return snap.docs.filter((doc) => COUNTS_AS_USE.includes(doc.get('status') as OrderStatus))
    .length;
}

/**
 * Comprueba que el cupón se pueda usar en esta compra y calcula el descuento.
 * No lo consume: eso ocurre sólo cuando el pago se confirma.
 */
export async function evaluate(options: {
  code: string;
  uid: string;
  subtotalUsd: number;
  gameId: string;
  productId: string;
  /**
   * ID de la cuenta que se va a recargar.
   *
   * Opcional sólo porque la previsualización del precio puede pedirse antes de
   * que el cliente lo escriba. Al crear la orden siempre llega, que es donde
   * importa.
   */
  playerId?: string | null;
  clientPlatform?: 'web' | 'app';
  items?: CouponLineItem[];
}): Promise<CouponEvaluation> {
  const code = options.code.trim().toUpperCase();
  const snap = await coupons().doc(code).get();
  if (!snap.exists) throw notFound('Ese cupón no existe.');

  const coupon = { code: snap.id, ...snap.data() } as Coupon;

  if (coupon.usageLimit !== null && coupon.usageCount >= coupon.usageLimit) {
    throw failedPrecondition('Ese cupón alcanzó su límite de usos.');
  }

  const ruleOutcome = evaluateCouponRules(coupon, options);

  // El límite se aplica por DOS caminos a la vez: la cuenta y el ID del juego.
  //
  // Sólo por cuenta no protege de nada: crear correos nuevos es gratis, así que
  // un límite de «un uso por usuario» se convierte en ilimitado para quien esté
  // dispuesto a registrarse varias veces y recargar siempre el mismo personaje.
  // Contando también por ID de jugador, el cupón se agota para esa cuenta del
  // juego venga de donde venga.
  //
  // El conteo por ID va acotado al juego: un `123456789` de Free Fire y uno de
  // Blood Strike son personas distintas, y bloquear al segundo sería un error.
  if (coupon.perUserLimit > 0) {
    const uniquePlayers =
      ruleOutcome.eligibleItems.length > 0
        ? Array.from(
            new Map(
              ruleOutcome.eligibleItems
                .filter((i) => Boolean(i.playerId))
                .map((i) => [`${i.gameId}::${i.playerId}`, { gameId: i.gameId, playerId: i.playerId! }])
            ).values()
          )
        : options.playerId
          ? [{ gameId: options.gameId, playerId: options.playerId }]
          : [];

    const [porCuenta, playerCounts] = await Promise.all([
      countUses(code, { uid: options.uid }),
      Promise.all(
        uniquePlayers.map((entry) =>
          countUses(code, { gameId: entry.gameId, playerId: entry.playerId })
        )
      ),
    ]);

    if (porCuenta >= coupon.perUserLimit) {
      throw failedPrecondition('Ya usaste ese cupón el máximo de veces permitido.');
    }

    if (playerCounts.some((count) => count >= coupon.perUserLimit)) {
      throw failedPrecondition(
        'Ese cupón ya se usó para recargar esa cuenta del juego el máximo de veces permitido.'
      );
    }
  }

  return {
    coupon,
    discountUsd: ruleOutcome.discountUsd,
    ...(ruleOutcome.eligibleItems.length > 0
      ? {
          eligibleItemIds: ruleOutcome.eligibleItems.map((i) => i.itemId),
          eligibleSubtotalUsd: ruleOutcome.eligibleSubtotalUsd,
        }
      : {}),
  };
}

/**
 * Fase de lectura + validación + plan de escritura para reservar un cupón dentro
 * de la transacción de `createOrder`. Impide TOCTOU en `usageLimit` y `perUserLimit`.
 */
export async function prepareCouponReservationInTx(
  tx: FirebaseFirestore.Transaction,
  options: {
    code: string;
    uid: string;
    subtotalUsd: number;
    gameId: string;
    productId: string;
    playerId?: string | null;
    clientPlatform?: 'web' | 'app';
    orderId: string;
    items?: CouponLineItem[];
  }
): Promise<CouponReservationPlan> {
  const code = options.code.trim().toUpperCase();
  const couponRef = coupons().doc(code);
  const couponSnap = await tx.get(couponRef);
  if (!couponSnap.exists) throw notFound('Ese cupón no existe.');

  const rawCoupon = couponSnap.data() as Record<string, unknown>;
  const coupon = { code: couponSnap.id, ...rawCoupon } as Coupon;
  const usageCount = Number(rawCoupon.usageCount ?? 0);
  const activeReservations = Number(rawCoupon.activeReservations ?? 0);

  const ruleOutcome = evaluateCouponRules(coupon, options);
  const discountUsd = ruleOutcome.discountUsd;

  if (coupon.usageLimit !== null && coupon.usageLimit !== undefined) {
    if (usageCount + activeReservations >= coupon.usageLimit) {
      throw failedPrecondition('Ese cupón alcanzó su límite de usos.');
    }
  }

  const perUserLimit = Number(coupon.perUserLimit ?? 0);
  const redemptionsCol = getRedemptionsCol();
  const reservationKeys: string[] = [];
  const cleanUid = sanitizeLockSegment(options.uid);

  const uniquePlayerTargets =
    ruleOutcome.eligibleItems.length > 0
      ? Array.from(
          new Map(
            ruleOutcome.eligibleItems
              .filter((i) => Boolean(i.playerId))
              .map((i) => {
                const cleanGame = sanitizeLockSegment(i.gameId);
                const cleanPlayer = sanitizeLockSegment(i.playerId!);
                return [`${cleanGame}::${cleanPlayer}`, { cleanGame, cleanPlayer }];
              })
          ).values()
        )
      : options.playerId
        ? [
            {
              cleanGame: sanitizeLockSegment(options.gameId),
              cleanPlayer: sanitizeLockSegment(options.playerId),
            },
          ]
        : [];

  if (perUserLimit > 0 && perUserLimit <= COUPON_LOCK_SCAN_CAP) {
    const userKeys = Array.from({ length: perUserLimit }, (_, i) => `${code}__u__${cleanUid}__s${i}`);
    const playerKeyGroups = uniquePlayerTargets.map(({ cleanGame, cleanPlayer }) =>
      Array.from({ length: perUserLimit }, (_, i) => `${code}__p__${cleanGame}__${cleanPlayer}__s${i}`)
    );

    const [userSnaps, playerSnapGroups] = await Promise.all([
      Promise.all(userKeys.map((k) => tx.get(redemptionsCol.doc(k)))),
      Promise.all(playerKeyGroups.map((group) => Promise.all(group.map((k) => tx.get(redemptionsCol.doc(k)))))),
    ]);

    const freeUserIdx = userSnaps.findIndex(
      (s) => !s.exists || s.data()?.status === 'released'
    );
    if (freeUserIdx === -1) {
      throw failedPrecondition('Ya usaste ese cupón el máximo de veces permitido.');
    }
    reservationKeys.push(userKeys[freeUserIdx]);

    for (let g = 0; g < playerKeyGroups.length; g += 1) {
      const snaps = playerSnapGroups[g];
      const freePlayerIdx = snaps.findIndex(
        (s) => !s.exists || s.data()?.status === 'released'
      );
      if (freePlayerIdx === -1) {
        throw failedPrecondition(
          'Ese cupón ya se usó para recargar esa cuenta del juego el máximo de veces permitido.'
        );
      }
      reservationKeys.push(playerKeyGroups[g][freePlayerIdx]);
    }
  }

  return {
    coupon,
    discountUsd,
    ...(ruleOutcome.eligibleItems.length > 0
      ? {
          eligibleItemIds: ruleOutcome.eligibleItems.map((i) => i.itemId),
          eligibleSubtotalUsd: ruleOutcome.eligibleSubtotalUsd,
        }
      : {}),
    reservationKeys,
    applyWrites: (writeTx: FirebaseFirestore.Transaction) => {
      const ts = now();
      for (const key of reservationKeys) {
        writeTx.set(redemptionsCol.doc(key), {
          code,
          uid: options.uid,
          gameId: options.gameId,
          playerId: options.playerId ?? null,
          orderId: options.orderId,
          status: 'reserved',
          createdAt: ts,
          updatedAt: ts,
        });
      }
      writeTx.set(
        couponRef,
        {
          activeReservations: Math.max(0, activeReservations) + 1,
          updatedAt: ts,
        },
        { merge: true }
      );
    },
  };
}

/** Incrementa el contador de usos (idempotente cuando se pasan `reservationKeys`). */
export async function consume(
  code: string,
  options?: { orderId?: string; reservationKeys?: string[] }
): Promise<void> {
  const normalizedCode = code.trim().toUpperCase();
  const couponRef = coupons().doc(normalizedCode);
  const keys = (options?.reservationKeys ?? []).filter(Boolean);

  if (keys.length === 0) {
    await couponRef.set(
      { usageCount: FieldValue.increment(1), updatedAt: now() },
      { merge: true }
    );
    return;
  }

  const redemptionsCol = getRedemptionsCol();
  await db.runTransaction(async (tx) => {
    const [couponSnap, ...keySnaps] = await Promise.all([
      tx.get(couponRef),
      ...keys.map((key) => tx.get(redemptionsCol.doc(key))),
    ]);

    const anyAlreadyConsumed = keySnaps.some(
      (snap) => snap.exists && snap.data()?.status === 'consumed'
    );
    if (anyAlreadyConsumed) return;

    const hadReservation = keySnaps.some(
      (snap) =>
        snap.exists &&
        snap.data()?.status === 'reserved' &&
        (!options?.orderId || snap.data()?.orderId === options.orderId)
    );
    const ts = now();
    const currentUsage = Number(couponSnap.data()?.usageCount ?? 0);
    const currentActive = Number(couponSnap.data()?.activeReservations ?? 0);

    for (let i = 0; i < keys.length; i += 1) {
      const snap = keySnaps[i];
      if (!snap.exists || !options?.orderId || snap.data()?.orderId === options.orderId) {
        tx.set(
          redemptionsCol.doc(keys[i]),
          { status: 'consumed', updatedAt: ts },
          { merge: true }
        );
      }
    }

    tx.set(
      couponRef,
      {
        usageCount: currentUsage + 1,
        ...(hadReservation ? { activeReservations: Math.max(0, currentActive - 1) } : {}),
        updatedAt: ts,
      },
      { merge: true }
    );
  });
}

/** Libera una reserva de cupón cuando la orden se cancela o expira (idempotente). */
export async function releaseReservation(
  code: string,
  options: { orderId: string; reservationKeys?: string[] }
): Promise<void> {
  const keys = (options.reservationKeys ?? []).filter(Boolean);
  if (keys.length === 0) return;

  const normalizedCode = code.trim().toUpperCase();
  const couponRef = coupons().doc(normalizedCode);
  const redemptionsCol = getRedemptionsCol();

  await db.runTransaction(async (tx) => {
    const [couponSnap, ...keySnaps] = await Promise.all([
      tx.get(couponRef),
      ...keys.map((key) => tx.get(redemptionsCol.doc(key))),
    ]);

    const matchingReserved = keySnaps
      .map((snap, idx) => ({ snap, key: keys[idx] }))
      .filter(
        ({ snap }) =>
          snap.exists &&
          snap.data()?.status === 'reserved' &&
          snap.data()?.orderId === options.orderId
      );
    if (matchingReserved.length === 0) return;

    const ts = now();
    const currentActive = Number(couponSnap.data()?.activeReservations ?? 0);
    for (const { key } of matchingReserved) {
      tx.set(
        redemptionsCol.doc(key),
        { status: 'released', updatedAt: ts },
        { merge: true }
      );
    }
    tx.set(
      couponRef,
      {
        activeReservations: Math.max(0, currentActive - 1),
        updatedAt: ts,
      },
      { merge: true }
    );
  });
}

export async function list(): Promise<Coupon[]> {
  const snap = await coupons().orderBy('createdAt', 'desc').limit(200).get();
  return snap.docs.map((doc) => ({ code: doc.id, ...doc.data() }) as Coupon);
}
