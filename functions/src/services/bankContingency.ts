/**
 * Módulo de contingencia bancaria (Admin).
 *
 * Permite operar cuando Pabilo / el banco están caídos sin abrir riesgo de
 * doble recarga ni doble despacho:
 *  1. Quemar referencias de Pago Móvil en el formato exacto de `paymentRefs`
 *     (`normalizeReference` + `bank_ref_<cleanRef>`), bloqueando cualquier
 *     intento posterior de verificación automática en Pabilo / Checkout / WhatsApp.
 *  2. Rescatar y aprobar manualmente órdenes existentes (`awaiting_payment`,
 *     `payment_rejected`, `expired`, `cancelled`, legacy `pending_payment`) en
 *     una transacción atómica.
 *  3. Crear órdenes manuales desde Admin contra catálogo real, quemar su
 *     referencia atómicamente, registrar en `bankLedger` y elegir entre
 *     `mark_completed_only` (ya entregada por fuera) o `auto_dispatch`.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { db, now } from '../config/firebase';
import {
  AppError,
  conflict,
  failedPrecondition,
  invalidArgument,
  notFound,
  providerError,
} from '../lib/errors';
import {
  buildReferenceLookupVariants,
  cleanReferenceInput,
  generateOrderCode,
  normalizeReference,
  slugify,
} from '../lib/ids';
import { log } from '../lib/logger';
import { round, usdToBs } from '../lib/money';
import { isGuestWhatsappOrder, normalizeWhatsappPhoneE164 } from '../lib/phone';
import type { AuthUser } from '../middleware/auth';
import * as adminPaymentVerifier from './adminPaymentVerifier';
import * as bankLedgerService from './bankLedger';
import * as catalog from './catalog';
import * as couponsService from './coupons';
import * as creatorsService from './creators';
import * as dispatchService from './dispatch';
import { addEvent } from './orderEvents';
import { sendOrderEmail } from './orderEmails';
import * as notifications from './notifications';
import * as pabilo from './pabilo';
import * as pushNotifications from './pushNotifications';
import {
  isCentralOneProvider,
  normalizeReadProvider,
  resolveDispatchMode,
} from './providers';
import { getConfig } from './settings';
import * as statsService from './stats';
import * as usersService from './users';
import { PAID_STATUSES } from '../types/models';
import type {
  AppConfig,
  BankAccountInfo,
  Order,
  OrderBusinessEstado,
  OrderStatus,
  PaymentMethod,
  TimestampLike,
} from '../types/models';

export const CONTINGENCY_SOURCE = 'admin_manual_contingency';
const CONTINGENCY_FALLBACK_ORDER_ID = 'admin_manual_contingency';

export type ManualDispatchMode = 'auto_dispatch' | 'mark_completed_only';
export type ManualItemMode = 'catalog' | 'custom';
export type ManualLedgerMode = 'create_new' | 'link_existing' | 'none';
export type ManualOrderSource = 'whatsapp' | 'web' | 'transferencia' | 'manual_admin';
export type ManualInitialStatus = 'completed' | 'awaiting_manual';

const RESCUABLE_ORDER_STATUSES = new Set<string>([
  'awaiting_payment',
  'payment_rejected',
  'expired',
  'cancelled',
  // Compatibilidad con posibles documentos heredados antes de renombrar el estado.
  'pending_payment',
]);

const BLOCKED_APPROVE_STATUSES = new Set<string>([
  ...PAID_STATUSES,
  'refunded',
  'verifying',
  'processing',
]);

export interface ContingencyDeps {
  firestore?: FirebaseFirestore.Firestore;
  getConfigFn?: () => Promise<AppConfig>;
  nowFn?: () => TimestampLike;
  generateCodeFn?: () => string;
  recordInflowFn?: typeof bankLedgerService.recordInflow;
  dispatchOrderFn?: typeof dispatchService.dispatchOrder;
  prepareManualOrderFn?: typeof dispatchService.prepareManualOrder;
  registerCompletedPurchaseFn?: typeof usersService.registerCompletedPurchase;
  registerCreatedOrderFn?: typeof usersService.registerCreatedOrder;
  moveWalletFn?: typeof usersService.moveWallet;
  incrementGameSalesFn?: typeof catalog.incrementGameSales;
  decrementStockFn?: typeof catalog.decrementStock;
  trackEventFn?: typeof statsService.trackEvent;
  consumeCouponFn?: typeof couponsService.consume;
  accrueCommissionFn?: typeof creatorsService.accrueCommission;
  addEventFn?: typeof addEvent;
  sendOrderEmailFn?: typeof sendOrderEmail;
  notifyFn?: typeof notifications.notify;
  sendOrderPushFn?: typeof pushNotifications.sendOrderPush;
  lookupCustomerFn?: typeof adminPaymentVerifier.lookupCustomer;
  getGameFn?: typeof catalog.getGame;
  getProductFn?: typeof catalog.getProduct;
  listGamesFn?: typeof catalog.listGames;
  resolveDispatchModeFn?: typeof resolveDispatchMode;
  verifyPaymentFn?: typeof pabilo.verifyPayment;
}

export interface BurnReferenceInput {
  reference: string;
  alternateReferences?: string[] | null;
  amountBs: number;
  bankAccountId?: string | null;
  note?: string | null;
  orderCode?: string | null;
}

export interface BurnReferenceResult {
  burned: true;
  reference: string;
  alternateReferences: string[];
  rawReference: string;
  lockIds: string[];
  amountBs: number;
  bankAccountId: string;
  bankLabel: string;
  orderCode: string | null;
  note: string | null;
  source: typeof CONTINGENCY_SOURCE;
  burnedBy: string;
  burnedAt: TimestampLike;
}

export interface ManualApproveOrderInput {
  orderId: string;
  reference: string;
  amountBs?: number | null;
  bankAccountId?: string | null;
  dispatchMode: ManualDispatchMode;
  note?: string | null;
}

export interface ManualApproveOrderResult {
  order: Order;
  reference: string;
  lockIds: string[];
  amountBs: number;
  bankAccountId: string;
  bankLabel: string;
  dispatchMode: ManualDispatchMode;
  bankLedgerRecorded: boolean;
  dispatched: boolean;
}

export interface ManualCreateOrderInput {
  itemMode?: ManualItemMode;
  userId?: string | null;
  userQuery?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  gameId?: string | null;
  productId?: string | null;
  customGameId?: string | null;
  customGameName?: string | null;
  customProductName?: string | null;
  targetPayload?: string | null;
  playerFields?: Record<string, string> | null;
  quantity?: number;
  priceUsd?: number | null;
  costUsd?: number | null;
  saleAmountBs?: number | null;
  paidBs?: number | null;
  amountBs?: number | null;
  markOverpaymentAsPendingRefund?: boolean;
  source?: ManualOrderSource | null;
  ledgerMode?: ManualLedgerMode;
  existingLedgerId?: string | null;
  paymentMethod?: PaymentMethod | null;
  paymentLabel?: string | null;
  reference?: string | null;
  alternateReferences?: string[] | null;
  bankAccountId?: string | null;
  verifyWithPabilo?: boolean;
  preverifiedPabilo?: {
    pabiloPaymentId?: string | null;
    bankReferenceId?: string | null;
  } | null;
  initialStatus?: ManualInitialStatus | null;
  dispatchMode?: ManualDispatchMode;
  note?: string | null;
}

export interface ManualPabiloVerificationResult {
  attempted: boolean;
  verified: boolean;
  pabiloPaymentId: string | null;
  bankReferenceId: string | null;
}

export interface ManualCreateOrderResult {
  order: Order;
  itemMode: ManualItemMode;
  source: string;
  ledgerMode: ManualLedgerMode;
  reference: string;
  alternateReferences: string[];
  lockIds: string[];
  lockedReferences: string[];
  relinkedLockIds: string[];
  pabiloVerification: ManualPabiloVerificationResult;
  amountBs: number;
  saleAmountBs: number;
  paidBs: number;
  overpaymentBs: number;
  pendingRefundBs: number | null;
  priceUsd: number;
  costUsd: number;
  profitUsd: number;
  bankAccountId: string;
  bankLabel: string;
  initialStatus: ManualInitialStatus | 'paid';
  dispatchMode: ManualDispatchMode;
  bankLedgerRecorded: boolean;
  bankLedgerLinked: boolean;
  linkedLedgerId: string | null;
  dispatched: boolean;
  customerMatched: boolean;
  customerMatchedBy: 'uid' | 'email' | 'phone' | null;
  matchedCatalogGame: boolean;
}

function formatBurnedAt(value: unknown): string {
  if (!value) return 'fecha desconocida';
  let ms = 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    ms = value;
  } else if (typeof value === 'object' && value !== null) {
    const obj = value as { toMillis?: () => number; _seconds?: number; seconds?: number };
    if (typeof obj.toMillis === 'function') {
      ms = obj.toMillis();
    } else if (typeof obj._seconds === 'number') {
      ms = obj._seconds * 1000;
    } else if (typeof obj.seconds === 'number') {
      ms = obj.seconds * 1000;
    }
  }
  if (!ms) return 'fecha desconocida';
  try {
    return new Intl.DateTimeFormat('es-VE', {
      timeZone: 'America/Caracas',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

function normalizeContingencyReference(
  raw: string,
  config: AppConfig,
  allowLetters = false
): { rawReference: string; cleanRef: string; lookupIds: string[]; writeIds: string[] } {
  const rawReference = cleanReferenceInput(String(raw ?? ''), allowLetters);
  const minLen = Math.min(config.checkout?.referenceMinLength ?? 4, 4);
  const maxLen = Math.max(config.checkout?.referenceMaxLength ?? 20, allowLetters ? 60 : 40);
  if (rawReference.length < minLen || rawReference.length > maxLen) {
    throw invalidArgument(
      allowLetters
        ? `La referencia debe tener entre ${minLen} y ${maxLen} caracteres.`
        : `La referencia debe tener entre ${minLen} y ${maxLen} dígitos.`
    );
  }
  const cleanRef = normalizeReference(rawReference, allowLetters);
  if (!cleanRef) {
    throw invalidArgument('La referencia de pago no es válida.');
  }

  // Usa exactamente las mismas variantes que `claimPaymentVerification` y
  // `extractPabiloCanonicalLockIds` (`bank_ref_<cleanRef>`).
  const variants = buildReferenceLookupVariants(rawReference, allowLetters);
  const canonicalBankRef = `bank_ref_${cleanRef}`;
  const lookupIds = [...new Set([cleanRef, ...variants, canonicalBankRef])];
  const writeIds = [cleanRef, canonicalBankRef];

  return { rawReference, cleanRef, lookupIds, writeIds };
}

interface NormalizedRefEntry {
  rawReference: string;
  cleanRef: string;
  isAlternate: boolean;
  lookupIds: string[];
  writeIds: string[];
}

function normalizeContingencyReferenceSet(
  primaryRaw: string | null | undefined,
  alternateRaws: Array<string | null | undefined>,
  config: AppConfig,
  allowLetters: boolean
): {
  primaryCleanRef: string;
  primaryRawRef: string;
  alternateCleanRefs: string[];
  allEntries: NormalizedRefEntry[];
  lookupIds: string[];
  writeIdMeta: Map<string, { cleanRef: string; rawReference: string; isAlternate: boolean }>;
  allLookupVariants: string[];
} {
  const primaryTrimmed = String(primaryRaw ?? '').trim();
  const cleanAlternates = alternateRaws
    .map((r) => String(r ?? '').trim())
    .filter(Boolean);

  if (!primaryTrimmed && cleanAlternates.length === 0) {
    return {
      primaryCleanRef: '',
      primaryRawRef: '',
      alternateCleanRefs: [],
      allEntries: [],
      lookupIds: [],
      writeIdMeta: new Map(),
      allLookupVariants: [],
    };
  }

  const effectivePrimary = primaryTrimmed || cleanAlternates.shift()!;
  const primaryNorm = normalizeContingencyReference(effectivePrimary, config, allowLetters);
  const seenClean = new Set<string>([primaryNorm.cleanRef]);
  const allEntries: NormalizedRefEntry[] = [
    {
      rawReference: primaryNorm.rawReference,
      cleanRef: primaryNorm.cleanRef,
      isAlternate: false,
      lookupIds: primaryNorm.lookupIds,
      writeIds: primaryNorm.writeIds,
    },
  ];
  const alternateCleanRefs: string[] = [];

  for (const rawAlt of cleanAlternates) {
    const norm = normalizeContingencyReference(rawAlt, config, allowLetters);
    if (seenClean.has(norm.cleanRef)) continue;
    seenClean.add(norm.cleanRef);
    alternateCleanRefs.push(norm.cleanRef);
    allEntries.push({
      rawReference: norm.rawReference,
      cleanRef: norm.cleanRef,
      isAlternate: true,
      lookupIds: norm.lookupIds,
      writeIds: norm.writeIds,
    });
  }

  const lookupSet = new Set<string>();
  const variantsSet = new Set<string>();
  const writeIdMeta = new Map<
    string,
    { cleanRef: string; rawReference: string; isAlternate: boolean }
  >();

  for (const entry of allEntries) {
    entry.lookupIds.forEach((id) => lookupSet.add(id));
    buildReferenceLookupVariants(entry.rawReference, allowLetters).forEach((v) =>
      variantsSet.add(v)
    );
    for (const wid of entry.writeIds) {
      if (!writeIdMeta.has(wid)) {
        writeIdMeta.set(wid, {
          cleanRef: entry.cleanRef,
          rawReference: entry.rawReference,
          isAlternate: entry.isAlternate,
        });
      }
    }
  }

  return {
    primaryCleanRef: primaryNorm.cleanRef,
    primaryRawRef: primaryNorm.rawReference,
    alternateCleanRefs,
    allEntries,
    lookupIds: [...lookupSet],
    writeIdMeta,
    allLookupVariants: [...variantsSet],
  };
}

function extractPabiloMetadata(raw: Record<string, unknown> | null | undefined): {
  pabiloPaymentId: string | null;
  bankReferenceId: string | null;
  bankReferenceClean: string | null;
  lockIds: string[];
} {
  if (!raw || typeof raw !== 'object') {
    return {
      pabiloPaymentId: null,
      bankReferenceId: null,
      bankReferenceClean: null,
      lockIds: [],
    };
  }
  const data = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<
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

  const rawMovementId = nested
    ? (nested.id ?? nested.payment_id ?? nested.movement_id)
    : (data.id ??
      data.pabilo_id ??
      data.user_bank_payment_id ??
      data.payment_id ??
      data.movement_id);
  const pabiloPaymentId =
    typeof rawMovementId === 'number' && Number.isFinite(rawMovementId)
      ? String(rawMovementId)
      : typeof rawMovementId === 'string' && rawMovementId.trim().length > 0
        ? rawMovementId.trim().replace(/[^\w.-]/g, '_')
        : null;

  const rawBankReferenceId =
    nested?.bank_reference_id ??
    nested?.bankReferenceId ??
    data.bank_reference_id ??
    data.bankReferenceId;
  const bankReferenceId =
    typeof rawBankReferenceId === 'string' || typeof rawBankReferenceId === 'number'
      ? String(rawBankReferenceId).trim() || null
      : null;
  const bankReferenceClean = bankReferenceId
    ? normalizeReference(bankReferenceId, false) || null
    : null;

  const lockIds = new Set<string>();
  if (pabiloPaymentId) lockIds.add(`pabilo_id_${pabiloPaymentId}`);
  if (bankReferenceClean) {
    lockIds.add(`bank_ref_${bankReferenceClean}`);
    lockIds.add(bankReferenceClean);
  }
  return {
    pabiloPaymentId,
    bankReferenceId,
    bankReferenceClean,
    lockIds: [...lockIds],
  };
}

function resolveContingencyBankAccount(
  bankAccountId: string | null | undefined,
  orderBankSnapshot: Partial<BankAccountInfo> | null | undefined,
  configBank: Partial<BankAccountInfo>
): { resolved: bankLedgerService.ResolvedBankAccount; snapshot: Order['payment']['bankSnapshot'] } {
  const fallback = {
    code: configBank?.code || '0102',
    name: configBank?.name || 'Banco de Venezuela',
    idNumber: configBank?.idNumber || '',
    phone: configBank?.phone || '',
  };
  const requestedId = String(bankAccountId ?? '').trim();

  if (requestedId && requestedId !== 'default') {
    const parsed = bankLedgerService.parseAccountKey(requestedId);
    const activeResolved = bankLedgerService.resolveBankAccount(fallback, fallback);
    const useActiveMeta = parsed.accountKey === activeResolved.accountKey;
    const bankName = useActiveMeta ? fallback.name : parsed.bankName;
    const resolved: bankLedgerService.ResolvedBankAccount = {
      ...parsed,
      bankName,
      label: bankLedgerService.formatAccountLabel({
        bankCode: parsed.bankCode,
        bankName,
        cedula: parsed.cedula,
        phone: parsed.phone,
      }),
    };
    return {
      resolved,
      snapshot: {
        code: resolved.bankCode,
        name: resolved.bankName,
        idNumber: useActiveMeta ? fallback.idNumber : resolved.cedula,
        phone: useActiveMeta ? fallback.phone : resolved.phone,
      },
    };
  }

  const baseSnapshot =
    orderBankSnapshot &&
    orderBankSnapshot.code &&
    (orderBankSnapshot.phone || orderBankSnapshot.idNumber)
      ? orderBankSnapshot
      : fallback;

  const resolved = bankLedgerService.resolveBankAccount(baseSnapshot, fallback);
  return {
    resolved,
    snapshot: {
      code: resolved.bankCode,
      name: resolved.bankName,
      idNumber: baseSnapshot.idNumber || resolved.cedula,
      phone: baseSnapshot.phone || resolved.phone,
    },
  };
}

function buildLockConflictError(
  lockId: string,
  data: Record<string, unknown> | undefined
): ReturnType<typeof conflict> {
  const existingOrderId = typeof data?.orderId === 'string' && data.orderId ? data.orderId : null;
  const existingOrderCode =
    typeof data?.orderCode === 'string' && data.orderCode.trim() ? data.orderCode.trim() : null;
  const burnedAt = data?.burnedAt ?? data?.createdAt ?? null;
  const burnedBy =
    typeof data?.burnedByEmail === 'string' && data.burnedByEmail
      ? data.burnedByEmail
      : typeof data?.burnedBy === 'string' && data.burnedBy
        ? data.burnedBy
        : typeof data?.uid === 'string' && data.uid
          ? data.uid
          : null;
  const source =
    typeof data?.source === 'string' && data.source
      ? data.source
      : typeof data?.kind === 'string' && data.kind
        ? data.kind
        : 'paymentRefs';

  const orderLabel = existingOrderCode
    ? `la orden ${existingOrderCode}`
    : existingOrderId === CONTINGENCY_FALLBACK_ORDER_ID
      ? 'contingencia manual'
      : existingOrderId
        ? `la orden ${existingOrderId}`
        : 'otra operación';
  const dateLabel = burnedAt ? ` el ${formatBurnedAt(burnedAt)}` : '';

  return conflict(
    `Esa referencia ya fue quemada en ${orderLabel}${dateLabel}.`,
    {
      lockId,
      existingOrderId,
      existingOrderCode,
      burnedAt: burnedAt ? formatBurnedAt(burnedAt) : null,
      burnedBy,
      source,
    }
  );
}

async function checkExternalOrderAndLedgerConflict(
  database: FirebaseFirestore.Firestore,
  variants: string[],
  excludeOrderId?: string | null,
  options?: { excludeLedgerId?: string | null; skipBankLedger?: boolean }
): Promise<void> {
  if (variants.length === 0) return;
  const oCol = database.collection('orders');
  const lCol = database.collection('bankLedger');
  const chunks: string[][] = [];
  for (let i = 0; i < variants.length; i += 10) {
    chunks.push(variants.slice(i, i + 10));
  }

  for (const safeVariants of chunks) {
    const queries: Promise<FirebaseFirestore.QuerySnapshot>[] = [
      oCol.where('referencia', 'in', safeVariants).limit(10).get(),
      oCol.where('payment.reference', 'in', safeVariants).limit(10).get(),
    ];
    if (!options?.skipBankLedger) {
      queries.push(lCol.where('reference', 'in', safeVariants).limit(10).get());
    }
    const [byReferencia, byPaymentRef, byLedger] = await Promise.all(queries);

    for (const doc of [...byReferencia.docs, ...byPaymentRef.docs]) {
      if (excludeOrderId && doc.id === excludeOrderId) continue;
      const data = (doc.data() ?? {}) as Partial<Order>;
      if (data.status && ['cancelled', 'expired'].includes(data.status)) continue;
      const orderCode = data.code || doc.id;
      const usedAt = data.payment?.verifiedAt ?? data.updatedAt ?? data.createdAt ?? null;
      throw conflict(
        `Esa referencia ya está registrada en la orden ${orderCode}${usedAt ? ` (${formatBurnedAt(usedAt)})` : ''}.`,
        {
          source: 'orders',
          existingOrderId: doc.id,
          existingOrderCode: orderCode,
          burnedAt: usedAt ? formatBurnedAt(usedAt) : null,
        }
      );
    }

    if (byLedger) {
      for (const doc of byLedger.docs) {
        if (options?.excludeLedgerId && doc.id === options.excludeLedgerId) continue;
        const data = (doc.data() ?? {}) as {
          orderId?: string | null;
          orderCode?: string | null;
          createdAt?: unknown;
          createdBy?: string | null;
        };
        if (excludeOrderId && data.orderId === excludeOrderId) continue;
        const label = data.orderCode || data.orderId || doc.id;
        throw conflict(
          `Esa referencia ya existe en Caja Bs (${label}${data.createdAt ? `, ${formatBurnedAt(data.createdAt)}` : ''}).`,
          {
            source: 'bankLedger',
            existingOrderId: data.orderId ?? null,
            existingOrderCode: data.orderCode ?? null,
            burnedAt: data.createdAt ? formatBurnedAt(data.createdAt) : null,
            burnedBy: data.createdBy ?? null,
          }
        );
      }
    }
  }
}

function isCartOrder(order: Pick<Order, 'isCartOrder' | 'items'>): boolean {
  return order.isCartOrder === true && Array.isArray(order.items) && order.items.length > 0;
}

function hasAutoItems(order: Pick<Order, 'isCartOrder' | 'items' | 'fulfillment'>): boolean {
  if (isCartOrder(order)) {
    return order.items!.some((item) => item.fulfillmentType === 'auto');
  }
  return order.fulfillment === 'auto';
}

async function decrementOrderStockSafe(
  order: Order,
  decrementStockFn: typeof catalog.decrementStock
): Promise<void> {
  if (isCartOrder(order)) {
    const qtyByProduct = new Map<string, number>();
    for (const item of order.items!) {
      qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) ?? 0) + item.quantity);
    }
    await Promise.all(
      [...qtyByProduct.entries()].map(([productId, qty]) => decrementStockFn(productId, qty))
    );
    return;
  }
  if (order.gameId !== 'wallet') {
    await decrementStockFn(order.productId, order.pricing.quantity);
  }
}

async function incrementOrderGameSalesSafe(
  order: Order,
  incrementGameSalesFn: typeof catalog.incrementGameSales
): Promise<void> {
  if (isCartOrder(order)) {
    const uniqueGames = [
      ...new Set(
        order.items!
          .map((item) => item.gameId)
          .filter((g) => g && g !== 'multi' && g !== 'wallet')
      ),
    ];
    await Promise.all(uniqueGames.map((gameId) => incrementGameSalesFn(gameId)));
    return;
  }
  if (order.gameId && order.gameId !== 'multi' && order.gameId !== 'wallet') {
    await incrementGameSalesFn(order.gameId);
  }
}

function appendAdminNote(existing: string | null | undefined, addition: string | null): string | null {
  const cleanAdd = addition?.trim();
  if (!cleanAdd) return existing ?? null;
  const cleanExisting = existing?.trim();
  if (!cleanExisting) return cleanAdd;
  if (cleanExisting.includes(cleanAdd)) return cleanExisting;
  return `${cleanExisting} | ${cleanAdd}`.slice(0, 1000);
}

/**
 * 1. Quema directa de una referencia de Pago Móvil en `paymentRefs` (contingencia).
 */
export async function burnPaymentReference(
  actor: AuthUser,
  input: BurnReferenceInput,
  deps?: ContingencyDeps
): Promise<BurnReferenceResult> {
  const database = deps?.firestore ?? db;
  const config = await (deps?.getConfigFn ?? getConfig)();
  const amountBs = round(Number(input.amountBs), 2);
  if (!Number.isFinite(amountBs) || amountBs <= 0) {
    throw invalidArgument('El monto en Bs debe ser mayor a 0.');
  }

  const refSet = normalizeContingencyReferenceSet(
    input.reference,
    Array.isArray(input.alternateReferences) ? input.alternateReferences : [],
    config,
    false
  );
  if (!refSet.primaryCleanRef) {
    throw invalidArgument('La referencia bancaria es obligatoria.');
  }
  const writeIds = [...refSet.writeIdMeta.keys()];
  const { resolved: bankAccount } = resolveContingencyBankAccount(
    input.bankAccountId,
    null,
    config.bank
  );

  const normalizedOrderCode = input.orderCode?.trim()
    ? input.orderCode.trim().toUpperCase().slice(0, 40)
    : null;
  const cleanNote = input.note?.trim() ? input.note.trim().slice(0, 500) : null;
  const ts = (deps?.nowFn ?? now)();
  const pRefs = database.collection('paymentRefs');

  // Falla en 409 si alguna variante (principal o alternas) ya fue registrada en una orden activa o en Caja Bs.
  await checkExternalOrderAndLedgerConflict(database, refSet.allLookupVariants, null);

  await database.runTransaction(async (tx) => {
    const snaps = await Promise.all(refSet.lookupIds.map((id) => tx.get(pRefs.doc(id))));
    for (const snap of snaps) {
      if (!snap.exists) continue;
      throw buildLockConflictError(snap.id, snap.data() as Record<string, unknown> | undefined);
    }

    for (const [lockId, meta] of refSet.writeIdMeta.entries()) {
      const isCanonical = lockId.startsWith('bank_ref_');
      tx.create(pRefs.doc(lockId), {
        orderId: CONTINGENCY_FALLBACK_ORDER_ID,
        orderCode: normalizedOrderCode,
        uid: actor.uid,
        reference: meta.cleanRef,
        rawReference: meta.rawReference,
        ...(meta.isAlternate
          ? { primaryReference: refSet.primaryCleanRef, isAlternate: true }
          : {}),
        source: CONTINGENCY_SOURCE,
        kind: isCanonical ? 'pabilo_canonical' : CONTINGENCY_SOURCE,
        burnedBy: actor.uid,
        burnedByEmail: actor.email ?? null,
        burnedAt: ts,
        createdAt: ts,
        amountBs,
        bankAccountId: bankAccount.accountKey,
        note: cleanNote,
      });
    }
  });

  return {
    burned: true,
    reference: refSet.primaryCleanRef,
    alternateReferences: refSet.alternateCleanRefs,
    rawReference: refSet.primaryRawRef,
    lockIds: writeIds,
    amountBs,
    bankAccountId: bankAccount.accountKey,
    bankLabel: bankAccount.label,
    orderCode: normalizedOrderCode,
    note: cleanNote,
    source: CONTINGENCY_SOURCE,
    burnedBy: actor.email ?? actor.uid,
    burnedAt: ts,
  };
}

/**
 * 2. Rescata y aprueba manualmente una orden existente (incluyendo `expired`,
 *    `cancelled`, `awaiting_payment`, `payment_rejected` y legacy `pending_payment`).
 */
export async function manualApproveOrder(
  actor: AuthUser,
  input: ManualApproveOrderInput,
  deps?: ContingencyDeps
): Promise<ManualApproveOrderResult> {
  const database = deps?.firestore ?? db;
  const config = await (deps?.getConfigFn ?? getConfig)();
  const { rawReference, cleanRef, lookupIds, writeIds } = normalizeContingencyReference(
    input.reference,
    config
  );
  const cleanNote = input.note?.trim() ? input.note.trim().slice(0, 500) : null;
  const ts = (deps?.nowFn ?? now)();

  const lookupVariants = buildReferenceLookupVariants(rawReference, false);
  await checkExternalOrderAndLedgerConflict(database, lookupVariants, input.orderId);

  const orderRef = database.collection('orders').doc(input.orderId);
  const pRefs = database.collection('paymentRefs');

  const txResult = await database.runTransaction(async (tx) => {
    const [orderSnap, ...lockSnaps] = await Promise.all([
      tx.get(orderRef),
      ...lookupIds.map((id) => tx.get(pRefs.doc(id))),
    ]);

    if (!orderSnap.exists) {
      throw notFound('Orden no encontrada.');
    }

    const current = { id: orderSnap.id, ...orderSnap.data() } as Order;
    const statusStr = String(current.status ?? '');

    if (BLOCKED_APPROVE_STATUSES.has(statusStr)) {
      throw failedPrecondition(
        statusStr === 'completed'
          ? 'Esta orden ya fue completada anteriormente.'
          : statusStr === 'refunded'
            ? 'Esta orden ya fue reembolsada y no puede aprobarse.'
            : `Esta orden ya está en estado "${statusStr}" (pagada o en proceso).`,
        { status: statusStr }
      );
    }

    if (current.dispatch?.completedAt != null || current.deliveredAccount != null) {
      throw failedPrecondition('Esta orden ya tiene evidencia de entrega registrada.');
    }

    if (!RESCUABLE_ORDER_STATUSES.has(statusStr)) {
      throw failedPrecondition(
        `El estado "${statusStr}" no admite aprobación manual de contingencia.`,
        { status: statusStr }
      );
    }

    if (
      (current.pricing?.walletAppliedUsd ?? 0) > 0 &&
      (current.pricing?.walletRefunded === true || current.refundedAt != null)
    ) {
      throw failedPrecondition(
        'Esta orden tenía RefillCoins aplicadas que ya fueron reembolsadas. Crea una orden manual nueva para evitar descuentos indebidos.',
        { walletRefunded: true }
      );
    }

    // Candados: 409 si pertenece a otra orden o a una quema suelta; permitido si ya es de esta orden.
    const existingLockIds = new Set<string>();
    for (const snap of lockSnaps) {
      if (!snap.exists) continue;
      const lockData = snap.data() as Record<string, unknown> | undefined;
      if (lockData?.orderId === current.id) {
        existingLockIds.add(snap.id);
        continue;
      }
      throw buildLockConflictError(snap.id, lockData);
    }

    const fallbackAmount = round(Number(current.pricing?.totalBs ?? current.montoBs ?? 0), 2);
    const effectiveAmountBs =
      typeof input.amountBs === 'number' && Number.isFinite(input.amountBs) && input.amountBs > 0
        ? round(input.amountBs, 2)
        : fallbackAmount;
    if (!Number.isFinite(effectiveAmountBs) || effectiveAmountBs <= 0) {
      throw invalidArgument('Debes indicar un monto en Bs válido mayor a 0.');
    }

    const { resolved: bankAccount, snapshot: bankSnapshot } = resolveContingencyBankAccount(
      input.bankAccountId,
      current.payment?.bankSnapshot,
      config.bank
    );

    const paymentMethod: PaymentMethod =
      current.payment?.method === 'transfer' ? 'transfer' : 'pagomovil_bdv';
    const isMarkCompleted = input.dispatchMode === 'mark_completed_only';
    const targetStatus: OrderStatus = isMarkCompleted ? 'completed' : 'paid';
    const targetEstado: OrderBusinessEstado = isMarkCompleted
      ? 'COMPLETADO'
      : hasAutoItems(current)
        ? 'PAGO_VALIDADO'
        : 'REVISION_MANUAL';
    const alreadyAccounted = current.metricsAccounted === true;
    const updatedNote = appendAdminNote(
      current.adminNote,
      cleanNote ? `[Contingencia] ${cleanNote}` : '[Contingencia] Pago aprobado manualmente.'
    );
    const updatedItems =
      isMarkCompleted && isCartOrder(current)
        ? current.items!.map((item) =>
            item.status === 'refunded'
              ? item
              : {
                  ...item,
                  status: 'completed' as const,
                  completedAt: item.completedAt ?? ts,
                }
          )
        : undefined;

    for (const lockId of writeIds) {
      if (existingLockIds.has(lockId)) continue;
      const isCanonical = lockId.startsWith('bank_ref_');
      tx.create(pRefs.doc(lockId), {
        orderId: current.id,
        orderCode: current.code,
        uid: current.uid,
        reference: cleanRef,
        rawReference,
        source: CONTINGENCY_SOURCE,
        kind: isCanonical ? 'pabilo_canonical' : CONTINGENCY_SOURCE,
        burnedBy: actor.uid,
        burnedByEmail: actor.email ?? null,
        burnedAt: ts,
        createdAt: ts,
        amountBs: effectiveAmountBs,
        bankAccountId: bankAccount.accountKey,
        note: cleanNote,
      });
    }

    const patch: Record<string, unknown> = {
      status: targetStatus,
      estado: targetEstado,
      referencia: cleanRef,
      montoBs: effectiveAmountBs,
      adminNote: updatedNote,
      updatedAt: ts,
      payment: {
        method: paymentMethod,
        reference: cleanRef,
        reportedAmountBs: effectiveAmountBs,
        paidBs: effectiveAmountBs,
        verifiedAt: ts,
        verifiedBy: 'admin_manual',
        bankAccountId: bankAccount.accountKey,
        bankSnapshot,
        lastAttemptedReference: FieldValue.delete(),
        timeoutPendingRef: FieldValue.delete(),
        timeoutPendingAt: FieldValue.delete(),
      },
    };

    if (isMarkCompleted) {
      patch.metricsAccounted = true;
      patch.completedAt = ts;
      patch.reviewDeadline = null;
      patch.providerError = null;
      patch.dispatch = {
        ...current.dispatch,
        completedAt: ts,
        lastError: null,
      };
      if (updatedItems) {
        patch.items = updatedItems;
      }
    }

    tx.set(orderRef, patch, { merge: true });

    const nextOrder: Order = {
      ...current,
      ...(updatedItems ? { items: updatedItems } : {}),
      status: targetStatus,
      estado: targetEstado,
      referencia: cleanRef,
      montoBs: effectiveAmountBs,
      adminNote: updatedNote,
      metricsAccounted: isMarkCompleted ? true : current.metricsAccounted,
      updatedAt: ts,
      payment: {
        ...current.payment,
        method: paymentMethod,
        reference: cleanRef,
        reportedAmountBs: effectiveAmountBs,
        paidBs: effectiveAmountBs,
        verifiedAt: ts,
        verifiedBy: 'admin_manual',
        bankAccountId: bankAccount.accountKey,
        bankSnapshot,
      },
      dispatch: isMarkCompleted
        ? { ...current.dispatch, completedAt: ts, lastError: null }
        : current.dispatch,
    };

    return {
      order: nextOrder,
      previousStatus: statusStr,
      effectiveAmountBs,
      bankAccount,
      bankSnapshot,
      paymentMethod,
      alreadyAccounted,
    };
  });

  const { order, effectiveAmountBs, bankAccount, bankSnapshot, paymentMethod, alreadyAccounted } =
    txResult;

  // Registro en Caja Bs (idempotente por accountKey + referencia).
  let bankLedgerRecorded = false;
  try {
    const recordInflow = deps?.recordInflowFn ?? bankLedgerService.recordInflow;
    const isWhatsapp = order.origen === 'WHATSAPP' || order.canal === 'WHATSAPP';
    const inflowRes = await recordInflow({
      bankSnapshot,
      fallbackBank: config.bank,
      paymentMethod,
      amountBs: effectiveAmountBs,
      source: paymentMethod === 'transfer' ? 'manual_transfer' : isWhatsapp ? 'whatsapp' : 'web',
      orderId: order.id,
      orderCode: order.code,
      reference: cleanRef,
      note: cleanNote
        ? `Contingencia manual: ${cleanNote}`
        : `Pago aprobado manualmente (estado previo: ${txResult.previousStatus})`,
      bcvRateSnapshot: order.pricing?.rate ?? config.rate.value,
      createdAt: ts,
      createdBy: actor.email || actor.uid,
    });
    bankLedgerRecorded = Boolean(inflowRes.recorded || inflowRes.duplicate);
  } catch (err) {
    log.warn('No se pudo registrar ingreso de contingencia en bankLedger', {
      orderId: order.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const addEventFn = deps?.addEventFn ?? addEvent;
  const decrementStockFn = deps?.decrementStockFn ?? catalog.decrementStock;
  const consumeCouponFn = deps?.consumeCouponFn ?? couponsService.consume;
  const registerPurchaseFn = deps?.registerCompletedPurchaseFn ?? usersService.registerCompletedPurchase;
  const incrementGameSalesFn = deps?.incrementGameSalesFn ?? catalog.incrementGameSales;
  const accrueCommissionFn = deps?.accrueCommissionFn ?? creatorsService.accrueCommission;
  const trackEventFn = deps?.trackEventFn ?? statsService.trackEvent;
  const sendEmailFn = deps?.sendOrderEmailFn ?? sendOrderEmail;
  const notifyFn = deps?.notifyFn ?? notifications.notify;
  const sendPushFn = deps?.sendOrderPushFn ?? pushNotifications.sendOrderPush;
  const isGuest = isGuestWhatsappOrder(order);
  const isMarkCompleted = input.dispatchMode === 'mark_completed_only';

  await Promise.all([
    Promise.resolve(
      addEventFn({
        orderId: order.id,
        type: 'payment_verified',
        message: isMarkCompleted
          ? `Pago aprobado manualmente (contingencia) y orden marcada como completada sin re-despacho.${cleanNote ? ` Nota: ${cleanNote}` : ''}`
          : `Pago aprobado manualmente (contingencia, estado previo: ${txResult.previousStatus}). Ref: ${cleanRef}.`,
        status: order.status,
        actor: 'admin',
        actorUid: actor.uid,
        data: {
          reference: cleanRef,
          amountBs: effectiveAmountBs,
          bankAccountId: bankAccount.accountKey,
          dispatchMode: input.dispatchMode,
          previousStatus: txResult.previousStatus,
          verifiedBy: 'admin_manual',
        },
      })
    ).catch(() => {}),
    decrementOrderStockSafe(order, decrementStockFn).catch((err) =>
      log.warn('No se pudo descontar stock en manual-approve', {
        orderId: order.id,
        error: err instanceof Error ? err.message : String(err),
      })
    ),
    order.pricing?.couponCode
      ? Promise.resolve(
          consumeCouponFn(order.pricing.couponCode, {
            orderId: order.id,
            reservationKeys: order.pricing.couponReservationKeys,
          })
        ).catch(() => {})
      : Promise.resolve(),
  ]);

  let dispatched = false;
  let finalOrder = order;

  if (isMarkCompleted) {
    if (!alreadyAccounted) {
      await Promise.all([
        !isGuest
          ? Promise.resolve(registerPurchaseFn(order.uid, order.pricing.totalUsd)).catch((err) =>
              log.warn('No se pudo sumar gasto al usuario en manual-approve', {
                orderId: order.id,
                error: err instanceof Error ? err.message : String(err),
              })
            )
          : Promise.resolve(),
        incrementOrderGameSalesSafe(order, incrementGameSalesFn).catch(() => {}),
        Promise.resolve(accrueCommissionFn(order)).catch(() => {}),
        Promise.resolve(trackEventFn({ type: 'order_completed', order })).catch(() => {}),
      ]);
    }

    await Promise.all([
      Promise.resolve(sendEmailFn('delivered', order.id)).catch(() => {}),
      !isGuest
        ? Promise.resolve(
            notifyFn({
              uid: order.uid,
              title: '✅ ¡Tu recarga fue entregada!',
              body: `Tu orden ${order.code} ya fue completada por el equipo.`,
              type: 'order',
              link: `/orden/${order.id}`,
            })
          ).catch(() => {})
        : Promise.resolve(),
      !isGuest
        ? Promise.resolve(
            sendPushFn(order, 'completed', {
              title: '✅ ¡Recarga completada!',
              body: `Tu orden ${order.code} ya fue entregada.`,
              type: 'order_completed',
              orderId: order.id,
              orderCode: order.code,
              route: `/orden/${order.id}`,
            })
          ).catch(() => {})
        : Promise.resolve(),
    ]);
  } else {
    // `auto_dispatch`: dispara el flujo real de entrega.
    if (order.gameId === 'wallet') {
      const moveWalletFn = deps?.moveWalletFn ?? usersService.moveWallet;
      await moveWalletFn({
        uid: order.uid,
        deltaUsd: order.pricing.totalUsd,
        reason: `Recarga de saldo (Orden ${order.code} · contingencia)`,
        orderId: order.id,
        orderCode: order.code,
      });
      await orderRef.update({
        status: 'completed',
        estado: 'COMPLETADO',
        completedAt: FieldValue.serverTimestamp(),
        metricsAccounted: true,
        updatedAt: ts,
      });
      if (!alreadyAccounted) {
        await Promise.all([
          !isGuest
            ? Promise.resolve(registerPurchaseFn(order.uid, order.pricing.totalUsd)).catch(() => {})
            : Promise.resolve(),
          Promise.resolve(trackEventFn({ type: 'order_completed', order: { ...order, status: 'completed' } })).catch(() => {}),
        ]);
      }
      dispatched = true;
    } else if (hasAutoItems(order)) {
      const dispatchFn = deps?.dispatchOrderFn ?? dispatchService.dispatchOrder;
      await dispatchFn(order.id, { actorUid: actor.uid });
      dispatched = true;
    } else {
      const prepareFn = deps?.prepareManualOrderFn ?? dispatchService.prepareManualOrder;
      await prepareFn(order.id);
      dispatched = true;
    }

    const refreshed = await orderRef.get();
    if (refreshed.exists) {
      finalOrder = { id: refreshed.id, ...refreshed.data() } as Order;
    }
  }

  return {
    order: finalOrder,
    reference: cleanRef,
    lockIds: writeIds,
    amountBs: effectiveAmountBs,
    bankAccountId: bankAccount.accountKey,
    bankLabel: bankAccount.label,
    dispatchMode: input.dispatchMode,
    bankLedgerRecorded,
    dispatched,
  };
}

async function resolveManualCreateCustomer(
  database: FirebaseFirestore.Firestore,
  userQuery: string | null | undefined,
  fallbackPhone: string | null | undefined,
  fallbackName: string | null | undefined,
  deps?: ContingencyDeps
): Promise<{
  matched: boolean;
  matchedBy: 'uid' | 'email' | 'phone' | null;
  uid: string | null;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  phone: string | null;
  phoneNormalized: string | null;
}> {
  const query = String(userQuery ?? '').trim();
  const explicitPhone = String(fallbackPhone ?? '').trim();
  const cleanName = String(fallbackName ?? '').trim() || null;
  const lookupFn = deps?.lookupCustomerFn ?? ((q) => adminPaymentVerifier.lookupCustomer(q));

  if (query) {
    if (query.includes('@')) {
      const res = await lookupFn({ email: query });
      if (res.found && res.user) {
        return {
          matched: true,
          matchedBy: 'email',
          uid: res.user.uid,
          email: res.user.email,
          displayName: res.user.displayName ?? cleanName,
          photoURL: null,
          phone: res.user.phone ?? (explicitPhone || null),
          phoneNormalized: normalizeWhatsappPhoneE164(res.user.phone || explicitPhone),
        };
      }
      return {
        matched: false,
        matchedBy: null,
        uid: null,
        email: query.toLowerCase(),
        displayName: cleanName,
        photoURL: null,
        phone: explicitPhone || null,
        phoneNormalized: normalizeWhatsappPhoneE164(explicitPhone),
      };
    }

    // Intento directo por UID en Firestore.
    const directSnap = await database.collection('users').doc(query).get();
    if (directSnap.exists) {
      const u = directSnap.data() as {
        email?: string | null;
        displayName?: string | null;
        photoURL?: string | null;
        phone?: string | null;
      };
      return {
        matched: true,
        matchedBy: 'uid',
        uid: directSnap.id,
        email: u.email ?? null,
        displayName: u.displayName ?? cleanName,
        photoURL: u.photoURL ?? null,
        phone: u.phone ?? (explicitPhone || null),
        phoneNormalized: normalizeWhatsappPhoneE164(u.phone || explicitPhone),
      };
    }

    // Si parece un teléfono, buscar usuario vinculado por teléfono.
    const queryDigits = query.replace(/\D/g, '');
    if (queryDigits.length >= 10) {
      const res = await lookupFn({ phone: query });
      if (res.found && res.user) {
        return {
          matched: true,
          matchedBy: 'phone',
          uid: res.user.uid,
          email: res.user.email,
          displayName: res.user.displayName ?? cleanName,
          photoURL: null,
          phone: res.user.phone ?? query,
          phoneNormalized: normalizeWhatsappPhoneE164(res.user.phone || query),
        };
      }
      return {
        matched: false,
        matchedBy: null,
        uid: null,
        email: null,
        displayName: cleanName,
        photoURL: null,
        phone: query,
        phoneNormalized: normalizeWhatsappPhoneE164(query),
      };
    }
  }

  if (explicitPhone) {
    const res = await lookupFn({ phone: explicitPhone });
    if (res.found && res.user) {
      return {
        matched: true,
        matchedBy: 'phone',
        uid: res.user.uid,
        email: res.user.email,
        displayName: res.user.displayName ?? cleanName,
        photoURL: null,
        phone: res.user.phone ?? explicitPhone,
        phoneNormalized: normalizeWhatsappPhoneE164(res.user.phone || explicitPhone),
      };
    }
    return {
      matched: false,
      matchedBy: null,
      uid: null,
      email: null,
      displayName: cleanName,
      photoURL: null,
      phone: explicitPhone,
      phoneNormalized: normalizeWhatsappPhoneE164(explicitPhone),
    };
  }

  return {
    matched: false,
    matchedBy: null,
    uid: null,
    email: null,
    displayName: cleanName,
    photoURL: null,
    phone: null,
    phoneNormalized: null,
  };
}

/**
 * 3. Crea una orden manual desde Admin (catálogo o producto personalizado ej.
 *    TikTok), quema/revincula referencias principal y alternas en
 *    `paymentRefs`, crea/vincula/omite `bankLedger`, soporta excedentes y
 *    protege despachos automáticos y métricas.
 */
export async function manualCreateOrder(
  actor: AuthUser,
  input: ManualCreateOrderInput,
  deps?: ContingencyDeps
): Promise<ManualCreateOrderResult> {
  const database = deps?.firestore ?? db;
  const config = await (deps?.getConfigFn ?? getConfig)();

  const itemMode: ManualItemMode = input.itemMode === 'custom' ? 'custom' : 'catalog';
  const ledgerMode: ManualLedgerMode = input.ledgerMode ?? 'create_new';
  const verifyWithPabilo = input.verifyWithPabilo === true;
  if (verifyWithPabilo && ledgerMode !== 'create_new') {
    throw invalidArgument(
      'La verificación en Pabilo solo está permitida al crear un ingreso nuevo en Caja Bs.'
    );
  }
  const hasPreverifiedInput = Boolean(
    input.preverifiedPabilo &&
      (String(input.preverifiedPabilo.pabiloPaymentId ?? '').trim() ||
        String(input.preverifiedPabilo.bankReferenceId ?? '').trim())
  );
  if (hasPreverifiedInput && ledgerMode === 'link_existing') {
    throw invalidArgument(
      'No puedes combinar preverifiedPabilo con un ingreso existente de Caja Bs.'
    );
  }
  const effectiveDispatchMode: ManualDispatchMode =
    input.dispatchMode ?? 'mark_completed_only';
  const explicitInitialStatus: ManualInitialStatus | null =
    input.initialStatus === 'completed' || input.initialStatus === 'awaiting_manual'
      ? input.initialStatus
      : null;

  const quantity = Math.max(1, Math.min(10, Math.trunc(input.quantity ?? 1)));
  const cleanNote = input.note?.trim() ? input.note.trim().slice(0, 500) : null;
  const paymentLabel = input.paymentLabel?.trim()
    ? input.paymentLabel.trim().slice(0, 80)
    : null;
  const paymentMethod: PaymentMethod =
    input.paymentMethod ?? (ledgerMode === 'none' ? 'transfer' : 'pagomovil_bdv');
  const allowLetters = paymentMethod === 'binance_pay' || ledgerMode === 'none';

  // Si se vincula un ingreso existente en Caja Bs, pre-leemos sus datos para
  // defaults (monto pagado, referencia, cuenta) y descubrimiento de candados
  // previos. Dentro de la transacción se re-lee y re-valida estrictamente.
  const existingLedgerId =
    ledgerMode === 'link_existing' ? String(input.existingLedgerId ?? '').trim() : '';
  if (ledgerMode === 'link_existing' && !existingLedgerId) {
    throw invalidArgument(
      'Debes seleccionar un ingreso existente de Caja Bs para vincular.'
    );
  }
  const existingLedgerRef = existingLedgerId
    ? database.collection('bankLedger').doc(existingLedgerId)
    : null;
  let preLedgerEntry: Record<string, unknown> | null = null;
  let prePreviousOrderId: string | null = null;

  if (existingLedgerRef) {
    const preSnap = await existingLedgerRef.get();
    if (!preSnap.exists) {
      throw notFound('El ingreso de Caja Bs seleccionado no existe.');
    }
    const data = (preSnap.data() ?? {}) as Record<string, unknown>;
    if (
      !bankLedgerService.isLedgerEntryLinkable({
        type: data.type as never,
        orderId: (data.orderId as string | null) ?? null,
        orderCode: (data.orderCode as string | null) ?? null,
      })
    ) {
      const label =
        typeof data.orderCode === 'string' && data.orderCode
          ? data.orderCode
          : String(data.orderId ?? existingLedgerId);
      throw conflict(
        `Ese movimiento de Caja Bs ya está vinculado a la orden ${label}.`,
        {
          source: 'bankLedger',
          existingLedgerId,
          existingOrderId: (data.orderId as string | null) ?? null,
          existingOrderCode: (data.orderCode as string | null) ?? null,
        }
      );
    }
    preLedgerEntry = data;
    const rawPrevOrderId = String(data.orderId ?? '').trim();
    prePreviousOrderId = rawPrevOrderId || null;
  }

  // Resolución de juego/producto (catálogo vs manual personalizado).
  let resolvedGameId = '';
  let resolvedGameName = '';
  let resolvedProviderGameId: number | string | null = null;
  let resolvedProviderFamily: Order['providerFamily'] = 'topup';
  let resolvedProductId = '';
  let resolvedProductName = '';
  let resolvedProductSku = '';
  let resolvedProductAmount: number | null = 1;
  let resolvedProductBonus: number | null = null;
  let orderProvider = 'manual';
  let effectiveFulfillment: 'auto' | 'manual' = 'manual';
  let plannedCalls: Order['dispatch']['calls'] = [];
  let productIds: Array<number | string> = [];
  let playerData: { playerId: string; playerId2: string | null; values: Record<string, string> } = {
    playerId: '',
    playerId2: null,
    values: {},
  };
  let deliveryEmail: string | null = null;
  let matchedCatalogGame = false;
  let unitUsd = 0;
  let subtotalUsd = 0;
  let totalUsd = 0;
  let costUsd = 0;
  let profitUsd = 0;
  let saleAmountBs = 0;
  let paidBs = 0;
  let explicitSaleBs: number | null = null;
  let catalogTotalBs = 0;

  const rate = Number(config.rate?.value ?? 0);

  if (itemMode === 'catalog') {
    const gameId = String(input.gameId ?? '').trim();
    const productId = String(input.productId ?? '').trim();
    if (!gameId || !productId) {
      throw invalidArgument('Selecciona un juego y un paquete del catálogo.');
    }

    const [game, product] = await Promise.all([
      (deps?.getGameFn ?? catalog.getGame)(gameId),
      (deps?.getProductFn ?? catalog.getProduct)(productId),
    ]);

    if (product.gameId !== game.id) {
      throw invalidArgument('Ese producto no pertenece al juego seleccionado.');
    }

    const maxQuantity = catalog.maxOrderQuantity(product, game);
    if (
      explicitInitialStatus === null &&
      effectiveDispatchMode === 'auto_dispatch' &&
      maxQuantity !== null &&
      quantity > maxQuantity
    ) {
      throw invalidArgument(
        'Esta recarga automática se despacha de a una unidad por orden.'
      );
    }

    const rawPlayerFields = input.playerFields ?? {};
    playerData =
      product.requiresDeliveryEmail === false
        ? { playerId: '', playerId2: null, values: {} }
        : catalog.resolvePlayerData(rawPlayerFields, game);
    deliveryEmail =
      product.requiresDeliveryEmail === true
        ? (
            rawPlayerFields.deliveryEmail ??
            rawPlayerFields.targetEmail ??
            playerData.values.deliveryEmail ??
            playerData.values.targetEmail ??
            ''
          ).trim() || null
        : null;

    const rawProvider =
      product.provider ??
      game.provider ??
      (product.fulfillment === 'manual' ? 'manual' : 'centralone');
    orderProvider = normalizeReadProvider(rawProvider);
    const providerDispatchMode = await (deps?.resolveDispatchModeFn ?? resolveDispatchMode)(
      orderProvider
    );
    const hasCentralOneCall = (product.calls ?? []).some((call) =>
      isCentralOneProvider(call.provider ?? orderProvider)
    );
    effectiveFulfillment =
      explicitInitialStatus === 'awaiting_manual'
        ? 'manual'
        : product.fulfillment === 'manual' ||
            (providerDispatchMode === 'manual' && !hasCentralOneCall)
          ? 'manual'
          : 'auto';

    const callsToPlan = (product.calls ?? []).map((call) => {
      const callProvider = normalizeReadProvider(call.provider ?? orderProvider);
      if (!isCentralOneProvider(callProvider) || Array.isArray(call.targetFields)) {
        return { ...call, provider: callProvider };
      }
      return Array.isArray(product.targetFields)
        ? { ...call, provider: callProvider, targetFields: [...product.targetFields] }
        : { ...call, provider: callProvider };
    });

    plannedCalls =
      effectiveFulfillment === 'auto' && explicitInitialStatus === null
        ? Array.from({ length: quantity }, () => dispatchService.buildCallPlan(callsToPlan))
            .flat()
            .map((call, index) => ({ ...call, index }))
        : [];
    productIds = (product.calls ?? []).flatMap((c) =>
      Array.from({ length: Math.max(1, c.quantity * quantity) }, () => c.packageId)
    );

    resolvedGameId = game.id;
    resolvedGameName = game.name;
    resolvedProviderGameId = game.apiGameId;
    resolvedProviderFamily = game.providerFamily ?? 'topup';
    resolvedProductId = product.id;
    resolvedProductName = product.name;
    resolvedProductSku = product.sku;
    resolvedProductAmount = product.amount;
    resolvedProductBonus = product.bonus;
    matchedCatalogGame = true;

    unitUsd = round(product.priceUsd, 4);
    subtotalUsd = round(unitUsd * quantity, 4);
    totalUsd = subtotalUsd;
    costUsd = round(product.costUsd * quantity, 4);
    profitUsd = round(totalUsd - costUsd, 4);
    catalogTotalBs = rate > 0 ? usdToBs(totalUsd, rate, config.pricing?.roundToBs ?? 1) : 0;

    explicitSaleBs =
      input.saleAmountBs !== undefined && input.saleAmountBs !== null
        ? round(Number(input.saleAmountBs), 2)
        : null;
    const rawAmountBs =
      input.amountBs !== undefined && input.amountBs !== null
        ? round(Number(input.amountBs), 2)
        : null;
    const rawPaidBs =
      input.paidBs !== undefined && input.paidBs !== null
        ? round(Number(input.paidBs), 2)
        : null;
    const ledgerAmt = preLedgerEntry ? round(Number(preLedgerEntry.amountBs ?? 0), 2) : null;

    paidBs =
      rawPaidBs ??
      rawAmountBs ??
      (ledgerAmt && ledgerAmt > 0 ? ledgerAmt : null) ??
      explicitSaleBs ??
      0;
    saleAmountBs = explicitSaleBs ?? rawAmountBs ?? paidBs;

    if (!Number.isFinite(saleAmountBs) || saleAmountBs <= 0) {
      throw invalidArgument('El monto de venta en Bs debe ser mayor a 0.');
    }
    if (!Number.isFinite(paidBs) || paidBs <= 0) {
      throw invalidArgument('El monto pagado en Bs debe ser mayor a 0.');
    }
  } else {
    // Modo producto manual fuera de catálogo (ej. TikTok, servicios personalizados).
    const customGameName = String(input.customGameName ?? '').trim().slice(0, 120);
    const customProductName = String(input.customProductName ?? '').trim().slice(0, 160);
    if (!customGameName) {
      throw invalidArgument('Indica el nombre del juego o servicio (ej. TikTok).');
    }
    if (!customProductName) {
      throw invalidArgument('Indica el nombre del producto (ej. 1400 Monedas).');
    }

    const customGameIdRaw = String(input.customGameId ?? '').trim();
    const gameSlug = slugify(customGameIdRaw || customGameName) || 'producto';
    const nameSlug = slugify(customGameName);
    const nameLower = customGameName.toLowerCase();

    try {
      const listGamesFn = deps?.listGamesFn ?? catalog.listGames;
      const allGames = await listGamesFn({ onlyActive: false });
      const found = allGames.find((g) => {
        const gid = String(g.id ?? '').toLowerCase();
        const gname = String(g.name ?? '').trim().toLowerCase();
        const gslug = slugify(g.name ?? '');
        if (customGameIdRaw && (gid === customGameIdRaw.toLowerCase() || gslug === slugify(customGameIdRaw))) {
          return true;
        }
        return (
          gid === gameSlug ||
          gslug === nameSlug ||
          (nameLower.length > 0 && gname === nameLower)
        );
      });
      if (found) {
        resolvedGameId = found.id;
        matchedCatalogGame = true;
      } else {
        resolvedGameId = gameSlug.startsWith('manual-') ? gameSlug : `manual-${gameSlug}`;
      }
    } catch {
      resolvedGameId = gameSlug.startsWith('manual-') ? gameSlug : `manual-${gameSlug}`;
    }

    resolvedGameName = customGameName;
    resolvedProviderGameId = null;
    resolvedProviderFamily = 'topup';
    resolvedProductId = `custom-${slugify(customProductName) || 'item'}`;
    resolvedProductName = customProductName;
    resolvedProductSku = 'MANUAL-CUSTOM';
    resolvedProductAmount = quantity;
    resolvedProductBonus = null;
    orderProvider = 'manual';
    effectiveFulfillment = 'manual';
    plannedCalls = [];
    productIds = [];

    const cleanTarget = String(input.targetPayload ?? '').trim().slice(0, 300);
    playerData = {
      playerId: cleanTarget,
      playerId2: null,
      values: cleanTarget ? { target: cleanTarget } : {},
    };

    const rawSaleInput = input.saleAmountBs ?? input.amountBs ?? null;
    const rawPaidInput =
      input.paidBs ??
      input.amountBs ??
      (preLedgerEntry && Number(preLedgerEntry.amountBs ?? 0) > 0
        ? Number(preLedgerEntry.amountBs)
        : null);
    const rawPriceUsd =
      input.priceUsd !== undefined && input.priceUsd !== null
        ? Number(input.priceUsd)
        : null;
    const rawCostUsd =
      input.costUsd !== undefined && input.costUsd !== null
        ? Number(input.costUsd)
        : 0;

    if (!Number.isFinite(rawCostUsd) || rawCostUsd < 0) {
      throw invalidArgument('El costo en USD debe ser un número mayor o igual a 0.');
    }

    if (rawSaleInput !== null && Number.isFinite(Number(rawSaleInput)) && Number(rawSaleInput) > 0) {
      saleAmountBs = round(Number(rawSaleInput), 2);
    } else if (rawPriceUsd !== null && Number.isFinite(rawPriceUsd) && rawPriceUsd > 0 && rate > 0) {
      saleAmountBs = usdToBs(rawPriceUsd, rate, config.pricing?.roundToBs ?? 1);
      if (saleAmountBs <= 0) saleAmountBs = round(rawPriceUsd * rate, 2);
    }

    if (!Number.isFinite(saleAmountBs) || saleAmountBs <= 0) {
      throw invalidArgument('El precio de venta en Bs debe ser mayor a 0.');
    }
    explicitSaleBs = saleAmountBs;

    paidBs = rawPaidInput !== null ? round(Number(rawPaidInput), 2) : saleAmountBs;
    if (!Number.isFinite(paidBs) || paidBs < 0 || (ledgerMode !== 'none' && paidBs <= 0)) {
      throw invalidArgument('El monto pagado en Bs debe ser válido y mayor a 0.');
    }

    if (rawPriceUsd !== null && Number.isFinite(rawPriceUsd) && rawPriceUsd > 0) {
      totalUsd = round(rawPriceUsd, 4);
    } else if (rate > 0) {
      totalUsd = round(saleAmountBs / rate, 4);
    } else {
      throw invalidArgument(
        'No hay tasa de referencia activa; indica el precio de venta en USD.'
      );
    }

    unitUsd = round(totalUsd / quantity, 4);
    subtotalUsd = totalUsd;
    costUsd = round(rawCostUsd, 4);
    profitUsd = round(totalUsd - costUsd, 4);
  }

  const overpaymentBs = paidBs > saleAmountBs ? round(paidBs - saleAmountBs, 2) : 0;
  const pendingRefundBs =
    overpaymentBs > 0 && input.markOverpaymentAsPendingRefund === true
      ? overpaymentBs
      : null;

  // Cuenta bancaria (si aplica).
  const ledgerBankSnapshot =
    ledgerMode === 'link_existing' && preLedgerEntry && !input.bankAccountId
      ? {
          code: String(preLedgerEntry.bankCode ?? config.bank?.code ?? '0102'),
          name: String(preLedgerEntry.bankName ?? config.bank?.name ?? 'Banco de Venezuela'),
          idNumber: String(preLedgerEntry.cedula ?? config.bank?.idNumber ?? ''),
          phone: String(preLedgerEntry.phone ?? config.bank?.phone ?? ''),
        }
      : null;
  const { resolved: bankAccount, snapshot: bankSnapshot } = resolveContingencyBankAccount(
    input.bankAccountId ??
      (ledgerMode === 'link_existing' && typeof preLedgerEntry?.accountKey === 'string'
        ? preLedgerEntry.accountKey
        : null),
    ledgerBankSnapshot,
    config.bank
  );

  // Normalización y validación de referencia principal + referencias alternas.
  const rawPrimaryRef =
    String(input.reference ?? '').trim() ||
    (ledgerMode === 'link_existing' && preLedgerEntry?.reference
      ? String(preLedgerEntry.reference)
      : '');
  const rawAlternates = Array.isArray(input.alternateReferences)
    ? [...input.alternateReferences]
    : [];
  if (ledgerMode === 'link_existing' && preLedgerEntry?.reference) {
    const ledgerRefStr = String(preLedgerEntry.reference).trim();
    if (ledgerRefStr && ledgerRefStr !== rawPrimaryRef) {
      rawAlternates.push(ledgerRefStr);
    }
  }
  if (ledgerMode !== 'none' && !rawPrimaryRef) {
    throw invalidArgument('La referencia bancaria es obligatoria.');
  }

  const refSet = normalizeContingencyReferenceSet(
    rawPrimaryRef,
    rawAlternates,
    config,
    allowLetters
  );

  // Pre-verificación fuera de la transacción contra órdenes activas y Caja Bs.
  if (refSet.allLookupVariants.length > 0) {
    await checkExternalOrderAndLedgerConflict(
      database,
      refSet.allLookupVariants,
      prePreviousOrderId,
      {
        excludeLedgerId: ledgerMode === 'link_existing' ? existingLedgerId : null,
        skipBankLedger: ledgerMode === 'none',
      }
    );
  }

  // Validación fail-closed adicional en `link_existing`: aunque `bankLedger`
  // conserve `orderId: cmp_*` sin `orderCode`, verificar si ya existe una orden
  // real en `orders` (incluyendo `orders/wa_<ref>`) para esa referencia.
  if (ledgerMode === 'link_existing') {
    const existingRealOrder = await bankLedgerService.findRealOrderByReferences(database, [
      typeof preLedgerEntry?.reference === 'string' ? preLedgerEntry.reference : null,
      refSet.primaryRawRef,
      refSet.primaryCleanRef,
      ...refSet.alternateCleanRefs,
    ]);
    if (existingRealOrder) {
      throw conflict(
        `Ese ingreso de Caja Bs ya tiene la orden real ${existingRealOrder.orderCode}.`,
        {
          source: 'orders',
          existingOrderId: existingRealOrder.orderId,
          existingOrderCode: existingRealOrder.orderCode,
          existingLedgerId,
        }
      );
    }
  }

  // En `link_existing`, descubrimos todos los candados previos apuntando al
  // `previousOrderId` (ej. `pabilo_id_*`, `bank_ref_*`, `{cleanRef}`) para
  // preservarlos y actualizarlos hacia la nueva orden dentro de la transacción.
  const pRefs = database.collection('paymentRefs');
  const discoveredPriorLockIds: string[] = [];
  if (ledgerMode === 'link_existing' && prePreviousOrderId) {
    const priorSnap = await pRefs.where('orderId', '==', prePreviousOrderId).get();
    for (const d of priorSnap.docs) {
      discoveredPriorLockIds.push(d.id);
    }
  }

  // Pre-chequeo de `paymentRefs` ANTES de invocar Pabilo (evita quemar en
  // Pabilo una referencia que ya está bloqueada localmente).
  if (verifyWithPabilo && refSet.lookupIds.length > 0) {
    const preLockSnaps = await Promise.all(
      refSet.lookupIds.map((id) => pRefs.doc(id).get())
    );
    for (const snap of preLockSnaps) {
      if (!snap.exists) continue;
      throw buildLockConflictError(snap.id, snap.data() as Record<string, unknown> | undefined);
    }
  }

  const safeFallbackPhone =
    input.customerPhone && !String(input.customerPhone).includes('@')
      ? input.customerPhone
      : null;
  const customerQuery =
    String(input.userId ?? '').trim() || String(input.userQuery ?? '').trim() || null;

  const customer = await resolveManualCreateCustomer(
    database,
    customerQuery,
    safeFallbackPhone,
    input.customerName,
    deps
  );

  const sanitizedCustomerPhone =
    customer.phone && !customer.phone.includes('@') ? customer.phone : null;
  const sanitizedContactPhone =
    customer.phoneNormalized && !customer.phoneNormalized.includes('@')
      ? customer.phoneNormalized
      : null;

  // Paso B: Verificación y quema opcional en Pabilo (solo `create_new`, tras
  // validar payload y conflictos previos en orders/bankLedger/paymentRefs).
  let pabiloVerification: ManualPabiloVerificationResult = {
    attempted: false,
    verified: false,
    pabiloPaymentId: null,
    bankReferenceId: null,
  };
  let pabiloRawResponse: Record<string, unknown> | null = null;
  let pabiloBankRefClean: string | null = null;
  let pabiloExtraLockIds: string[] = [];

  if (verifyWithPabilo) {
    pabiloVerification.attempted = true;
    const verifyFn = deps?.verifyPaymentFn ?? pabilo.verifyPayment;
    let pabiloResult: pabilo.PabiloVerifyResult;
    try {
      pabiloResult = await verifyFn({
        bankReference: refSet.primaryRawRef || refSet.primaryCleanRef,
        amount: paidBs,
        account: paymentMethod === 'binance_pay' ? 'binance' : 'bdv',
      });
    } catch (err) {
      const baseMsg =
        err instanceof Error
          ? err.message
          : 'No pudimos comunicarnos con Pabilo.';
      throw providerError(
        `${baseMsg} Si BDV/Pabilo está caído, puedes desactivar "Verificar y quemar en Pabilo" para registrar manualmente.`,
        {
          reason: 'pabilo_provider_error',
          reference: refSet.primaryCleanRef,
          paidBs,
        }
      );
    }

    const pabiloMeta = extractPabiloMetadata(pabiloResult.raw);

    if (!pabiloResult.found) {
      throw new AppError(
        'payment_rejected',
        `${pabiloResult.message || 'No encontramos ese pago en Pabilo.'} Verifica la referencia y el monto (${paidBs.toFixed(2)} Bs). Si BDV/Pabilo está caído, desactiva "Verificar y quemar en Pabilo".`,
        {
          reason: 'pabilo_not_found',
          reference: refSet.primaryCleanRef,
          paidBs,
        },
        422
      );
    }

    if (!pabiloResult.isNew) {
      throw conflict(
        "Pabilo indica que esta referencia ya fue consumida. Si ya la verificaste antes, desactiva 'Pasar por Pabilo' o usa 'Vincular existente'.",
        {
          reason: 'pabilo_already_used',
          reference: refSet.primaryCleanRef,
          pabiloPaymentId: pabiloMeta.pabiloPaymentId,
          bankReferenceId: pabiloMeta.bankReferenceId,
        }
      );
    }

    if (!pabiloResult.amountVerifiedByProvider) {
      const reported = Number(pabiloResult.reportedAmount ?? 0);
      const tolPct = Math.max(0, Number(config.checkout?.amountTolerancePercent ?? 1));
      const minAccepted = round(paidBs * (1 - tolPct / 100), 2);
      if (!Number.isFinite(reported) || reported <= 0) {
        throw new AppError(
          'payment_rejected',
          'Pabilo encontró la referencia pero no devolvió un monto legible para validar. Si BDV/Pabilo está presentando fallas, desactiva "Verificar y quemar en Pabilo".',
          {
            reason: 'pabilo_missing_amount',
            reference: refSet.primaryCleanRef,
            paidBs,
          },
          422
        );
      }
      if (reported < minAccepted) {
        throw new AppError(
          'payment_rejected',
          `El monto reportado por Pabilo (${reported.toFixed(2)} Bs) no cubre el monto pagado indicado (${paidBs.toFixed(2)} Bs). Revisa el monto o desactiva "Verificar y quemar en Pabilo" solo si corresponde.`,
          {
            reason: 'pabilo_amount_mismatch',
            reference: refSet.primaryCleanRef,
            expectedBs: paidBs,
            reportedBs: reported,
          },
          422
        );
      }
    }

    pabiloVerification = {
      attempted: true,
      verified: true,
      pabiloPaymentId: pabiloMeta.pabiloPaymentId,
      bankReferenceId: pabiloMeta.bankReferenceId,
    };
    pabiloRawResponse = pabiloResult.raw ?? { source: 'pabilo_admin_manual' };
    pabiloBankRefClean = pabiloMeta.bankReferenceClean;
    pabiloExtraLockIds = pabiloMeta.lockIds;
  } else if (hasPreverifiedInput && input.preverifiedPabilo) {
    // Pago ya verificado previamente en Verificador (no vuelve a llamar a Pabilo
    // para evitar `409 is_new: false`), pero conserva metadatos y candados canónicos.
    const preIdRaw = String(input.preverifiedPabilo.pabiloPaymentId ?? '').trim();
    const preId = preIdRaw ? preIdRaw.replace(/[^\w.-]/g, '_') : null;
    const preBankRef = String(input.preverifiedPabilo.bankReferenceId ?? '').trim() || null;
    const preBankRefClean = preBankRef
      ? normalizeReference(preBankRef, allowLetters) || null
      : null;

    const preLocks = new Set<string>();
    if (preId) preLocks.add(`pabilo_id_${preId}`);
    if (preBankRefClean) {
      preLocks.add(`bank_ref_${preBankRefClean}`);
      preLocks.add(preBankRefClean);
    }

    pabiloVerification = {
      attempted: false,
      verified: true,
      pabiloPaymentId: preId,
      bankReferenceId: preBankRef,
    };
    pabiloRawResponse = {
      source: 'pabilo_admin_manual',
      preverified: true,
      pabiloPaymentId: preId,
      bankReferenceId: preBankRef,
    };
    pabiloBankRefClean = preBankRefClean;
    pabiloExtraLockIds = [...preLocks];
  }

  const effectiveAlternateRefs = [
    ...new Set([
      ...refSet.alternateCleanRefs,
      ...(pabiloBankRefClean && pabiloBankRefClean !== refSet.primaryCleanRef
        ? [pabiloBankRefClean]
        : []),
    ]),
  ];

  // Expandir writeIdMeta con los candados devueltos por Pabilo.
  for (const extraLockId of pabiloExtraLockIds) {
    if (refSet.writeIdMeta.has(extraLockId)) continue;
    const isPabiloId = extraLockId.startsWith('pabilo_id_');
    const cleanRefForLock = isPabiloId
      ? refSet.primaryCleanRef
      : extraLockId.startsWith('bank_ref_')
        ? extraLockId.slice('bank_ref_'.length)
        : extraLockId;
    const rawRefForLock = isPabiloId
      ? refSet.primaryRawRef
      : pabiloVerification.bankReferenceId || cleanRefForLock;
    refSet.writeIdMeta.set(extraLockId, {
      cleanRef: cleanRefForLock,
      rawReference: rawRefForLock,
      isAlternate: !isPabiloId && cleanRefForLock !== refSet.primaryCleanRef,
    });
  }

  const ts = (deps?.nowFn ?? now)();
  const orderCode = (deps?.generateCodeFn ?? generateOrderCode)();
  const orderRef = database.collection('orders').doc();

  const isMatchedWebUser = customer.matched && Boolean(customer.uid);
  const orderUid = isMatchedWebUser
    ? customer.uid!
    : sanitizedContactPhone
      ? `whatsapp:${sanitizedContactPhone}`
      : `whatsapp:manual-${orderCode}`;

  const explicitSource = input.source ?? null;
  const orderSource = explicitSource ?? CONTINGENCY_SOURCE;
  const orderCanal: Order['canal'] =
    explicitSource === 'whatsapp'
      ? 'WHATSAPP'
      : explicitSource === 'web'
        ? 'WEB'
        : isMatchedWebUser
          ? 'WEB'
          : 'WHATSAPP';
  const ledgerSource: Exclude<bankLedgerService.RecordInflowInput['source'], 'withdrawal'> =
    explicitSource === 'whatsapp'
      ? 'whatsapp'
      : explicitSource === 'web'
        ? 'web'
        : explicitSource === 'transferencia'
          ? 'manual_transfer'
          : isMatchedWebUser
            ? 'web'
            : 'whatsapp';

  const resolvedInitialStatus: ManualInitialStatus | 'paid' = explicitInitialStatus
    ? explicitInitialStatus
    : itemMode === 'custom'
      ? effectiveDispatchMode === 'auto_dispatch'
        ? 'awaiting_manual'
        : 'completed'
      : effectiveDispatchMode === 'mark_completed_only'
        ? 'completed'
        : 'paid';

  const isMarkCompleted = resolvedInitialStatus === 'completed';
  const isAwaitingManual = resolvedInitialStatus === 'awaiting_manual';
  const isLegacyContingencyCall = itemMode === 'catalog' && explicitInitialStatus === null;
  const orderStatus: OrderStatus = resolvedInitialStatus;
  const orderEstado: OrderBusinessEstado = isMarkCompleted
    ? 'COMPLETADO'
    : isAwaitingManual
      ? 'REVISION_MANUAL'
      : effectiveFulfillment === 'auto'
        ? 'PAGO_VALIDADO'
        : 'REVISION_MANUAL';

  const notePrefix =
    itemMode === 'custom'
      ? '[Venta manual]'
      : explicitInitialStatus !== null
        ? '[Orden manual]'
        : '[Contingencia manual]';
  const ledgerNoteDetail =
    ledgerMode === 'none'
      ? ` · Fuera de Caja Bs${paymentLabel ? ` (${paymentLabel})` : ''}`
      : ledgerMode === 'link_existing'
        ? ` · Vinculada a Caja Bs (${existingLedgerId})`
        : '';
  const composedAdminNote = cleanNote
    ? `${notePrefix} ${cleanNote}${ledgerNoteDetail}`
    : `${notePrefix} Orden registrada desde panel Admin${ledgerNoteDetail}.`;

  const pricingTotalBs =
    explicitSaleBs !== null
      ? explicitSaleBs
      : catalogTotalBs > 0
        ? catalogTotalBs
        : saleAmountBs;

  const orderData: Omit<Order, 'id'> = {
    code: orderCode,
    uid: orderUid,
    userId: isMatchedWebUser ? customer.uid! : null,
    isGuestWhatsapp: !isMatchedWebUser,
    customerSource: isMatchedWebUser ? 'web' : 'whatsapp_guest',
    canal: orderCanal,
    origen: orderCanal,
    source: orderSource,
    ...(itemMode === 'custom' ? { isManualOffCatalog: true } : {}),
    referencia: refSet.primaryCleanRef || null,
    clienteContacto:
      sanitizedContactPhone ??
      customer.email ??
      deliveryEmail ??
      (isMatchedWebUser ? customer.uid! : 'contingencia-admin'),
    customerEmail: customer.email ?? deliveryEmail,
    customerPhone: sanitizedCustomerPhone,
    customerPhoneNormalized: sanitizedContactPhone,
    customerName: customer.displayName,
    juego: resolvedGameName,
    paqueteNombre: resolvedProductName,
    productIds,
    montoBs: saleAmountBs,
    tasaBcv: rate,
    montoUsd: totalUsd,
    costoProveedorUsd: costUsd,
    gananciaNetaUsd: profitUsd,
    tipoDespacho: effectiveFulfillment === 'auto' ? 'AUTOMATICO' : 'MANUAL',
    estado: orderEstado,
    subOrdenes: [],
    user: {
      email: customer.email,
      displayName: customer.displayName,
      photoURL: customer.photoURL,
    },
    gameId: resolvedGameId,
    gameName: resolvedGameName,
    providerGameId: resolvedProviderGameId,
    provider: orderProvider,
    providerFamily: resolvedProviderFamily,
    productId: resolvedProductId,
    productName: resolvedProductName,
    productSku: resolvedProductSku,
    productAmount: resolvedProductAmount,
    productBonus: resolvedProductBonus,
    fulfillment: effectiveFulfillment,
    playerId: playerData.playerId,
    playerId2: playerData.playerId2,
    playerNickname: null,
    playerFields: playerData.values,
    pricing: {
      unitUsd,
      quantity,
      subtotalUsd,
      discountUsd: 0,
      totalUsd,
      walletAppliedUsd: 0,
      amountDueUsd: totalUsd,
      rate,
      totalBs: pricingTotalBs,
      couponCode: null,
      creatorCode: null,
      costUsd,
      profitUsd,
      ...(overpaymentBs > 0 ? { overpaymentBs } : {}),
    },
    creator: null,
    contactPhone: sanitizedContactPhone,
    deliveryEmail,
    emailsSent: [],
    payment: {
      method: paymentMethod,
      reference: refSet.primaryCleanRef || null,
      reportedAmountBs: paidBs,
      partials: [],
      paidBs,
      verifiedAt: ts,
      verifiedBy: pabiloVerification.verified ? 'pabilo_admin_manual' : 'admin_manual',
      ...(pabiloVerification.verified
        ? {
            pabiloVerified: true,
            pabiloPaymentId: pabiloVerification.pabiloPaymentId,
            bankReferenceId: pabiloVerification.bankReferenceId,
          }
        : {}),
      bankAccountId: ledgerMode === 'none' ? null : bankAccount.accountKey,
      attempts: pabiloVerification.attempted ? 1 : 0,
      providerResponse: pabiloVerification.verified
        ? pabiloRawResponse
        : ledgerMode === 'none'
          ? { source: orderSource, ledgerMode: 'none', paymentLabel }
          : null,
      bankSnapshot:
        ledgerMode === 'none' && paymentMethod === 'binance_pay'
          ? { code: 'BINANCE', name: paymentLabel || 'Binance Pay', idNumber: '', phone: '' }
          : ledgerMode === 'none' && paymentMethod === 'wallet'
            ? { code: 'WALLET', name: paymentLabel || 'Saldo a favor', idNumber: '', phone: '' }
            : bankSnapshot,
      ...(overpaymentBs > 0 ? { overpaymentBs } : {}),
      ...(pendingRefundBs !== null ? { pendingRefundBs } : {}),
      ...(effectiveAlternateRefs.length > 0
        ? { alternateReferences: effectiveAlternateRefs }
        : {}),
    },
    dispatch: {
      calls: plannedCalls,
      startedAt: isMarkCompleted ? ts : null,
      completedAt: isMarkCompleted ? ts : null,
      lastError: null,
    },
    whatsappUrl: null,
    status: orderStatus,
    metricsAccounted: isMarkCompleted,
    customerNote: null,
    adminNote: composedAdminNote,
    ...(overpaymentBs > 0 ? { sobranteBs: overpaymentBs } : {}),
    createdAt: ts,
    updatedAt: ts,
    expiresAt: ts,
  };

  const lockSource = pabiloVerification.verified
    ? 'pabilo_admin_manual'
    : explicitSource ?? CONTINGENCY_SOURCE;
  const allLockIdsToRead = [
    ...new Set([
      ...refSet.lookupIds,
      ...pabiloExtraLockIds,
      ...discoveredPriorLockIds,
    ]),
  ];
  const relinkLockIds: string[] = [];
  const writtenLockIds: string[] = [];

  try {
    await database.runTransaction(async (tx) => {
    let txPreviousOrderId: string | null = null;
    if (existingLedgerRef) {
      const ledgerSnap = await tx.get(existingLedgerRef);
      if (!ledgerSnap.exists) {
        throw notFound('El ingreso de Caja Bs seleccionado no existe.');
      }
      const ledgerData = (ledgerSnap.data() ?? {}) as Record<string, unknown>;
      if (
        !bankLedgerService.isLedgerEntryLinkable({
          type: ledgerData.type as never,
          orderId: (ledgerData.orderId as string | null) ?? null,
          orderCode: (ledgerData.orderCode as string | null) ?? null,
        })
      ) {
        const label =
          typeof ledgerData.orderCode === 'string' && ledgerData.orderCode
            ? ledgerData.orderCode
            : String(ledgerData.orderId ?? existingLedgerId);
        throw conflict(
          `Ese movimiento de Caja Bs ya está vinculado a la orden ${label}.`,
          {
            source: 'bankLedger',
            existingLedgerId,
            existingOrderId: (ledgerData.orderId as string | null) ?? null,
            existingOrderCode: (ledgerData.orderCode as string | null) ?? null,
          }
        );
      }
      txPreviousOrderId = String(ledgerData.orderId ?? '').trim() || null;
      if (txPreviousOrderId !== prePreviousOrderId) {
        throw conflict(
          'El movimiento de Caja Bs cambió durante la operación. Recarga e intenta de nuevo.'
        );
      }
    }

    const lockSnaps =
      allLockIdsToRead.length > 0
        ? await Promise.all(allLockIdsToRead.map((id) => tx.get(pRefs.doc(id))))
        : [];

    const relinkSet = new Set<string>();
    for (const snap of lockSnaps) {
      if (!snap.exists) continue;
      const snapData = (snap.data() ?? {}) as Record<string, unknown>;
      const lockOwnerId = String(snapData.orderId ?? '').trim();
      if (
        ledgerMode === 'link_existing' &&
        txPreviousOrderId &&
        lockOwnerId === txPreviousOrderId
      ) {
        relinkSet.add(snap.id);
        relinkLockIds.push(snap.id);
        continue;
      }
      throw buildLockConflictError(snap.id, snapData);
    }

    // Preservar candados existentes del mismo pago (pabilo_id_*, bank_ref_*, cleanRef)
    // actualizando únicamente su apuntador hacia la nueva orden.
    for (const lockId of relinkSet) {
      tx.set(
        pRefs.doc(lockId),
        {
          orderId: orderRef.id,
          orderCode,
          previousOrderId: txPreviousOrderId,
          updatedAt: ts,
        },
        { merge: true }
      );
      writtenLockIds.push(lockId);
    }

    // Crear candados faltantes para referencia principal y todas las alternas.
    for (const [lockId, meta] of refSet.writeIdMeta.entries()) {
      if (relinkSet.has(lockId)) continue;
      const isCanonical = lockId.startsWith('bank_ref_') || lockId.startsWith('pabilo_id_');
      tx.create(pRefs.doc(lockId), {
        orderId: orderRef.id,
        orderCode,
        uid: orderUid,
        reference: meta.cleanRef,
        rawReference: meta.rawReference,
        ...(meta.isAlternate
          ? { primaryReference: refSet.primaryCleanRef, isAlternate: true }
          : {}),
        ...(pabiloVerification.verified
          ? {
              pabiloPaymentId: pabiloVerification.pabiloPaymentId,
              bankReferenceId: pabiloVerification.bankReferenceId,
            }
          : {}),
        source: lockSource,
        kind: isCanonical ? 'pabilo_canonical' : lockSource,
        burnedBy: actor.uid,
        burnedByEmail: actor.email ?? null,
        burnedAt: ts,
        createdAt: ts,
        amountBs: paidBs,
        bankAccountId: ledgerMode === 'none' ? null : bankAccount.accountKey,
        note: cleanNote,
      });
      writtenLockIds.push(lockId);
    }

    // Vincular en sitio el movimiento existente de Caja Bs sin duplicar ni alterar su monto.
    if (existingLedgerRef) {
      tx.update(existingLedgerRef, {
        orderId: orderRef.id,
        orderCode,
        previousOrderId: txPreviousOrderId,
        updatedAt: ts,
      });
    }

    tx.set(orderRef, orderData);
    });
  } catch (err) {
    if (pabiloVerification.verified) {
      const warnSuffix =
        ` ATENCIÓN: La referencia ya quedó quemada en Pabilo ` +
        `(pabiloPaymentId: ${pabiloVerification.pabiloPaymentId ?? 'N/A'}, ` +
        `bankReferenceId: ${pabiloVerification.bankReferenceId ?? 'N/A'}). ` +
        `Reintenta desactivando "Verificar y quemar en Pabilo" o vinculando el ingreso.`;
      if (err instanceof AppError) {
        throw new AppError(
          err.code,
          `${err.message}${warnSuffix}`,
          {
            ...(err.details ?? {}),
            pabiloAlreadyBurned: true,
            pabiloPaymentId: pabiloVerification.pabiloPaymentId,
            bankReferenceId: pabiloVerification.bankReferenceId,
          },
          err.status
        );
      }
      throw new AppError(
        'internal',
        `Error al guardar la orden en Firestore.${warnSuffix}`,
        {
          pabiloAlreadyBurned: true,
          pabiloPaymentId: pabiloVerification.pabiloPaymentId,
          bankReferenceId: pabiloVerification.bankReferenceId,
          originalError: err instanceof Error ? err.message : String(err),
        },
        500
      );
    }
    throw err;
  }

  const createdOrder: Order = { id: orderRef.id, ...orderData };

  // Registro en Caja Bs (solo en modo `create_new`; en `link_existing` ya se actualizó en sitio).
  let bankLedgerRecorded = false;
  const bankLedgerLinked = ledgerMode === 'link_existing';
  if (ledgerMode === 'create_new') {
    try {
      const recordInflow = deps?.recordInflowFn ?? bankLedgerService.recordInflow;
      const inflowRes = await recordInflow({
        bankSnapshot,
        fallbackBank: config.bank,
        paymentMethod,
        amountBs: paidBs,
        source: ledgerSource,
        orderId: createdOrder.id,
        orderCode,
        reference: refSet.primaryCleanRef,
        note: cleanNote
          ? `Orden manual (${orderSource}): ${cleanNote}`
          : `Orden manual creada desde Admin (${resolvedGameName} · ${resolvedProductName})`,
        bcvRateSnapshot: rate,
        createdAt: ts,
        createdBy: actor.email || actor.uid,
      });
      bankLedgerRecorded = Boolean(inflowRes.recorded || inflowRes.duplicate);
    } catch (err) {
      log.warn('No se pudo registrar orden manual en bankLedger', {
        orderId: createdOrder.id,
        orderCode,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const addEventFn = deps?.addEventFn ?? addEvent;
  const decrementStockFn = deps?.decrementStockFn ?? catalog.decrementStock;
  const registerCreatedFn = deps?.registerCreatedOrderFn ?? usersService.registerCreatedOrder;
  const registerPurchaseFn = deps?.registerCompletedPurchaseFn ?? usersService.registerCompletedPurchase;
  const incrementGameSalesFn = deps?.incrementGameSalesFn ?? catalog.incrementGameSales;
  const trackEventFn = deps?.trackEventFn ?? statsService.trackEvent;
  const sendEmailFn = deps?.sendOrderEmailFn ?? sendOrderEmail;
  const notifyFn = deps?.notifyFn ?? notifications.notify;
  const sendPushFn = deps?.sendOrderPushFn ?? pushNotifications.sendOrderPush;

  const eventMessage = isMarkCompleted
    ? `Orden manual creada por admin y marcada como completada (${itemMode === 'custom' ? 'producto manual' : orderSource}).${refSet.primaryCleanRef ? ` Ref: ${refSet.primaryCleanRef}.` : ''}${bankLedgerLinked ? ` Vinculada a Caja Bs (${existingLedgerId}).` : ''}${overpaymentBs > 0 ? ` Sobrante: ${overpaymentBs.toFixed(2)} Bs.` : ''}`
    : isAwaitingManual
      ? `Orden manual creada por admin en espera de entrega manual (${itemMode === 'custom' ? 'producto manual' : orderSource}).${refSet.primaryCleanRef ? ` Ref: ${refSet.primaryCleanRef}.` : ''}`
      : `Orden manual creada por admin (contingencia). Ref: ${refSet.primaryCleanRef}.`;

  await Promise.all([
    Promise.resolve(
      addEventFn({
        orderId: createdOrder.id,
        type: 'order_created',
        message: eventMessage,
        status: createdOrder.status,
        actor: 'admin',
        actorUid: actor.uid,
        data: {
          itemMode,
          source: orderSource,
          ledgerMode,
          linkedLedgerId: bankLedgerLinked ? existingLedgerId : null,
          reference: refSet.primaryCleanRef || null,
          alternateReferences: effectiveAlternateRefs,
          lockedReferences: writtenLockIds,
          relinkedLockIds: relinkLockIds,
          pabiloVerification,
          amountBs: paidBs,
          saleAmountBs,
          paidBs,
          overpaymentBs,
          pendingRefundBs,
          priceUsd: totalUsd,
          costUsd,
          profitUsd,
          bankAccountId: ledgerMode === 'none' ? null : bankAccount.accountKey,
          initialStatus: resolvedInitialStatus,
          dispatchMode: effectiveDispatchMode,
          verifiedBy: pabiloVerification.verified ? 'pabilo_admin_manual' : 'admin_manual',
        },
      })
    ).catch(() => {}),
    itemMode === 'catalog'
      ? decrementOrderStockSafe(createdOrder, decrementStockFn).catch(() => {})
      : Promise.resolve(),
    Promise.resolve(trackEventFn({ type: 'order_created', order: createdOrder })).catch(() => {}),
    isMatchedWebUser
      ? Promise.resolve(registerCreatedFn(customer.uid!)).catch(() => {})
      : Promise.resolve(),
  ]);

  let dispatched = false;
  let finalOrder = createdOrder;

  if (isMarkCompleted) {
    await Promise.all([
      isMatchedWebUser
        ? Promise.resolve(registerPurchaseFn(customer.uid!, createdOrder.pricing.totalUsd)).catch(() => {})
        : Promise.resolve(),
      itemMode === 'catalog' || matchedCatalogGame
        ? incrementOrderGameSalesSafe(createdOrder, incrementGameSalesFn).catch(() => {})
        : Promise.resolve(),
      Promise.resolve(trackEventFn({ type: 'order_completed', order: createdOrder })).catch(() => {}),
      // En ventas manuales nuevas (`custom` o `initialStatus` explícito) NO enviamos mensajes a clientes.
      isLegacyContingencyCall
        ? Promise.resolve(sendEmailFn('delivered', createdOrder.id)).catch(() => {})
        : Promise.resolve(),
      isLegacyContingencyCall && isMatchedWebUser
        ? Promise.resolve(
            notifyFn({
              uid: customer.uid!,
              title: '✅ ¡Tu recarga fue entregada!',
              body: `Tu orden ${orderCode} (${resolvedProductName}) ya fue completada.`,
              type: 'order',
              link: `/orden/${createdOrder.id}`,
            })
          ).catch(() => {})
        : Promise.resolve(),
      isLegacyContingencyCall && isMatchedWebUser
        ? Promise.resolve(
            sendPushFn(createdOrder, 'completed', {
              title: '✅ ¡Recarga completada!',
              body: `Tu orden ${orderCode} (${resolvedProductName}) ya fue entregada.`,
              type: 'order_completed',
              orderId: createdOrder.id,
              orderCode,
              route: `/orden/${createdOrder.id}`,
            })
          ).catch(() => {})
        : Promise.resolve(),
    ]);
  } else if (isLegacyContingencyCall) {
    if (hasAutoItems(createdOrder)) {
      const dispatchFn = deps?.dispatchOrderFn ?? dispatchService.dispatchOrder;
      await dispatchFn(createdOrder.id, { actorUid: actor.uid });
      dispatched = true;
    } else {
      const prepareFn = deps?.prepareManualOrderFn ?? dispatchService.prepareManualOrder;
      await prepareFn(createdOrder.id);
      dispatched = true;
    }

    const refreshed = await orderRef.get();
    if (refreshed.exists) {
      finalOrder = { id: refreshed.id, ...refreshed.data() } as Order;
    }
  }

  return {
    order: finalOrder,
    itemMode,
    source: orderSource,
    ledgerMode,
    reference: refSet.primaryCleanRef,
    alternateReferences: effectiveAlternateRefs,
    lockIds: writtenLockIds,
    lockedReferences: writtenLockIds,
    relinkedLockIds: relinkLockIds,
    pabiloVerification,
    amountBs: paidBs,
    saleAmountBs,
    paidBs,
    overpaymentBs,
    pendingRefundBs,
    priceUsd: totalUsd,
    costUsd,
    profitUsd,
    bankAccountId: ledgerMode === 'none' ? '' : bankAccount.accountKey,
    bankLabel: ledgerMode === 'none' ? 'Sin Caja Bs' : bankAccount.label,
    initialStatus: resolvedInitialStatus,
    dispatchMode: effectiveDispatchMode,
    bankLedgerRecorded,
    bankLedgerLinked,
    linkedLedgerId: bankLedgerLinked ? existingLedgerId : null,
    dispatched,
    customerMatched: customer.matched,
    customerMatchedBy: customer.matchedBy,
    matchedCatalogGame,
  };
}
