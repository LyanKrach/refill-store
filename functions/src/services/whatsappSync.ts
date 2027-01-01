/**
 * Sincronización de órdenes desde RefillBot (WhatsApp) hacia la plataforma Web.
 *
 * Responsabilidades (Tarea D):
 *  - Autenticar el webhook `POST /api/orders/sync-whatsapp` mediante comparación
 *    en tiempo constante de `x-api-secret` contra `SYNC_SECRET_KEY`.
 *  - Normalizar teléfonos venezolanos (`@s.whatsapp.net` -> `+584...` / `04...`)
 *    y vincular con usuarios registrados en la Web por teléfono o `playerId`.
 *  - Guardar/actualizar el documento en `orders/wa_${referencia}` unificando el
 *    esquema de negocio (Tarea B) con el esquema nativo `Order` del panel Web.
 *  - Incrementar atómicamente (`FieldValue.increment(montoUsd)`) el gasto
 *    acumulado del cliente, recalcular su nivel de membresía (`hierro` -> `diamante`)
 *    y registrar las métricas diarias de forma estrictamente idempotente
 *    (`metricsAccounted: true`).
 */
import { timingSafeEqual } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import {
  db,
  now,
  orders,
  paymentRefs,
  privateWhatsappSyncConfigDoc,
  users,
} from '../config/firebase';
import { syncSecretKey } from '../config/env';
import { failedPrecondition, invalidArgument, unauthenticated } from '../lib/errors';
import { normalizeReference, slugify } from '../lib/ids';
import { getPhoneLookupVariants, isLidIdentifier, normalizeWhatsappPhoneE164 } from '../lib/phone';
import { log } from '../lib/logger';
import { round } from '../lib/money';
import { resolveManualCatalogCost } from './manualCatalogCosts';
import * as tiers from '../lib/tiers';
import * as stats from './stats';
import { sendOrderEmail } from './orderEmails';
import { activeLadder } from './users';
import { getConfig } from './settings';
import * as bankLedgerService from './bankLedger';
import type {
  DispatchCallResult,
  Order,
  OrderBusinessEstado,
  OrderStatus,
  OrderSubOrden,
  UserProfile,
} from '../types/models';

const subOrdenSchema = z.object({
  product_id: z.union([z.number(), z.string()]),
  package_id: z.union([z.number(), z.string()]).optional(),
  provider_game_id: z.union([z.number(), z.string()]).nullable().optional(),
  provider: z.string().trim().optional(),
  idempotency_key: z.string().nullable().optional(),
  is_fallback: z.boolean().optional(),
  costo: z.number().nullable().optional(),
  player_id: z.string().nullable().optional(),
  server_id: z.string().nullable().optional(),
  player_name: z.string().nullable().optional(),
  exito: z.boolean(),
  order_id: z.union([z.number(), z.string()]).nullable().optional(),
  status: z.string(),
  error: z.string().nullable().optional(),
  httpStatus: z.number().nullable().optional(),
  pendiente: z.boolean().optional(),
  intentos: z.number().optional(),
  timestamp: z.string(),
});

const dispatchCallSyncSchema = z.object({
  packageId: z.union([z.number(), z.string()]),
  providerGameId: z.union([z.number(), z.string()]).nullable().optional(),
  provider: z.string().trim().optional(),
  index: z.number().int().nonnegative().optional(),
  status: z.enum(['pending', 'processing', 'success', 'error']).optional(),
  providerOrderId: z.string().nullable().optional(),
  providerStatus: z.string().nullable().optional(),
  playerName: z.string().nullable().optional(),
  playerId: z.string().nullable().optional(),
  serverId: z.string().nullable().optional(),
  playerNickname: z.string().nullable().optional(),
  costUsd: z.number().nonnegative().nullable().optional(),
  providerReference: z.string().nullable().optional(),
  idempotencyKey: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  pendingReason: z.string().nullable().optional(),
  httpStatus: z.number().nullable().optional(),
  attempts: z.number().int().nonnegative().optional(),
});

export const whatsappSyncPayloadSchema = z.object({
  orderId: z.string().min(1).optional(),
  code: z.string().min(1).optional(),
  referencia: z.string().min(4),
  canal: z.enum(['WHATSAPP', 'WEB']).default('WHATSAPP'),
  origen: z.enum(['WHATSAPP', 'WEB']).default('WHATSAPP'),
  clienteContacto: z.string().optional().default(''),
  clienteNombre: z.string().nullable().optional(),
  customerName: z.string().nullable().optional(),
  chatJid: z.string().nullable().optional(),
  juego: z.string().min(1),
  gameId: z.string().optional(),
  paqueteNombre: z.string().min(1),
  productId: z.string().optional(),
  productIds: z.array(z.union([z.number(), z.string()])).optional().default([]),
  catalogItemIds: z.array(z.string().trim().min(1)).optional(),
  dispatchCalls: z.array(dispatchCallSyncSchema).optional(),
  provider: z.string().trim().optional(),
  providerGameId: z.union([z.number(), z.string()]).nullable().optional(),
  productAmount: z.number().nullable().optional(),
  productBonus: z.number().nullable().optional(),
  quantity: z.number().int().positive().optional(),
  playerId: z.string().optional().default(''),
  montoBs: z.number().nonnegative(),
  tasaBcv: z.number().positive(),
  montoUsd: z.number().nonnegative().optional(),
  costoProveedorUsd: z.number().nonnegative().optional().default(0),
  gananciaNetaUsd: z.number().optional(),
  tipoDespacho: z.enum(['AUTOMATICO', 'MANUAL']).default('AUTOMATICO'),
  estado: z
    .string()
    .trim()
    .min(1)
    .default('COMPLETADO')
    .transform((value): OrderBusinessEstado => {
      if (
        value === 'COMPLETADO' ||
        value === 'ENTREGA_PARCIAL_COMBO' ||
        value === 'REVISION_MANUAL' ||
        value === 'PAGO_VALIDADO' ||
        value === 'DESPACHANDO_CENTRALONE' ||
        value === 'DESPACHANDO_CENTRAL_ONE' ||
        value === 'DESPACHANDO_MANUAL'
      ) {
        return value;
      }
      if (value.startsWith('DESPACHANDO_')) {
        return 'DESPACHANDO_MANUAL';
      }
      return 'COMPLETADO';
    }),
  status: z
    .enum([
      'awaiting_payment',
      'payment_rejected',
      'paid',
      'dispatching',
      'completed',
      'awaiting_manual',
      'in_review',
      'failed',
      'cancelled',
      'refunded',
      'expired',
    ])
    .optional(),
  subOrdenes: z.array(subOrdenSchema).optional().default([]),
  errorMessage: z.string().nullable().optional(),
  providerError: z.string().nullable().optional(),
  customerNote: z.string().nullable().optional(),
  adminNote: z.string().nullable().optional(),
  /** Sobrante / excedente pagado en Bs por encima del paquete (informativo, no altera profitUsd). */
  sobranteBs: z.number().nonnegative().nullable().optional(),
  overpaymentBs: z.number().nonnegative().nullable().optional(),
  /** Respuesta cruda del proveedor (Pabilo) para reservar también sus candados canónicos. */
  providerResponse: z.record(z.unknown()).nullable().optional(),
  /** Identificadores canónicos que el bot puede reenviar en el payload. */
  bankReferenceId: z.union([z.number(), z.string()]).nullable().optional(),
  bank_reference_id: z.union([z.number(), z.string()]).nullable().optional(),
  pabiloPaymentId: z.union([z.number(), z.string()]).nullable().optional(),
  userBankPaymentId: z.union([z.number(), z.string()]).nullable().optional(),
  userId: z.string().nullable().optional(),
  bankSnapshot: z
    .object({
      code: z.string().optional(),
      name: z.string().optional(),
      idNumber: z.string().optional(),
      phone: z.string().optional(),
    })
    .optional(),
});

export type WhatsappSyncPayload = z.infer<typeof whatsappSyncPayloadSchema>;

let cachedFirestoreSecret: { value: string; expiresAt: number } | null = null;

function safeSecretEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

async function resolveExpectedSyncSecret(): Promise<string> {
  const fromEnv = syncSecretKey();
  if (fromEnv) return fromEnv;

  if (cachedFirestoreSecret && cachedFirestoreSecret.expiresAt > Date.now()) {
    return cachedFirestoreSecret.value;
  }

  try {
    const snap = await privateWhatsappSyncConfigDoc().get();
    const secret = String(snap.data()?.secretKey ?? '').trim();
    cachedFirestoreSecret = { value: secret, expiresAt: Date.now() + 30_000 };
    return secret;
  } catch (err) {
    log.warn('No se pudo leer privateConfig/whatsappSync', {
      error: err instanceof Error ? err.message : String(err),
    });
    return '';
  }
}

/** Verifica `x-api-secret` contra `SYNC_SECRET_KEY` (o `privateConfig/whatsappSync`). */
export async function verifySyncSecret(headerSecret: string | undefined): Promise<void> {
  const expected = await resolveExpectedSyncSecret();
  if (!expected) {
    throw unauthenticated('Credencial de sincronización inválida (x-api-secret).');
  }
  const received = (headerSecret ?? '').trim();
  if (!received || !safeSecretEquals(received, expected)) {
    throw unauthenticated('Credencial de sincronización inválida (x-api-secret).');
  }
}

export const ADMIN_FALLBACK_UID = 'R54P6h2PuIVLNlpqBCmoNYUJ5gH3';
export const ADMIN_FALLBACK_EMAIL = 'soporterefillstore@gmail.com';

export function isAdminUserProfile(
  user: (Partial<UserProfile> & { uid?: string | null }) | null | undefined
): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.uid === ADMIN_FALLBACK_UID) return true;
  const email = String(user.email ?? '').trim().toLowerCase();
  return email === ADMIN_FALLBACK_EMAIL;
}

function sanitizeGuestCustomerName(
  candidates: Array<string | null | undefined>
): string {
  for (const raw of candidates) {
    const clean = String(raw ?? '').trim();
    if (!clean) continue;
    const low = clean.toLowerCase();
    if (
      low === 'administrador' ||
      low === 'admin' ||
      low === ADMIN_FALLBACK_EMAIL ||
      low === 'desconocido'
    ) {
      continue;
    }
    return clean;
  }
  return 'Cliente WhatsApp';
}

export function extractOrderPhoneNormalized(order: Partial<Order> | null | undefined): string | null {
  if (!order) return null;
  const uidPhone =
    typeof order.uid === 'string' && order.uid.startsWith('whatsapp:')
      ? order.uid.slice('whatsapp:'.length)
      : null;
  const rawCandidates = [
    order.customerPhoneNormalized,
    order.customerPhone,
    order.contactPhone,
    order.clienteContacto,
    uidPhone,
  ];
  for (const raw of rawCandidates) {
    const normalized = normalizeWhatsappPhoneE164(raw);
    if (normalized) return normalized;
  }
  return null;
}

export interface WhatsappGuestStats {
  completedOrders: number;
  totalSpentUsd: number;
  phoneNormalized: string | null;
}

export async function getWhatsappGuestStatsForOrder(
  order: Partial<Order> & { id?: string }
): Promise<WhatsappGuestStats> {
  const phoneNormalized = extractOrderPhoneNormalized(order);
  const currentUsd = round(Number(order.pricing?.totalUsd ?? order.montoUsd ?? 0) || 0, 2);
  if (!phoneNormalized) {
    const completed = order.status === 'completed';
    return {
      completedOrders: completed ? 1 : 0,
      totalSpentUsd: completed ? currentUsd : 0,
      phoneNormalized: null,
    };
  }

  const variants = getPhoneLookupVariants(phoneNormalized).slice(0, 10);
  const queries: Array<Promise<FirebaseFirestore.QuerySnapshot>> = [
    orders().where('customerPhoneNormalized', '==', phoneNormalized).get(),
    orders().where('uid', '==', `whatsapp:${phoneNormalized}`).get(),
  ];
  if (variants.length > 0) {
    queries.push(orders().where('clienteContacto', 'in', variants).get());
  }

  const snapshots = await Promise.all(queries.map((q) => q.catch(() => null)));
  const seen = new Map<string, Partial<Order>>();

  for (const snap of snapshots) {
    if (!snap) continue;
    for (const doc of snap.docs) {
      if (!seen.has(doc.id)) {
        seen.set(doc.id, doc.data() as Partial<Order>);
      }
    }
  }
  if (order.id && !seen.has(order.id)) {
    seen.set(order.id, order);
  }

  let completedOrders = 0;
  let totalSpentUsd = 0;
  for (const ord of seen.values()) {
    const ordPhone = extractOrderPhoneNormalized(ord);
    if (ordPhone !== phoneNormalized) continue;
    if (ord.status !== 'completed') continue;
    completedOrders += 1;
    totalSpentUsd = round(totalSpentUsd + (Number(ord.pricing?.totalUsd ?? ord.montoUsd ?? 0) || 0), 2);
  }

  return {
    completedOrders,
    totalSpentUsd,
    phoneNormalized,
  };
}

export interface NormalizedWhatsappPhone {
  e164: string;
  local: string | null;
  digits: string;
  candidates: string[];
  isValid?: boolean;
  isLid?: boolean;
}

/**
 * Normaliza un JID o teléfono de WhatsApp (`584141234567@s.whatsapp.net`,
 * `0414-1234567`, `+58 414 1234567`) al formato venezolano E.164 (`+584...`)
 * y nacional (`04...`). Rechaza explícitamente `@lid` o valores vacíos.
 */
export function normalizeWhatsappPhone(raw: string | null | undefined): NormalizedWhatsappPhone {
  const isLid = isLidIdentifier(raw);
  const e164 = normalizeWhatsappPhoneE164(raw);
  if (!e164) {
    return { e164: '', local: null, digits: '', candidates: [], isValid: false, isLid };
  }

  const digits = e164.slice(1);
  const local = e164.startsWith('+58') && e164.length === 13 ? `0${e164.slice(3)}` : null;
  const candidates = getPhoneLookupVariants(e164);

  return { e164, local, digits, candidates, isValid: true, isLid: false };
}

/**
 * Mapeo temporal de retrocompatibilidad para IDs numéricos legados de Free Fire
 * hacia sus UUIDs oficiales en Central One API v1 (mientras todas las copias del
 * bot emiten UUIDs directamente).
 */
const LEGACY_FREE_FIRE_PKG_TO_CENTRAL_ONE_UUID: Record<string, string> = {
  '6': 'e7d8be5d-de17-4731-a3a0-9c6554c5ca78',
  '3': 'bb0a8212-916e-4c9a-ad22-170fa9732734',
  '5': '0cbc02a5-2e65-41d3-899e-917abd1a2dd1',
  '2': 'afad588d-54f9-4227-9c0b-9889a9135370',
  '1': '72b92180-b858-41fc-8e9d-bc402c16db80',
  '4': 'e839259e-79e5-474e-b6e8-0c83f876ac6a',
  nivel_6: '00147efa-cc79-4767-8306-9b5dc45e2757',
  nivel_10: '0d351e69-6360-42bc-9b83-94de2c26b4be',
  nivel_15: '3e2b9bd8-2293-4bd4-8978-316603eec328',
  nivel_20: '549739d0-f988-4d5d-9b18-5357bd8de9fa',
  nivel_25: 'a9093b52-a726-4e9d-be8d-994df6ccd870',
  nivel_30: '5d18dc6d-98be-45c4-a472-68266f6a3c9d',
};

function normalizeWhatsappProvider(
  rawProvider: string | null | undefined,
  tipoDespacho: 'AUTOMATICO' | 'MANUAL'
): 'centralone' | 'manual' {
  if (tipoDespacho === 'MANUAL') return 'manual';
  const normalized = String(rawProvider ?? '').trim().toLowerCase();
  if (normalized === 'manual') return 'manual';
  // Todo despacho automático de WhatsApp opera exclusivamente vía Central One.
  return 'centralone';
}

function resolveWhatsappPackageId(
  rawPkgId: number | string | null | undefined,
  gameId: string
): number | string | null {
  if (rawPkgId === null || rawPkgId === undefined) return null;
  const asString = String(rawPkgId).trim();
  if (!asString) return null;
  if (gameId === 'free-fire' || gameId === 'freefire-id') {
    const mapped = LEGACY_FREE_FIRE_PKG_TO_CENTRAL_ONE_UUID[asString];
    if (mapped) return mapped;
  }
  return asString;
}

function mapEstadoToWebStatus(
  estado: OrderBusinessEstado,
  tipoDespacho: 'AUTOMATICO' | 'MANUAL'
): OrderStatus {
  switch (estado) {
    case 'COMPLETADO':
      return 'completed';
    case 'DESPACHANDO_CENTRALONE':
    case 'DESPACHANDO_CENTRAL_ONE':
    case 'DESPACHANDO_MANUAL':
      return 'dispatching';
    case 'ENTREGA_PARCIAL_COMBO':
      return 'in_review';
    case 'REVISION_MANUAL':
      return tipoDespacho === 'MANUAL' ? 'awaiting_manual' : 'in_review';
    case 'PAGO_VALIDADO':
    default:
      return 'paid';
  }
}

function inferGameId(juego: string, explicitGameId?: string): string {
  if (explicitGameId && explicitGameId.trim()) return explicitGameId.trim();
  const low = juego.toLowerCase();
  if (low.includes('free fire')) return 'free-fire';
  if (low.includes('blood strike')) return 'blood-strike';
  if (low.includes('call of duty') || low.includes('cod')) return 'call-of-duty';
  if (low.includes('roblox')) return 'roblox';
  if (low.includes('mobile legends')) return 'mobile-legends';
  return slugify(juego) || 'otros';
}

/**
 * Busca si el comprador de WhatsApp tiene cuenta registrada en la Web App
 * coincidiendo por teléfono normalizado (`+58...` / `04...`) o por `playerId`.
 * Nunca hace fallback a cuentas de administrador ni usa `explicitUserId` de admin.
 */
export async function resolveWebUserForWhatsappOrder(params: {
  explicitUserId?: string | null;
  phoneRaw?: string | null;
  playerId?: string | null;
}): Promise<UserProfile | null> {
  const phone = normalizeWhatsappPhone(params.phoneRaw);
  const normalizedPhone = phone.e164 || null;

  if (params.explicitUserId && !params.explicitUserId.startsWith('whatsapp:')) {
    const explicitSnap = await users().doc(params.explicitUserId).get();
    if (explicitSnap.exists) {
      const explicitUser = {
        uid: explicitSnap.id,
        ...(explicitSnap.data() as Omit<UserProfile, 'uid'>),
      };
      if (!isAdminUserProfile(explicitUser)) {
        const userPhone = normalizeWhatsappPhoneE164(
          explicitUser.phoneNormalized ?? explicitUser.phone ?? null
        );
        if (!normalizedPhone || !userPhone || userPhone === normalizedPhone) {
          return explicitUser;
        }
      }
    }
  }

  if (normalizedPhone && phone.candidates.length > 0) {
    const queryCandidates = phone.candidates.slice(0, 10);
    const [byPhoneNorm, byLegacyPhone] = await Promise.all([
      users().where('phoneNormalized', '==', normalizedPhone).limit(5).get(),
      users().where('phone', 'in', queryCandidates).limit(5).get(),
    ]);
    const matchedDocs = [...byPhoneNorm.docs, ...byLegacyPhone.docs];
    const nonAdmin = matchedDocs.find((doc) => {
      const candidate = { uid: doc.id, ...(doc.data() as Omit<UserProfile, 'uid'>) };
      return !isAdminUserProfile(candidate);
    });
    if (nonAdmin) {
      return { uid: nonAdmin.id, ...(nonAdmin.data() as Omit<UserProfile, 'uid'>) };
    }
  }

  // Seguridad C-2: NO se atribuyen órdenes ni excedentes por `playerId` ni por
  // `collectionGroup('playerIds')`, porque los Player IDs son públicos y cualquiera
  // podría guardar el ID de otra persona para secuestrar sus órdenes/RefillCoins.
  // Solo se atribuye por `explicitUserId` (validado) o teléfono único en `PATCH /api/me`.
  return null;
}

export interface SyncWhatsappResult {
  orderId: string;
  code: string;
  status: OrderStatus;
  estado: OrderBusinessEstado;
  matchedUserId: string | null;
  metricsAccountedNow: boolean;
  newTier: string | null;
}

interface ExistingWhatsappOrderResolution {
  orderId: string;
  existingRef: string | null;
}

function isWhatsappOrderData(data: Partial<Order> | undefined, docId: string): boolean {
  return (
    docId.startsWith('wa_') ||
    data?.canal === 'WHATSAPP' ||
    data?.origen === 'WHATSAPP' ||
    Boolean(data?.uid && data.uid.startsWith('whatsapp:'))
  );
}

function extractOrderReference(data: Partial<Order> | undefined): string | null {
  const candidates = [data?.referencia, data?.payment?.reference];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) {
      return cand.trim();
    }
  }
  return null;
}

/**
 * Candados canónicos (`pabilo_id_*` / `bank_ref_*`) que traiga la respuesta o
 * el payload del bot. Se reservan junto con la referencia para que una orden
 * web no pueda reutilizar el mismo movimiento con otra variante.
 */
function canonicalLockIdsFromProvider(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const root = raw as Record<string, unknown>;
  const data = (root.data && typeof root.data === 'object' ? root.data : root) as Record<
    string,
    unknown
  >;
  const nested = (
    data.user_bank_payment && typeof data.user_bank_payment === 'object'
      ? data.user_bank_payment
      : data.userBankPayment && typeof data.userBankPayment === 'object'
        ? data.userBankPayment
        : null
  ) as Record<string, unknown> | null;

  const ids = new Set<string>();
  const movementId = nested
    ? (nested.id ?? nested.payment_id ?? nested.movement_id)
    : (data.id ??
      data.pabilo_id ??
      data.user_bank_payment_id ??
      data.payment_id ??
      data.movement_id);
  if (typeof movementId === 'number' && Number.isFinite(movementId)) {
    ids.add(`pabilo_id_${String(movementId)}`);
  } else if (typeof movementId === 'string' && movementId.trim()) {
    ids.add(`pabilo_id_${movementId.trim().replace(/[^\w.-]/g, '_')}`);
  }

  const bankReferenceId =
    nested?.bank_reference_id ??
    nested?.bankReferenceId ??
    data.bank_reference_id ??
    data.bankReferenceId;
  if (typeof bankReferenceId === 'string' || typeof bankReferenceId === 'number') {
    const canonical = normalizeReference(String(bankReferenceId));
    if (canonical) ids.add(`bank_ref_${canonical}`);
  }
  return [...ids];
}

/**
 * Resuelve una orden de WhatsApp preexistente evitando duplicados por ceros a la izquierda
 * en la referencia (p. ej. `wa_008356539220` vs `wa_8356539220`) o por código `WA-...`.
 */
async function resolveExistingWhatsappOrder(params: {
  explicitOrderId: string | null;
  rawDigits: string;
  cleanRef: string;
  lookupCode: string;
  explicitCode: string | null;
}): Promise<ExistingWhatsappOrderResolution | null> {
  const { explicitOrderId, rawDigits, cleanRef, lookupCode, explicitCode } = params;
  const candidateRefs = Array.from(
    new Set([rawDigits, cleanRef].filter((r) => r.length >= 4))
  );

  // 1) Búsqueda directa por docId en `orders` (explícito, sin ceros y con ceros iniciales)
  const candidateOrderIds = Array.from(
    new Set(
      [
        explicitOrderId,
        `wa_${cleanRef}`,
        rawDigits.length >= 4 ? `wa_${rawDigits}` : null,
      ].filter((id): id is string => Boolean(id))
    )
  );
  for (const id of candidateOrderIds) {
    const snap = await orders().doc(id).get();
    if (snap.exists) {
      const data = snap.data() as Partial<Order> | undefined;
      return { orderId: snap.id, existingRef: extractOrderReference(data) };
    }
  }

  // 2) Búsqueda directa por docId en `paymentRefs` (con y sin ceros iniciales)
  for (const ref of candidateRefs) {
    const prefSnap = await paymentRefs().doc(ref).get();
    if (!prefSnap.exists) continue;
    const prefData = prefSnap.data() as { orderId?: string } | undefined;
    if (typeof prefData?.orderId === 'string' && prefData.orderId.trim()) {
      const ordSnap = await orders().doc(prefData.orderId.trim()).get();
      if (ordSnap.exists) {
        const ordData = ordSnap.data() as Partial<Order> | undefined;
        return {
          orderId: ordSnap.id,
          existingRef: extractOrderReference(ordData) ?? ref,
        };
      }
    }
  }

  // 3) Consulta en `orders` por `referencia` o `payment.reference`
  if (candidateRefs.length > 0) {
    try {
      const [byRefSnap, byPayRefSnap] = await Promise.all([
        orders().where('referencia', 'in', candidateRefs).limit(5).get(),
        orders().where('payment.reference', 'in', candidateRefs).limit(5).get(),
      ]);
      const docs = [...byRefSnap.docs, ...byPayRefSnap.docs];
      const waDoc = docs.find((d) => isWhatsappOrderData(d.data() as Partial<Order>, d.id));
      const matched =
        waDoc ??
        docs.find((d) => {
          const r = extractOrderReference(d.data() as Partial<Order>);
          return Boolean(r && normalizeReference(r) === cleanRef);
        });
      if (matched) {
        const data = matched.data() as Partial<Order> | undefined;
        return { orderId: matched.id, existingRef: extractOrderReference(data) };
      }
    } catch (err) {
      log.warn('Búsqueda por referencia en orders omitida en sync WhatsApp', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 4) Consulta en `orders` por `code` (`WA-...`) validando coincidencia de referencia normalizada
  if (lookupCode) {
    try {
      const byCodeSnap = await orders().where('code', '==', lookupCode).limit(10).get();
      for (const doc of byCodeSnap.docs) {
        const data = doc.data() as Partial<Order>;
        if (!isWhatsappOrderData(data, doc.id)) continue;
        const docRef = extractOrderReference(data);
        if (docRef) {
          if (normalizeReference(docRef) === cleanRef) {
            return { orderId: doc.id, existingRef: docRef };
          }
        } else if (explicitCode && data.code === explicitCode) {
          return { orderId: doc.id, existingRef: null };
        }
      }
    } catch (err) {
      log.warn('Búsqueda por code en orders omitida en sync WhatsApp', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // 5) Consulta en `paymentRefs` por `orderCode`
    try {
      const prefByCodeSnap = await paymentRefs().where('orderCode', '==', lookupCode).limit(10).get();
      for (const prefDoc of prefByCodeSnap.docs) {
        const prefData = prefDoc.data() as { orderId?: string; reference?: string };
        const prefRef =
          (typeof prefData.reference === 'string' && prefData.reference.trim()) || prefDoc.id;
        if (normalizeReference(prefRef) !== cleanRef) continue;
        if (typeof prefData.orderId === 'string' && prefData.orderId.trim()) {
          const ordSnap = await orders().doc(prefData.orderId.trim()).get();
          if (ordSnap.exists) {
            const ordData = ordSnap.data() as Partial<Order> | undefined;
            return {
              orderId: ordSnap.id,
              existingRef: extractOrderReference(ordData) ?? prefRef,
            };
          }
        }
      }
    } catch (err) {
      log.warn('Búsqueda por orderCode en paymentRefs omitida en sync WhatsApp', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return null;
}

/**
 * Registra o actualiza en Firestore una orden originada en RefillBot (WhatsApp)
 * y sincroniza gasto acumulado + membresía + estadísticas del panel Web.
 */
export async function syncWhatsappOrder(rawInput: unknown): Promise<SyncWhatsappResult> {
  const parsed = whatsappSyncPayloadSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw invalidArgument('Payload de sincronización de WhatsApp inválido.', {
      issues: parsed.error.issues,
    });
  }

  const input = parsed.data;
  const rawDigits = input.referencia.replace(/\D/g, '');
  const cleanRef = normalizeReference(input.referencia);
  if (cleanRef.length < 4) {
    throw invalidArgument('La referencia bancaria debe tener al menos 4 dígitos.');
  }

  const explicitOrderId = input.orderId?.trim() || null;
  const explicitCode = input.code?.trim() || null;
  const lookupCode = explicitCode || `WA-${cleanRef.slice(-6)}`;
  const existingResolution = await resolveExistingWhatsappOrder({
    explicitOrderId,
    rawDigits,
    cleanRef,
    lookupCode,
    explicitCode,
  });
  const orderId = existingResolution?.orderId || explicitOrderId || `wa_${cleanRef}`;
  const rawContactInput = input.clienteContacto || input.chatJid || '';
  const phone = normalizeWhatsappPhone(rawContactInput);
  const normalizedPhone = phone.e164 || null;
  const clienteContacto = normalizedPhone ?? '';
  const rawWhatsappJid =
    phone.isLid || input.chatJid || (!normalizedPhone && rawContactInput.trim())
      ? String(input.chatJid || rawContactInput).trim()
      : null;

  const matchedUser = await resolveWebUserForWhatsappOrder({
    explicitUserId: input.userId,
    phoneRaw: rawContactInput,
    playerId: input.playerId,
  });

  const montoBs = round(input.montoBs, 2);
  const tasaBcv = round(input.tasaBcv, 4);
  const montoUsd = round(input.montoUsd ?? montoBs / tasaBcv, 2);
  const costoProveedorUsd = round(input.costoProveedorUsd ?? 0, 4);

  const nextStatus = input.status ?? mapEstadoToWebStatus(input.estado, input.tipoDespacho);
  const gameId = inferGameId(input.juego, input.gameId);
  const productId =
    input.productId?.trim() || `${gameId}-${slugify(input.paqueteNombre) || 'whatsapp-pack'}`;
  const canonicalProvider = normalizeWhatsappProvider(input.provider, input.tipoDespacho);
  const providerGameId: string | null =
    canonicalProvider === 'manual'
      ? null
      : typeof input.providerGameId === 'string' && input.providerGameId.trim()
        ? input.providerGameId.trim()
        : gameId;

  const subOrdenes: OrderSubOrden[] = input.subOrdenes.map((s) => {
    const resolvedProdId = resolveWhatsappPackageId(s.product_id, gameId) ?? s.product_id;
    const resolvedPkgId = resolveWhatsappPackageId(s.package_id ?? s.product_id, gameId) ?? resolvedProdId;
    return {
      product_id: resolvedProdId,
      package_id: resolvedPkgId,
      provider_game_id: s.provider_game_id != null ? s.provider_game_id : providerGameId,
      is_fallback: s.is_fallback,
      costo: s.costo != null ? s.costo : null,
      ...(typeof s.player_id === 'string' && s.player_id.trim() ? { player_id: s.player_id.trim() } : {}),
      ...(typeof s.server_id === 'string' && s.server_id.trim() ? { server_id: s.server_id.trim() } : {}),
      ...(typeof s.player_name === 'string' && s.player_name.trim() ? { player_name: s.player_name.trim() } : {}),
      exito: s.exito,
      order_id: s.order_id != null ? String(s.order_id) : null,
      status: s.status,
      error: s.error ?? null,
      httpStatus: s.httpStatus ?? null,
      pendiente: s.pendiente,
      intentos: s.intentos,
      timestamp: s.timestamp,
    };
  });

  const ladder = await activeLadder();
  let storeConfig: Awaited<ReturnType<typeof getConfig>> | null = null;
  try {
    storeConfig = await getConfig();
  } catch {
    storeConfig = null;
  }

  const resolvedBankSnapshot =
    input.bankSnapshot && (input.bankSnapshot.idNumber || input.bankSnapshot.phone)
      ? {
          code: input.bankSnapshot.code?.trim() || storeConfig?.bank?.code || '0102',
          name: input.bankSnapshot.name?.trim() || storeConfig?.bank?.name || 'Banco de Venezuela',
          idNumber: input.bankSnapshot.idNumber?.trim() || storeConfig?.bank?.idNumber || '',
          phone: input.bankSnapshot.phone?.trim() || storeConfig?.bank?.phone || '',
        }
      : {
          code: storeConfig?.bank?.code || '0102',
          name: storeConfig?.bank?.name || 'Banco de Venezuela',
          idNumber: storeConfig?.bank?.idNumber || '',
          phone: storeConfig?.bank?.phone || '',
        };

  const orderRef = orders().doc(orderId);
  const providerLockIds = new Set<string>([
    ...canonicalLockIdsFromProvider(input.providerResponse),
    ...canonicalLockIdsFromProvider({
      bank_reference_id: input.bankReferenceId ?? input.bank_reference_id,
      user_bank_payment_id: input.userBankPaymentId ?? input.pabiloPaymentId,
    }),
  ]);

  const txOutcome = await db.runTransaction(async (tx) => {
    const existingSnap = await tx.get(orderRef);
    const existing = existingSnap.exists ? (existingSnap.data() as Partial<Order>) : null;
    const effectiveRef =
      extractOrderReference(existing ?? undefined) ?? existingResolution?.existingRef ?? cleanRef;

    // Candados unificados Web/WhatsApp: SIEMPRE la referencia sin ceros y la
    // referencia efectiva (si difiere), más los ids canónicos que traiga el bot.
    const lockIds = new Set<string>([cleanRef, effectiveRef, normalizeReference(effectiveRef)]);
    for (const id of providerLockIds) lockIds.add(id);
    const lockRefs = [...lockIds].filter(Boolean).map((id) => paymentRefs().doc(id));
    const lockSnaps = await Promise.all(lockRefs.map((lockRef) => tx.get(lockRef)));
    const cmpOrderIdsToCheck = new Set<string>();
    const parsedLockMeta: Array<{
      lockId: string;
      existingOrderId: string;
      isEphemeralCmpCandidate: boolean;
    }> = [];
    for (const snap of lockSnaps) {
      if (!snap.exists) continue;
      const data = snap.data() as {
        orderId?: string;
        canal?: string;
        source?: string;
        reference?: string;
        pabiloId?: string;
        bankReferenceId?: string;
      } | undefined;
      const existingOrderId = typeof data?.orderId === 'string' ? data.orderId.trim() : '';
      if (existingOrderId === orderId) continue;

      const normalizedLockRef =
        typeof data?.reference === 'string' && data.reference.trim()
          ? normalizeReference(data.reference)
          : '';
      const lockPabiloDocId =
        typeof data?.pabiloId === 'string' && data.pabiloId.trim()
          ? `pabilo_id_${data.pabiloId.trim()}`
          : '';
      const lockBankDocId =
        typeof data?.bankReferenceId === 'string' && data.bankReferenceId.trim()
          ? `bank_ref_${normalizeReference(data.bankReferenceId)}`
          : '';
      const samePaymentIdentity = Boolean(
        (normalizedLockRef && (normalizedLockRef === cleanRef || normalizedLockRef === normalizeReference(effectiveRef))) ||
        (lockPabiloDocId && providerLockIds.has(lockPabiloDocId)) ||
        (lockBankDocId && (providerLockIds.has(lockBankDocId) || lockIds.has(lockBankDocId)))
      );
      const isWhatsappEphemeralCmp = Boolean(
        existingOrderId.startsWith('cmp_') &&
        data?.canal === 'WHATSAPP' &&
        (!data?.source || data.source === 'whatsapp_pabilo' || data.source === 'whatsapp_pabilo_partial') &&
        samePaymentIdentity
      );
      const isSameWhatsappCanonical = Boolean(
        existingOrderId.startsWith('wa_') &&
        data?.canal === 'WHATSAPP' &&
        normalizeReference(existingOrderId.slice(3)) === cleanRef &&
        samePaymentIdentity
      );

      if (isWhatsappEphemeralCmp || isSameWhatsappCanonical) {
        if (isWhatsappEphemeralCmp) {
          cmpOrderIdsToCheck.add(existingOrderId);
        }
        parsedLockMeta.push({
          lockId: snap.id,
          existingOrderId,
          isEphemeralCmpCandidate: isWhatsappEphemeralCmp,
        });
        continue;
      }

      throw failedPrecondition(
        'La referencia bancaria ya está asociada a otra orden. Contacta al soporte.'
      );
    }
    if (cmpOrderIdsToCheck.size > 0) {
      const cmpIds = [...cmpOrderIdsToCheck];
      const cmpSnaps = await Promise.all(cmpIds.map((id) => tx.get(orders().doc(id))));
      const existingRealCmpIds = new Set(cmpSnaps.filter((s) => s.exists).map((s) => s.id));
      for (const meta of parsedLockMeta) {
        if (meta.isEphemeralCmpCandidate && existingRealCmpIds.has(meta.existingOrderId)) {
          throw failedPrecondition(
            'La referencia bancaria ya está asociada a otra orden. Contacta al soporte.'
          );
        }
      }
    }

    let effectiveUid: string;
    let userRef: FirebaseFirestore.DocumentReference | null = null;
    let userSnap: FirebaseFirestore.DocumentSnapshot | null = null;

    if (matchedUser && !isAdminUserProfile(matchedUser)) {
      effectiveUid = matchedUser.uid;
      userRef = users().doc(effectiveUid);
      userSnap = await tx.get(userRef);
    } else if (
      existing?.uid &&
      !existing.uid.startsWith('whatsapp:') &&
      existing.uid !== ADMIN_FALLBACK_UID
    ) {
      const existingUserRef = users().doc(existing.uid);
      const existingUserSnap = await tx.get(existingUserRef);
      const existingUserData = existingUserSnap.exists
        ? ({ uid: existingUserSnap.id, ...existingUserSnap.data() } as Partial<UserProfile>)
        : null;
      if (existingUserData && !isAdminUserProfile(existingUserData)) {
        effectiveUid = existing.uid;
        userRef = existingUserRef;
        userSnap = existingUserSnap;
      } else {
        effectiveUid = `whatsapp:${normalizedPhone || effectiveRef}`;
      }
    } else {
      effectiveUid = `whatsapp:${normalizedPhone || effectiveRef}`;
    }

    const existingUserDoc = userSnap?.exists
      ? ({ uid: userSnap.id, ...userSnap.data() } as Partial<UserProfile>)
      : null;
    const isRegisteredUser =
      !effectiveUid.startsWith('whatsapp:') &&
      Boolean(existingUserDoc && !isAdminUserProfile(existingUserDoc));
    if (!isRegisteredUser) {
      effectiveUid = `whatsapp:${normalizedPhone || effectiveRef}`;
      userRef = null;
      userSnap = null;
    }

    const timestamp = now();
    const createdAt = existing?.createdAt ?? timestamp;
    const code = existing?.code ?? input.code ?? `WA-${cleanRef.slice(-6)}`;
    const alreadyAccounted = existing?.metricsAccounted === true;
    const shouldAccountNow = nextStatus === 'completed' && !alreadyAccounted;

    const existingCalls = existing?.dispatch?.calls ?? [];
    const rawProductIdsSource: Array<number | string> =
      input.catalogItemIds && input.catalogItemIds.length > 0
        ? input.catalogItemIds
        : input.productIds && input.productIds.length > 0
          ? input.productIds
          : existing?.productIds && existing.productIds.length > 0
            ? existing.productIds
            : subOrdenes
                .map((s) => s.package_id ?? s.product_id)
                .filter((val): val is number | string => val !== undefined && val !== null && String(val).trim() !== '');
    const targetProductIds: Array<number | string> = rawProductIdsSource
      .map((id) => resolveWhatsappPackageId(id, gameId))
      .filter((id): id is number | string => id !== null);

    const splitPlayerIds = (raw: string | null | undefined): string[] =>
      typeof raw === 'string'
        ? raw
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean)
        : [];
    const fallbackPlayerIds = splitPlayerIds(input.playerId || existing?.playerId);
    const resolveCallPlayerId = (
      idx: number,
      totalCalls: number,
      explicit?: string | null,
      subPlayerId?: string | null,
      existingPlayerId?: string | null
    ): string | null => {
      const candidates = [explicit, subPlayerId, existingPlayerId];
      for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim()) {
          return candidate.trim();
        }
      }
      if (fallbackPlayerIds.length > 1 && fallbackPlayerIds.length === totalCalls) {
        return fallbackPlayerIds[idx] ?? null;
      }
      return null;
    };
    const resolveCallCost = (
      explicit?: number | null,
      subCost?: number | null,
      existingCost?: number | null
    ): number | null => {
      for (const c of [explicit, subCost, existingCost]) {
        if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
          return round(c, 4);
        }
      }
      return null;
    };

    let dispatchCalls: DispatchCallResult[];
    if (input.tipoDespacho === 'MANUAL') {
      dispatchCalls = [];
    } else if (input.dispatchCalls && input.dispatchCalls.length > 0) {
      const totalCalls = input.dispatchCalls.length;
      dispatchCalls = input.dispatchCalls.map((incomingCall, idx) => {
        const existingCall = existingCalls[idx];
        const sub = subOrdenes[idx];
        const resolvedPkg =
          resolveWhatsappPackageId(incomingCall.packageId ?? targetProductIds[idx], gameId) ??
          existingCall?.packageId ??
          String(incomingCall.packageId);
        const callStatus = incomingCall.status ?? existingCall?.status ?? 'pending';
        const callPlayerId = resolveCallPlayerId(
          idx,
          totalCalls,
          incomingCall.playerId,
          sub?.player_id,
          existingCall?.playerId
        );
        const callServerId =
          (typeof incomingCall.serverId === 'string' && incomingCall.serverId.trim()) ||
          (typeof sub?.server_id === 'string' && sub.server_id.trim()) ||
          (typeof existingCall?.serverId === 'string' && existingCall.serverId.trim()) ||
          null;
        const callPlayerNickname =
          (typeof incomingCall.playerNickname === 'string' && incomingCall.playerNickname.trim()) ||
          (typeof sub?.player_name === 'string' && sub.player_name.trim()) ||
          (typeof existingCall?.playerNickname === 'string' && existingCall.playerNickname.trim()) ||
          null;
        const callCostUsd = resolveCallCost(incomingCall.costUsd, sub?.costo, existingCall?.costUsd);
        return {
          packageId: resolvedPkg,
          providerGameId:
            typeof incomingCall.providerGameId === 'string' && incomingCall.providerGameId.trim()
              ? incomingCall.providerGameId.trim()
              : (typeof existingCall?.providerGameId === 'string' ? existingCall.providerGameId : providerGameId),
          index: incomingCall.index ?? idx,
          provider: 'centralone',
          ...(callPlayerId ? { playerId: callPlayerId } : {}),
          ...(callServerId ? { serverId: callServerId } : {}),
          ...(callPlayerNickname ? { playerNickname: callPlayerNickname } : {}),
          ...(callCostUsd != null ? { costUsd: callCostUsd } : {}),
          status: callStatus,
          providerOrderId: incomingCall.providerOrderId ?? existingCall?.providerOrderId ?? null,
          providerStatus: incomingCall.providerStatus ?? existingCall?.providerStatus ?? null,
          playerName: incomingCall.playerName ?? callPlayerNickname ?? existingCall?.playerName ?? null,
          providerReference: incomingCall.providerReference ?? existingCall?.providerReference ?? null,
          ...(incomingCall.idempotencyKey ? { idempotencyKey: incomingCall.idempotencyKey } : {}),
          error: callStatus === 'success' || callStatus === 'pending' ? null : (incomingCall.error ?? existingCall?.error ?? null),
          httpStatus: incomingCall.httpStatus ?? existingCall?.httpStatus ?? null,
          providerResponse: existingCall?.providerResponse ?? null,
          attempts: incomingCall.attempts ?? existingCall?.attempts ?? (callStatus === 'pending' ? 0 : 1),
          completedAt: callStatus === 'success' ? (existingCall?.completedAt ?? timestamp) : null,
        };
      });
    } else {
      const totalCount = Math.max(targetProductIds.length, subOrdenes.length, existingCalls.length);
      if (totalCount === 0) {
        dispatchCalls = [];
      } else {
        dispatchCalls = [];
        for (let idx = 0; idx < totalCount; idx++) {
          const sub = subOrdenes[idx];
          const existingCall = existingCalls[idx];
          const rawPkgId =
            targetProductIds[idx] ??
            sub?.package_id ??
            sub?.product_id ??
            existingCall?.packageId;
          const packageId = resolveWhatsappPackageId(rawPkgId, gameId) ?? String(rawPkgId ?? '');
          const callPlayerId = resolveCallPlayerId(
            idx,
            totalCount,
            null,
            sub?.player_id,
            existingCall?.playerId
          );
          const callServerId =
            (typeof sub?.server_id === 'string' && sub.server_id.trim()) ||
            (typeof existingCall?.serverId === 'string' && existingCall.serverId.trim()) ||
            null;
          const callPlayerNickname =
            (typeof sub?.player_name === 'string' && sub.player_name.trim()) ||
            (typeof existingCall?.playerNickname === 'string' && existingCall.playerNickname.trim()) ||
            null;
          const callCostUsd = resolveCallCost(null, sub?.costo, existingCall?.costUsd);

          if (sub) {
            const isSuccess = sub.exito === true;
            const isPending = sub.pendiente === true;
            const subStatus: DispatchCallResult['status'] = isSuccess
              ? 'success'
              : isPending
              ? 'pending'
              : 'error';

            dispatchCalls.push({
              packageId,
              providerGameId:
                typeof sub.provider_game_id === 'string' && sub.provider_game_id.trim()
                  ? sub.provider_game_id.trim()
                  : (typeof existingCall?.providerGameId === 'string' ? existingCall.providerGameId : providerGameId),
              index: idx,
              provider: 'centralone',
              ...(callPlayerId ? { playerId: callPlayerId } : {}),
              ...(callServerId ? { serverId: callServerId } : {}),
              ...(callPlayerNickname ? { playerNickname: callPlayerNickname } : {}),
              ...(callCostUsd != null ? { costUsd: callCostUsd } : {}),
              status: subStatus,
              providerOrderId:
                sub.order_id != null
                  ? String(sub.order_id)
                  : (existingCall?.providerOrderId ?? null),
              providerStatus:
                sub.status ?? (isSuccess ? 'exitosa' : isPending ? null : 'fallida'),
              playerName: callPlayerNickname ?? existingCall?.playerName ?? null,
              providerReference: existingCall?.providerReference ?? null,
              error: isSuccess || isPending ? null : (sub.error ?? existingCall?.error ?? null),
              httpStatus: isPending
                ? null
                : (sub.httpStatus ?? existingCall?.httpStatus ?? (isSuccess ? 200 : null)),
              providerResponse: existingCall?.providerResponse ?? null,
              attempts: isPending ? 0 : Math.max(1, existingCall?.attempts ?? 1),
              completedAt: isSuccess ? (existingCall?.completedAt ?? timestamp) : null,
            });
          } else if (existingCall) {
            const resolvedExistingPkg = resolveWhatsappPackageId(existingCall.packageId, gameId) ?? existingCall.packageId;
            dispatchCalls.push({
              ...existingCall,
              index: idx,
              packageId: packageId || resolvedExistingPkg,
              providerGameId:
                typeof existingCall.providerGameId === 'string' ? existingCall.providerGameId : providerGameId,
              provider: 'centralone',
              ...(callPlayerId ? { playerId: callPlayerId } : {}),
              ...(callServerId ? { serverId: callServerId } : {}),
              ...(callPlayerNickname ? { playerNickname: callPlayerNickname } : {}),
              ...(callCostUsd != null ? { costUsd: callCostUsd } : {}),
            });
          } else {
            dispatchCalls.push({
              packageId,
              providerGameId,
              index: idx,
              provider: 'centralone',
              ...(callPlayerId ? { playerId: callPlayerId } : {}),
              ...(callServerId ? { serverId: callServerId } : {}),
              ...(callPlayerNickname ? { playerNickname: callPlayerNickname } : {}),
              ...(callCostUsd != null ? { costUsd: callCostUsd } : {}),
              status: 'pending',
              providerOrderId: null,
              providerStatus: null,
              playerName: callPlayerNickname,
              providerReference: null,
              error: null,
              httpStatus: null,
              providerResponse: null,
              attempts: 0,
              completedAt: null,
            });
          }
        }
      }
    }

    const existingSubOrdenes = existing?.subOrdenes ?? [];
    const mergedSubOrdenes: OrderSubOrden[] = [];
    const maxSubCount = Math.max(subOrdenes.length, existingSubOrdenes.length);
    for (let sIdx = 0; sIdx < maxSubCount; sIdx++) {
      if (subOrdenes[sIdx]) {
        mergedSubOrdenes.push(subOrdenes[sIdx]);
      } else if (existingSubOrdenes[sIdx]) {
        mergedSubOrdenes.push(existingSubOrdenes[sIdx]);
      }
    }

    // Calcula el costo total de todas las llamadas/sub-órdenes de un combo.
    // Si una llamada pendiente no trae costo pero comparte `packageId` con otra
    // llamada que sí lo trae (ej. 2x Bolsa de la suerte donde falló la #1), se
    // completa con ese costo unitario para no subestimar el costo del combo.
    const unitCostByPackageId = new Map<string, number>();
    const rawCallCount = Math.max(dispatchCalls.length, mergedSubOrdenes.length);
    for (let idx = 0; idx < rawCallCount; idx++) {
      const call = dispatchCalls[idx];
      const sub = mergedSubOrdenes[idx];
      const pkgKey = String(call?.packageId ?? sub?.package_id ?? sub?.product_id ?? '').trim();
      const known =
        (typeof call?.costUsd === 'number' && Number.isFinite(call.costUsd) && call.costUsd > 0
          ? call.costUsd
          : null) ??
        (typeof sub?.costo === 'number' && Number.isFinite(sub.costo) && sub.costo > 0
          ? sub.costo
          : null);
      if (pkgKey && known != null && !unitCostByPackageId.has(pkgKey)) {
        unitCostByPackageId.set(pkgKey, round(known, 4));
      }
    }

    let subOrdenesTotalCosto = 0;
    let callsWithCostCount = 0;
    for (let idx = 0; idx < rawCallCount; idx++) {
      const call = dispatchCalls[idx];
      const sub = mergedSubOrdenes[idx];
      const pkgKey = String(call?.packageId ?? sub?.package_id ?? sub?.product_id ?? '').trim();
      let itemCost: number | null =
        (typeof call?.costUsd === 'number' && Number.isFinite(call.costUsd) && call.costUsd > 0
          ? call.costUsd
          : null) ??
        (typeof sub?.costo === 'number' && Number.isFinite(sub.costo) && sub.costo > 0
          ? sub.costo
          : null);
      if (itemCost == null && pkgKey && unitCostByPackageId.has(pkgKey)) {
        itemCost = unitCostByPackageId.get(pkgKey) ?? null;
      }
      if (itemCost != null && itemCost > 0) {
        const roundedItemCost = round(itemCost, 4);
        subOrdenesTotalCosto = round(subOrdenesTotalCosto + roundedItemCost, 4);
        callsWithCostCount += 1;
        if (call && (call.costUsd == null || call.costUsd <= 0)) {
          call.costUsd = roundedItemCost;
        }
      }
    }

    const effectiveUnits = Math.max(rawCallCount, input.quantity ?? 1);
    const hasCompleteMultiCallCost =
      rawCallCount > 1 && callsWithCostCount === rawCallCount && subOrdenesTotalCosto > 0;

    let finalCostoProveedorUsd = 0;
    let finalGananciaNetaUsd = 0;
    const manualCatalog = resolveManualCatalogCost({
      juego: input.juego,
      paqueteNombre: input.paqueteNombre,
      montoUsd,
    });

    if (costoProveedorUsd > 0) {
      // Si el bot envió explícitamente el costo de 1 sola unidad en un combo
      // pero la suma real de todas las llamadas es estrictamente mayor, usa la suma.
      if (hasCompleteMultiCallCost && costoProveedorUsd < subOrdenesTotalCosto - 0.01) {
        log.warn('sync-whatsapp: costoProveedorUsd menor que la suma de llamadas del combo; usando suma real', {
          referencia: cleanRef,
          costoPayload: costoProveedorUsd,
          costoCalculado: subOrdenesTotalCosto,
          calls: rawCallCount,
        });
        finalCostoProveedorUsd = round(subOrdenesTotalCosto, 4);
      } else {
        finalCostoProveedorUsd = round(costoProveedorUsd, 4);
      }
      finalGananciaNetaUsd = round(montoUsd - finalCostoProveedorUsd, 4);
    } else if (subOrdenesTotalCosto > 0) {
      finalCostoProveedorUsd = round(subOrdenesTotalCosto, 4);
      finalGananciaNetaUsd = round(montoUsd - finalCostoProveedorUsd, 4);
    } else if (typeof existing?.costoProveedorUsd === 'number' && existing.costoProveedorUsd > 0) {
      finalCostoProveedorUsd = round(existing.costoProveedorUsd, 4);
      finalGananciaNetaUsd = round(montoUsd - finalCostoProveedorUsd, 4);
    } else if (
      typeof input.gananciaNetaUsd === 'number' &&
      input.gananciaNetaUsd > 0 &&
      input.gananciaNetaUsd < montoUsd
    ) {
      finalGananciaNetaUsd = round(input.gananciaNetaUsd, 4);
      finalCostoProveedorUsd = round(montoUsd - finalGananciaNetaUsd, 4);
    } else if (manualCatalog) {
      // Costo real de tabla (Roblox / TikTok) cuando no hay costo de API.
      const scaledManualCost =
        input.quantity && input.quantity > 1 && manualCatalog.costUsd * effectiveUnits <= montoUsd
          ? manualCatalog.costUsd * effectiveUnits
          : manualCatalog.costUsd;
      finalCostoProveedorUsd = round(scaledManualCost, 4);
      finalGananciaNetaUsd = round(montoUsd - finalCostoProveedorUsd, 4);
    } else {
      // Regla de ganancia neta fija de 20% para WhatsApp cuando no hay costo de API registrado
      // (ej. recargas manuales, Roblox, TikTok, pases de batalla):
      // Ganancia = 20% de montoUsd, Costo = 80% de montoUsd.
      finalGananciaNetaUsd = round(montoUsd * 0.20, 4);
      finalCostoProveedorUsd = round(montoUsd - finalGananciaNetaUsd, 4);
    }

    const providerError =
      nextStatus === 'completed'
        ? null
        : (input.providerError ?? input.errorMessage ?? existing?.providerError ?? null);

    const safeGuestName = sanitizeGuestCustomerName([
      input.customerName,
      input.clienteNombre,
      existing?.customerName,
      existing?.user?.displayName,
    ]);

    const userSnapshot =
      isRegisteredUser && userSnap?.exists
        ? {
            email: (userSnap.data()?.email as string | null) ?? matchedUser?.email ?? null,
            displayName:
              (userSnap.data()?.displayName as string | null) ??
              matchedUser?.displayName ??
              safeGuestName,
            photoURL: (userSnap.data()?.photoURL as string | null) ?? matchedUser?.photoURL ?? null,
          }
        : {
            email: null,
            displayName: safeGuestName,
            photoURL: null,
          };

    const preservedRawJid = rawWhatsappJid ?? existing?.whatsappRawJid ?? null;
    const rawOverpaymentBs =
      input.overpaymentBs ??
      input.sobranteBs ??
      existing?.payment?.overpaymentBs ??
      existing?.pricing?.overpaymentBs ??
      existing?.sobranteBs ??
      null;
    const resolvedOverpaymentBs =
      rawOverpaymentBs !== null && Number.isFinite(Number(rawOverpaymentBs)) && Number(rawOverpaymentBs) > 0
        ? round(Number(rawOverpaymentBs), 2)
        : null;
    const preservedPendingRefundBs =
      typeof existing?.payment?.pendingRefundBs === 'number' && existing.payment.pendingRefundBs > 0
        ? round(existing.payment.pendingRefundBs, 2)
        : null;

    const orderDoc: Omit<Order, 'id'> = {
      code,
      uid: effectiveUid,
      userId: isRegisteredUser ? effectiveUid : null,
      referencia: effectiveRef,
      canal: 'WHATSAPP',
      origen: 'WHATSAPP',
      clienteContacto,
      customerPhone: normalizedPhone,
      customerPhoneNormalized: normalizedPhone,
      customerEmail: isRegisteredUser ? (userSnapshot.email ?? null) : null,
      customerName: userSnapshot.displayName ?? safeGuestName,
      customerSource: isRegisteredUser ? 'whatsapp_registered' : 'whatsapp_guest',
      isGuestWhatsapp: !isRegisteredUser,
      ...(preservedRawJid ? { whatsappRawJid: preservedRawJid } : {}),
      juego: input.juego,
      paqueteNombre: input.paqueteNombre,
      productIds: targetProductIds,
      montoBs,
      tasaBcv,
      montoUsd,
      costoProveedorUsd: finalCostoProveedorUsd,
      gananciaNetaUsd: finalGananciaNetaUsd,
      tipoDespacho: input.tipoDespacho,
      estado: input.estado,
      subOrdenes: mergedSubOrdenes,
      metricsAccounted: alreadyAccounted || shouldAccountNow,
      user: userSnapshot,
      gameId,
      gameName: input.juego,
      providerGameId,
      provider: canonicalProvider,
      providerFamily: 'topup',
      productId,
      productName: input.paqueteNombre,
      productSku: productId,
      productAmount: input.productAmount ?? existing?.productAmount ?? 1,
      productBonus: input.productBonus ?? existing?.productBonus ?? 0,
      fulfillment: input.tipoDespacho === 'AUTOMATICO' ? 'auto' : 'manual',
      playerId: input.playerId,
      playerId2: null,
      playerFields: input.playerId ? { playerId: input.playerId } : {},
      pricing: {
        unitUsd: montoUsd,
        quantity: 1,
        subtotalUsd: montoUsd,
        discountUsd: 0,
        totalUsd: montoUsd,
        walletAppliedUsd: 0,
        amountDueUsd: 0,
        rate: tasaBcv,
        totalBs: montoBs,
        couponCode: null,
        creatorCode: null,
        costUsd: finalCostoProveedorUsd,
        profitUsd: finalGananciaNetaUsd,
        ...(resolvedOverpaymentBs !== null ? { overpaymentBs: resolvedOverpaymentBs } : {}),
      },
      creator: existing?.creator ?? null,
      contactPhone: normalizedPhone,
      emailsSent: existing?.emailsSent ?? [],
      payment: {
        method: 'pagomovil_bdv',
        reference: effectiveRef,
        reportedAmountBs: montoBs,
        partials:
          existing?.payment?.partials && existing.payment.partials.length > 0
            ? existing.payment.partials
            : [
                {
                  reference: effectiveRef,
                  amountBs: montoBs,
                  verifiedAt: createdAt,
                },
              ],
        paidBs: montoBs,
        verifiedAt: createdAt,
        attempts: 1,
        ...(resolvedOverpaymentBs !== null ? { overpaymentBs: resolvedOverpaymentBs } : {}),
        ...(preservedPendingRefundBs !== null ? { pendingRefundBs: preservedPendingRefundBs } : {}),
        providerResponse: existing?.payment?.providerResponse ?? { source: 'whatsapp_pabilo' },
        bankSnapshot:
          existing?.payment?.bankSnapshot &&
          (existing.payment.bankSnapshot.idNumber || existing.payment.bankSnapshot.phone)
            ? existing.payment.bankSnapshot
            : resolvedBankSnapshot,
      },
      dispatch: {
        calls: dispatchCalls,
        startedAt: existing?.dispatch?.startedAt ?? createdAt,
        completedAt:
          dispatchCalls.length > 0 && dispatchCalls.every((c) => c.status === 'success')
            ? (existing?.dispatch?.completedAt ?? timestamp)
            : (existing?.dispatch?.completedAt ?? null),
        lastError: providerError,
      },
      whatsappUrl: null,
      status: nextStatus,
      reviewDeadline: null,
      providerError,
      customerNote:
        (typeof input.customerNote === 'string' && input.customerNote.trim()
          ? input.customerNote.trim()
          : null) ??
        existing?.customerNote ??
        'Orden procesada vía RefillBot (WhatsApp)',
      adminNote:
        (typeof input.adminNote === 'string' && input.adminNote.trim()
          ? input.adminNote.trim()
          : null) ??
        existing?.adminNote ??
        null,
      meta: existing?.meta ?? { ip: 'whatsapp-bot', userAgent: 'RefillBot-Sync/1.0' },
      ...(resolvedOverpaymentBs !== null ? { sobranteBs: resolvedOverpaymentBs } : {}),
      createdAt,
      updatedAt: timestamp,
      expiresAt: existing?.expiresAt ?? timestamp,
    };

    tx.set(orderRef, orderDoc, { merge: true });
    for (const lockRef of lockRefs) {
      tx.set(
        lockRef,
        {
          orderId,
          orderCode: code,
          uid: effectiveUid,
          amountBs: montoBs,
          canal: 'WHATSAPP',
          reference: effectiveRef,
          createdAt,
        },
        { merge: true }
      );
    }

    let computedTier: string | null = null;
    if (shouldAccountNow && isRegisteredUser && userRef && userSnap?.exists && montoUsd > 0) {
      const userData = userSnap.data() as Partial<UserProfile>;
      const prevSpent = Number(userData.stats?.totalSpentUsd ?? 0);
      const newSpent = round(prevSpent + montoUsd, 2);
      const nextTier = tiers.tierForSpend(newSpent, ladder);
      const earnedPoints = Math.max(0, Math.round(montoUsd * 10));
      computedTier = nextTier;

      tx.set(
        userRef,
        {
          stats: {
            totalOrders: FieldValue.increment(existing ? 0 : 1),
            completedOrders: FieldValue.increment(1),
            totalSpentUsd: FieldValue.increment(montoUsd),
            lastOrderAt: timestamp,
          },
          points: FieldValue.increment(earnedPoints),
          tier: nextTier,
          updatedAt: timestamp,
        },
        { merge: true }
      );
    }

    return {
      savedOrder: { id: orderId, ...orderDoc } as Order,
      matchedUserId: isRegisteredUser && userSnap?.exists ? effectiveUid : null,
      shouldAccountNow,
      computedTier,
      createdAt,
      effectiveRef,
      bankSnapshot: orderDoc.payment.bankSnapshot,
    };
  });

  if (montoBs > 0 && txOutcome.effectiveRef) {
    try {
      const inflowRes = await bankLedgerService.recordInflow({
        bankSnapshot: txOutcome.bankSnapshot,
        fallbackBank: storeConfig?.bank,
        paymentMethod: 'pagomovil_bdv',
        amountBs: montoBs,
        source: 'whatsapp',
        orderId,
        orderCode: txOutcome.savedOrder.code,
        reference: txOutcome.effectiveRef,
        createdAt: txOutcome.createdAt,
        createdBy: 'system:whatsapp',
      });
      if (inflowRes.duplicate && inflowRes.accountKey) {
        await bankLedgerService.relinkPlaceholderInflow({
          accountKey: inflowRes.accountKey,
          reference: txOutcome.effectiveRef,
          orderId,
          orderCode: txOutcome.savedOrder.code,
        });
      }
    } catch (err) {
      log.warn('No se pudo registrar ingreso de WhatsApp en bankLedger', {
        orderId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (txOutcome.shouldAccountNow) {
    try {
      await stats.trackEvent({
        type: 'order_completed',
        order: txOutcome.savedOrder,
      });
    } catch (err) {
      log.warn('No se pudo actualizar dailyStats desde sync-whatsapp', {
        orderId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (txOutcome.savedOrder.user?.email || txOutcome.matchedUserId) {
    if (txOutcome.savedOrder.status === 'completed') {
      await sendOrderEmail('delivered', orderId);
    } else if (txOutcome.savedOrder.status === 'in_review') {
      await sendOrderEmail('dispatch_failed', orderId);
    } else if (txOutcome.savedOrder.status === 'paid') {
      await sendOrderEmail('payment_verified', orderId);
    }
  }

  return {
    orderId,
    code: txOutcome.savedOrder.code,
    status: txOutcome.savedOrder.status,
    estado: input.estado,
    matchedUserId: txOutcome.matchedUserId,
    metricsAccountedNow: txOutcome.shouldAccountNow,
    newTier: txOutcome.computedTier,
  };
}
