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
  conflict,
  failedPrecondition,
  invalidArgument,
  notFound,
} from '../lib/errors';
import {
  buildReferenceLookupVariants,
  cleanReferenceInput,
  generateOrderCode,
  normalizeReference,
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
  resolveDispatchModeFn?: typeof resolveDispatchMode;
}

export interface BurnReferenceInput {
  reference: string;
  amountBs: number;
  bankAccountId?: string | null;
  note?: string | null;
  orderCode?: string | null;
}

export interface BurnReferenceResult {
  burned: true;
  reference: string;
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
  userQuery?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  gameId: string;
  productId: string;
  playerFields?: Record<string, string> | null;
  quantity?: number;
  reference: string;
  amountBs: number;
  bankAccountId?: string | null;
  dispatchMode: ManualDispatchMode;
  note?: string | null;
}

export interface ManualCreateOrderResult {
  order: Order;
  reference: string;
  lockIds: string[];
  amountBs: number;
  bankAccountId: string;
  bankLabel: string;
  dispatchMode: ManualDispatchMode;
  bankLedgerRecorded: boolean;
  dispatched: boolean;
  customerMatched: boolean;
  customerMatchedBy: 'uid' | 'email' | 'phone' | null;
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
  config: AppConfig
): { rawReference: string; cleanRef: string; lookupIds: string[]; writeIds: string[] } {
  const rawReference = cleanReferenceInput(String(raw ?? ''), false);
  const minLen = Math.min(config.checkout?.referenceMinLength ?? 4, 4);
  const maxLen = Math.max(config.checkout?.referenceMaxLength ?? 20, 40);
  if (rawReference.length < minLen || rawReference.length > maxLen) {
    throw invalidArgument(
      `La referencia debe tener entre ${minLen} y ${maxLen} dígitos.`
    );
  }
  const cleanRef = normalizeReference(rawReference, false);
  if (!cleanRef) {
    throw invalidArgument('La referencia de Pago Móvil no es válida.');
  }

  // Usa exactamente las mismas variantes que `claimPaymentVerification` y
  // `extractPabiloCanonicalLockIds` (`bank_ref_<cleanRef>`).
  const variants = buildReferenceLookupVariants(rawReference, false);
  const canonicalBankRef = `bank_ref_${cleanRef}`;
  const lookupIds = [...new Set([cleanRef, ...variants, canonicalBankRef])];
  const writeIds = [cleanRef, canonicalBankRef];

  return { rawReference, cleanRef, lookupIds, writeIds };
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
  excludeOrderId?: string | null
): Promise<void> {
  if (variants.length === 0) return;
  const safeVariants = variants.slice(0, 10);
  const oCol = database.collection('orders');
  const lCol = database.collection('bankLedger');

  const [byReferencia, byPaymentRef, byLedger] = await Promise.all([
    oCol.where('referencia', 'in', safeVariants).limit(10).get(),
    oCol.where('payment.reference', 'in', safeVariants).limit(10).get(),
    lCol.where('reference', 'in', safeVariants).limit(10).get(),
  ]);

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

  for (const doc of byLedger.docs) {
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

  const { rawReference, cleanRef, lookupIds, writeIds } = normalizeContingencyReference(
    input.reference,
    config
  );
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

  // Falla en 409 si alguna variante ya fue registrada en una orden activa o en Caja Bs.
  const lookupVariants = buildReferenceLookupVariants(rawReference, false);
  await checkExternalOrderAndLedgerConflict(database, lookupVariants, null);

  await database.runTransaction(async (tx) => {
    const snaps = await Promise.all(lookupIds.map((id) => tx.get(pRefs.doc(id))));
    for (const snap of snaps) {
      if (!snap.exists) continue;
      throw buildLockConflictError(snap.id, snap.data() as Record<string, unknown> | undefined);
    }

    for (const lockId of writeIds) {
      const isCanonical = lockId.startsWith('bank_ref_');
      tx.create(pRefs.doc(lockId), {
        orderId: CONTINGENCY_FALLBACK_ORDER_ID,
        orderCode: normalizedOrderCode,
        uid: actor.uid,
        reference: cleanRef,
        rawReference,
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
    reference: cleanRef,
    rawReference,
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
 * 3. Crea una orden manual desde Admin contra el catálogo real, quema la
 *    referencia atómicamente en `paymentRefs`, registra en Caja Bs y despacha
 *    o cierra según `dispatchMode`.
 */
export async function manualCreateOrder(
  actor: AuthUser,
  input: ManualCreateOrderInput,
  deps?: ContingencyDeps
): Promise<ManualCreateOrderResult> {
  const database = deps?.firestore ?? db;
  const config = await (deps?.getConfigFn ?? getConfig)();

  const amountBs = round(Number(input.amountBs), 2);
  if (!Number.isFinite(amountBs) || amountBs <= 0) {
    throw invalidArgument('El monto en Bs debe ser mayor a 0.');
  }

  const quantity = Math.max(1, Math.min(10, Math.trunc(input.quantity ?? 1)));
  const cleanNote = input.note?.trim() ? input.note.trim().slice(0, 500) : null;
  const { rawReference, cleanRef, lookupIds, writeIds } = normalizeContingencyReference(
    input.reference,
    config
  );

  const [game, product] = await Promise.all([
    (deps?.getGameFn ?? catalog.getGame)(input.gameId),
    (deps?.getProductFn ?? catalog.getProduct)(input.productId),
  ]);

  if (product.gameId !== game.id) {
    throw invalidArgument('Ese producto no pertenece al juego seleccionado.');
  }

  const maxQuantity = catalog.maxOrderQuantity(product, game);
  if (input.dispatchMode === 'auto_dispatch' && maxQuantity !== null && quantity > maxQuantity) {
    throw invalidArgument(
      'Esta recarga automática se despacha de a una unidad por orden.'
    );
  }

  const rawPlayerFields = input.playerFields ?? {};
  const playerData =
    product.requiresDeliveryEmail === false
      ? { playerId: '', playerId2: null, values: {} }
      : catalog.resolvePlayerData(rawPlayerFields, game);
  const deliveryEmail =
    product.requiresDeliveryEmail === true
      ? (
          rawPlayerFields.deliveryEmail ??
          rawPlayerFields.targetEmail ??
          playerData.values.deliveryEmail ??
          playerData.values.targetEmail ??
          ''
        ).trim() || null
      : null;

  const { resolved: bankAccount, snapshot: bankSnapshot } = resolveContingencyBankAccount(
    input.bankAccountId,
    null,
    config.bank
  );

  // Pre-verificación fuera de la transacción contra órdenes activas y Caja Bs.
  const lookupVariants = buildReferenceLookupVariants(rawReference, false);
  await checkExternalOrderAndLedgerConflict(database, lookupVariants, null);

  const customer = await resolveManualCreateCustomer(
    database,
    input.userQuery,
    input.customerPhone,
    input.customerName,
    deps
  );

  const rawProvider =
    product.provider ??
    game.provider ??
    (product.fulfillment === 'manual' ? 'manual' : 'centralone');
  const orderProvider = normalizeReadProvider(rawProvider);
  const providerDispatchMode = await (deps?.resolveDispatchModeFn ?? resolveDispatchMode)(
    orderProvider
  );
  const hasCentralOneCall = (product.calls ?? []).some((call) =>
    isCentralOneProvider(call.provider ?? orderProvider)
  );
  const effectiveFulfillment: 'auto' | 'manual' =
    product.fulfillment === 'manual' || (providerDispatchMode === 'manual' && !hasCentralOneCall)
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

  const plannedCalls =
    effectiveFulfillment === 'auto'
      ? Array.from({ length: quantity }, () => dispatchService.buildCallPlan(callsToPlan))
          .flat()
          .map((call, index) => ({ ...call, index }))
      : [];
  const productIds = (product.calls ?? []).flatMap((c) =>
    Array.from({ length: Math.max(1, c.quantity * quantity) }, () => c.packageId)
  );

  const unitUsd = round(product.priceUsd, 4);
  const subtotalUsd = round(unitUsd * quantity, 4);
  const totalUsd = subtotalUsd;
  const costUsd = round(product.costUsd * quantity, 4);
  const profitUsd = round(totalUsd - costUsd, 4);
  const rate = config.rate.value;
  const catalogTotalBs = usdToBs(totalUsd, rate, config.pricing?.roundToBs ?? 1);

  const ts = (deps?.nowFn ?? now)();
  const orderCode = (deps?.generateCodeFn ?? generateOrderCode)();
  const orderRef = database.collection('orders').doc();
  const pRefs = database.collection('paymentRefs');

  const isMatchedWebUser = customer.matched && Boolean(customer.uid);
  const orderUid = isMatchedWebUser
    ? customer.uid!
    : customer.phoneNormalized
      ? `whatsapp:${customer.phoneNormalized}`
      : `whatsapp:manual-${orderCode}`;
  const isMarkCompleted = input.dispatchMode === 'mark_completed_only';
  const orderStatus: OrderStatus = isMarkCompleted ? 'completed' : 'paid';
  const orderEstado: OrderBusinessEstado = isMarkCompleted
    ? 'COMPLETADO'
    : effectiveFulfillment === 'auto'
      ? 'PAGO_VALIDADO'
      : 'REVISION_MANUAL';

  const orderData: Omit<Order, 'id'> = {
    code: orderCode,
    uid: orderUid,
    userId: isMatchedWebUser ? customer.uid! : null,
    isGuestWhatsapp: !isMatchedWebUser,
    customerSource: isMatchedWebUser ? 'web' : 'whatsapp_guest',
    canal: isMatchedWebUser ? 'WEB' : 'WHATSAPP',
    origen: isMatchedWebUser ? 'WEB' : 'WHATSAPP',
    source: CONTINGENCY_SOURCE,
    referencia: cleanRef,
    clienteContacto:
      customer.phoneNormalized ?? customer.email ?? deliveryEmail ?? (isMatchedWebUser ? customer.uid! : 'contingencia-admin'),
    customerEmail: customer.email ?? deliveryEmail,
    customerPhone: customer.phone,
    customerPhoneNormalized: customer.phoneNormalized,
    customerName: customer.displayName,
    juego: game.name,
    paqueteNombre: product.name,
    productIds,
    montoBs: amountBs,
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
    gameId: game.id,
    gameName: game.name,
    providerGameId: game.apiGameId,
    provider: orderProvider,
    providerFamily: game.providerFamily ?? 'topup',
    productId: product.id,
    productName: product.name,
    productSku: product.sku,
    productAmount: product.amount,
    productBonus: product.bonus,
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
      totalBs: catalogTotalBs > 0 ? catalogTotalBs : amountBs,
      couponCode: null,
      creatorCode: null,
      costUsd,
      profitUsd,
    },
    creator: null,
    contactPhone: customer.phoneNormalized,
    deliveryEmail,
    emailsSent: [],
    payment: {
      method: 'pagomovil_bdv',
      reference: cleanRef,
      reportedAmountBs: amountBs,
      partials: [],
      paidBs: amountBs,
      verifiedAt: ts,
      verifiedBy: 'admin_manual',
      bankAccountId: bankAccount.accountKey,
      attempts: 0,
      providerResponse: null,
      bankSnapshot,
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
    adminNote: cleanNote
      ? `[Contingencia manual] ${cleanNote}`
      : '[Contingencia manual] Orden creada desde panel Admin.',
    createdAt: ts,
    updatedAt: ts,
    expiresAt: ts,
  };

  await database.runTransaction(async (tx) => {
    const lockSnaps = await Promise.all(lookupIds.map((id) => tx.get(pRefs.doc(id))));
    for (const snap of lockSnaps) {
      if (!snap.exists) continue;
      throw buildLockConflictError(snap.id, snap.data() as Record<string, unknown> | undefined);
    }

    for (const lockId of writeIds) {
      const isCanonical = lockId.startsWith('bank_ref_');
      tx.create(pRefs.doc(lockId), {
        orderId: orderRef.id,
        orderCode,
        uid: orderUid,
        reference: cleanRef,
        rawReference,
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

    tx.set(orderRef, orderData);
  });

  const createdOrder: Order = { id: orderRef.id, ...orderData };

  // Registro en Caja Bs (idempotente).
  let bankLedgerRecorded = false;
  try {
    const recordInflow = deps?.recordInflowFn ?? bankLedgerService.recordInflow;
    const inflowRes = await recordInflow({
      bankSnapshot,
      fallbackBank: config.bank,
      paymentMethod: 'pagomovil_bdv',
      amountBs,
      source: isMatchedWebUser ? 'web' : 'whatsapp',
      orderId: createdOrder.id,
      orderCode,
      reference: cleanRef,
      note: cleanNote
        ? `Orden manual (contingencia): ${cleanNote}`
        : `Orden manual creada desde Admin (${game.name} · ${product.name})`,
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

  const addEventFn = deps?.addEventFn ?? addEvent;
  const decrementStockFn = deps?.decrementStockFn ?? catalog.decrementStock;
  const registerCreatedFn = deps?.registerCreatedOrderFn ?? usersService.registerCreatedOrder;
  const registerPurchaseFn = deps?.registerCompletedPurchaseFn ?? usersService.registerCompletedPurchase;
  const incrementGameSalesFn = deps?.incrementGameSalesFn ?? catalog.incrementGameSales;
  const trackEventFn = deps?.trackEventFn ?? statsService.trackEvent;
  const sendEmailFn = deps?.sendOrderEmailFn ?? sendOrderEmail;
  const notifyFn = deps?.notifyFn ?? notifications.notify;
  const sendPushFn = deps?.sendOrderPushFn ?? pushNotifications.sendOrderPush;

  await Promise.all([
    Promise.resolve(
      addEventFn({
        orderId: createdOrder.id,
        type: 'order_created',
        message: isMarkCompleted
          ? `Orden manual creada por admin y marcada como completada (contingencia). Ref: ${cleanRef}.`
          : `Orden manual creada por admin (contingencia). Ref: ${cleanRef}.`,
        status: createdOrder.status,
        actor: 'admin',
        actorUid: actor.uid,
        data: {
          reference: cleanRef,
          amountBs,
          bankAccountId: bankAccount.accountKey,
          dispatchMode: input.dispatchMode,
          verifiedBy: 'admin_manual',
        },
      })
    ).catch(() => {}),
    decrementOrderStockSafe(createdOrder, decrementStockFn).catch(() => {}),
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
      incrementOrderGameSalesSafe(createdOrder, incrementGameSalesFn).catch(() => {}),
      Promise.resolve(trackEventFn({ type: 'order_completed', order: createdOrder })).catch(() => {}),
      Promise.resolve(sendEmailFn('delivered', createdOrder.id)).catch(() => {}),
      isMatchedWebUser
        ? Promise.resolve(
            notifyFn({
              uid: customer.uid!,
              title: '✅ ¡Tu recarga fue entregada!',
              body: `Tu orden ${orderCode} (${product.name}) ya fue completada.`,
              type: 'order',
              link: `/orden/${createdOrder.id}`,
            })
          ).catch(() => {})
        : Promise.resolve(),
      isMatchedWebUser
        ? Promise.resolve(
            sendPushFn(createdOrder, 'completed', {
              title: '✅ ¡Recarga completada!',
              body: `Tu orden ${orderCode} (${product.name}) ya fue entregada.`,
              type: 'order_completed',
              orderId: createdOrder.id,
              orderCode,
              route: `/orden/${createdOrder.id}`,
            })
          ).catch(() => {})
        : Promise.resolve(),
    ]);
  } else {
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
    reference: cleanRef,
    lockIds: writeIds,
    amountBs,
    bankAccountId: bankAccount.accountKey,
    bankLabel: bankAccount.label,
    dispatchMode: input.dispatchMode,
    bankLedgerRecorded,
    dispatched,
    customerMatched: customer.matched,
    customerMatchedBy: customer.matchedBy,
  };
}
