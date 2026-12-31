/**
 * Carrito global sincronizado entre dispositivos (`userCarts/{uid}`).
 *
 * Regla estricta de TTL:
 *   `expiresAt = createdAt + 24h`.
 *   Mientras el carrito siga vigente y no se vacíe, las actualizaciones
 *   conservan el `createdAt` y `expiresAt` originales (no se extiende
 *   indefinidamente un carrito abandonado).
 */
import { z } from 'zod';
import { Timestamp, db, now, userCarts } from '../config/firebase';
import { log } from '../lib/logger';

export const CART_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CART_ITEMS = 15;
export const MAX_CART_LINE_QTY = 10;
export const MAX_CART_ACCOUNTS = 15;

const stringRecordSchema = (maxKeys: number, maxKeyLen: number, maxValLen: number) =>
  z
    .record(z.string().min(1).max(maxKeyLen), z.string().max(maxValLen))
    .refine((obj) => Object.keys(obj).length <= maxKeys, {
      message: `Máximo ${maxKeys} campos permitidos.`,
    });

const verifiedProfileSchema = z
  .object({
    uid: z.string().max(40),
    nickname: z.string().max(100),
    level: z.number().int().min(0).max(500).nullable().optional(),
    region: z.string().max(40).nullable().optional(),
    regionLabel: z.string().max(80).optional(),
    likes: z.number().min(0).max(100_000_000).optional(),
    rank: z.number().nullable().optional(),
    rankPoints: z.number().nullable().optional(),
    csRank: z.number().nullable().optional(),
    csRankingPoints: z.number().nullable().optional(),
    primeLevel: z.number().nullable().optional(),
    avatarId: z.number().nullable().optional(),
    avatarUrl: z.string().max(500).nullable().optional(),
    avatarFallbackUrl: z.string().max(500).nullable().optional(),
    createdAt: z.string().max(64).nullable().optional(),
    accountAgeLabel: z.string().max(80).nullable().optional(),
    lastLoginAt: z.string().max(64).nullable().optional(),
    lastLoginLabel: z.string().max(80).nullable().optional(),
    clan: z
      .object({
        name: z.string().max(80),
        level: z.number().nullable().optional(),
      })
      .nullable()
      .optional(),
    pet: z
      .object({
        id: z.number(),
        level: z.number().nullable().optional(),
        imageUrl: z.string().max(500),
        fallbackUrl: z.string().max(500),
      })
      .nullable()
      .optional(),
    signature: z.string().max(240).nullable().optional(),
    ownedLevelUpTiers: z.array(z.number().int().min(1).max(100)).max(20).optional(),
  })
  .nullable()
  .optional();

export const syncedCartItemSchema = z.object({
  lineId: z.string().min(1).max(320).optional(),
  gameId: z.string().min(1).max(80),
  gameName: z.string().min(1).max(120),
  gameSlug: z.string().min(1).max(120),
  gameImage: z.string().max(500).default(''),
  productId: z.string().min(1).max(120),
  productName: z.string().min(1).max(160),
  unitPriceUsd: z.number().finite().min(0).max(100_000),
  quantity: z.coerce.number().int().min(1).max(MAX_CART_LINE_QTY),
  maxQuantity: z.coerce.number().int().min(1).max(MAX_CART_LINE_QTY),
  fulfillmentType: z.enum(['auto', 'manual']),
  manualFlow: z.enum(['notify', 'whatsapp', 'phone']).nullable().optional(),
  providerFamily: z.enum(['topup', 'gift_card', 'game_key', 'streaming', 'ia']).optional(),
  requiresDeliveryEmail: z.boolean().optional(),
  requiresPlayerData: z.boolean().optional(),
  playerId: z.string().max(120).optional(),
  serverId: z.string().max(120).optional(),
  playerNickname: z.string().max(100).optional(),
  playerFields: stringRecordSchema(12, 40, 120).optional(),
  verified: z.boolean().optional(),
  verifiedRegion: z.string().max(80).nullable().optional(),
  verifiedProfile: verifiedProfileSchema,
  deliveryEmail: z.string().max(120).optional(),
  targetEmail: z.string().max(120).optional(),
  contactPhone: z.string().max(40).optional(),
  manualData: stringRecordSchema(10, 40, 300).optional(),
});

export const syncedCartAccountSchema = z.object({
  playerId: z.string().max(120).default(''),
  serverId: z.string().max(120).default(''),
  playerNickname: z.string().max(100).default(''),
  playerFields: stringRecordSchema(12, 40, 120).default({}),
  verified: z.boolean().default(false),
  verifiedRegion: z.string().max(80).nullable().optional(),
  verifiedProfile: verifiedProfileSchema,
  deliveryEmail: z.string().max(120).default(''),
  targetEmail: z.string().max(120).default(''),
  contactPhone: z.string().max(40).default(''),
  manualData: stringRecordSchema(10, 40, 300).default({}),
});

export const saveUserCartSchema = z.object({
  items: z.array(syncedCartItemSchema).max(MAX_CART_ITEMS),
  accountsByGame: z
    .record(z.string().min(1).max(80), syncedCartAccountSchema)
    .refine((obj) => Object.keys(obj).length <= MAX_CART_ACCOUNTS, {
      message: `Máximo ${MAX_CART_ACCOUNTS} cuentas permitidas.`,
    })
    .default({}),
});

export type SyncedCartItem = z.infer<typeof syncedCartItemSchema>;
export type SyncedCartAccount = z.infer<typeof syncedCartAccountSchema>;

export interface SyncedCartPayload {
  items: SyncedCartItem[];
  accountsByGame: Record<string, SyncedCartAccount>;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

function toMillis(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value && typeof value === 'object') {
    if ('toMillis' in value && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
      return (value as { toMillis: () => number }).toMillis();
    }
    if ('_seconds' in value && typeof (value as { _seconds?: unknown })._seconds === 'number') {
      const s = (value as { _seconds: number; _nanoseconds?: number })._seconds;
      const ns = (value as { _nanoseconds?: number })._nanoseconds ?? 0;
      return s * 1000 + Math.floor(ns / 1e6);
    }
    if ('seconds' in value && typeof (value as { seconds?: unknown }).seconds === 'number') {
      const s = (value as { seconds: number; nanoseconds?: number }).seconds;
      const ns = (value as { nanoseconds?: number }).nanoseconds ?? 0;
      return s * 1000 + Math.floor(ns / 1e6);
    }
  }
  return null;
}

export async function getUserCart(
  uid: string
): Promise<{ cart: SyncedCartPayload | null; expired: boolean }> {
  const ref = userCarts().doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    return { cart: null, expired: false };
  }

  const data = (snap.data() ?? {}) as Record<string, unknown>;
  const nowMs = Date.now();
  const createdAtMs = toMillis(data.createdAt) ?? nowMs;
  const updatedAtMs = toMillis(data.updatedAt) ?? createdAtMs;
  const expiresAtMs = toMillis(data.expiresAt) ?? createdAtMs + CART_TTL_MS;
  const rawItems = Array.isArray(data.items) ? (data.items as SyncedCartItem[]) : [];

  if (expiresAtMs <= nowMs) {
    await ref.delete().catch((err) => {
      log.warn('No se pudo eliminar carrito vencido en GET /cart', {
        uid,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return { cart: null, expired: true };
  }

  if (rawItems.length === 0) {
    await ref.delete().catch(() => undefined);
    return { cart: null, expired: false };
  }

  return {
    cart: {
      items: rawItems.slice(0, MAX_CART_ITEMS),
      accountsByGame:
        data.accountsByGame && typeof data.accountsByGame === 'object'
          ? (data.accountsByGame as Record<string, SyncedCartAccount>)
          : {},
      createdAt: createdAtMs,
      updatedAt: updatedAtMs,
      expiresAt: expiresAtMs,
    },
    expired: false,
  };
}

export async function saveUserCart(
  uid: string,
  input: z.infer<typeof saveUserCartSchema>
): Promise<{ cart: SyncedCartPayload | null }> {
  const ref = userCarts().doc(uid);

  if (input.items.length === 0) {
    await ref.delete().catch(() => undefined);
    return { cart: null };
  }

  const clampedItems = input.items.slice(0, MAX_CART_ITEMS).map((item) => {
    const maxQ = Math.max(1, Math.min(MAX_CART_LINE_QTY, item.maxQuantity));
    return {
      ...item,
      maxQuantity: maxQ,
      quantity: Math.max(1, Math.min(maxQ, item.quantity)),
    };
  });

  const activeGameIds = new Set(clampedItems.map((i) => i.gameId));
  const filteredAccounts: Record<string, SyncedCartAccount> = {};
  for (const [gid, acc] of Object.entries(input.accountsByGame ?? {})) {
    if (activeGameIds.has(gid)) {
      filteredAccounts[gid] = acc;
    }
  }

  const result = await db.runTransaction(async (tx) => {
    const existingSnap = await tx.get(ref);
    const nowMs = Date.now();
    let createdAtMs = nowMs;
    let expiresAtMs = nowMs + CART_TTL_MS;

    if (existingSnap.exists) {
      const existingData = (existingSnap.data() ?? {}) as Record<string, unknown>;
      const existingCreated = toMillis(existingData.createdAt);
      const existingExpires =
        toMillis(existingData.expiresAt) ??
        (existingCreated !== null ? existingCreated + CART_TTL_MS : null);
      const existingItems = Array.isArray(existingData.items) ? existingData.items : [];

      // Ventana fija de 24h: sólo se conserva si sigue vigente y tenía ítems.
      if (
        existingItems.length > 0 &&
        existingCreated !== null &&
        existingExpires !== null &&
        existingExpires > nowMs
      ) {
        createdAtMs = existingCreated;
        expiresAtMs = existingExpires;
      }
    }

    tx.set(ref, {
      uid,
      items: clampedItems,
      accountsByGame: filteredAccounts,
      createdAt: Timestamp.fromMillis(createdAtMs),
      updatedAt: Timestamp.fromMillis(nowMs),
      expiresAt: Timestamp.fromMillis(expiresAtMs),
    });

    return {
      items: clampedItems,
      accountsByGame: filteredAccounts,
      createdAt: createdAtMs,
      updatedAt: nowMs,
      expiresAt: expiresAtMs,
    };
  });

  return { cart: result };
}

export async function deleteUserCart(uid: string): Promise<void> {
  if (!uid) return;
  try {
    await userCarts().doc(uid).delete();
  } catch (err) {
    log.warn('No se pudo eliminar carrito del usuario', {
      uid,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Purga en lotes los carritos cuyo `expiresAt <= now` (usado por `expireOrders`). */
export async function cleanupExpiredCarts(limit = 100): Promise<number> {
  const snap = await userCarts().where('expiresAt', '<=', now()).limit(limit).get();
  if (snap.empty) return 0;

  await Promise.all(snap.docs.map((doc) => doc.ref.delete().catch(() => undefined)));
  return snap.size;
}
