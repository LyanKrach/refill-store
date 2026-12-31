/**
 * Verificador de Pagos / Venta Directa (fuera de catálogo) para el Panel Admin.
 *
 * Permite verificar referencias bancarias en Pabilo sin crear orden, calcular
 * ganancias al instante (con costo en USD o Bs), vincular automáticamente al
 * cliente registrado (por correo o teléfono venezolano), crear la orden oficial
 * `RF-XXXXXX` en `orders`, bloquear la referencia en `paymentRefs` (atómico,
 * anti-reuso con el checkout web) y contabilizar una sola vez en `bankLedger`
 * (solo `pago_movil`) y en los agregados diarios `stats`.
 */
import { auth, db, now, orders, paymentRefs, users } from '../config/firebase';
import { AppError, failedPrecondition, invalidArgument, paymentRejected } from '../lib/errors';
import {
  buildReferenceLookupVariants,
  canonicalizeEmail,
  generateOrderCode,
} from '../lib/ids';
import { log } from '../lib/logger';
import { round } from '../lib/money';
import { normalizePhone } from '../lib/phone';
import type { Order, PaymentMethod } from '../types/models';
import * as bankLedgerService from './bankLedger';
import * as notificationsService from './notifications';
import { extractPabiloCanonicalLockIds } from './orders';
import * as pabilo from './pabilo';
import * as pushNotifications from './pushNotifications';
import { getConfig } from './settings';
import * as statsService from './stats';

export type DirectSalePaymentMethod = 'pago_movil' | 'binance' | 'efectivo' | 'otro';
export type CostCurrency = 'USD' | 'BS';

export const DIRECT_SALE_SOURCE = 'admin_payment_verifier';
export const DIRECT_SALE_GAME_ID = 'direct-sale';
export const DIRECT_SALE_GAME_NAME = 'Venta Directa';
export const DIRECT_SALE_PRODUCT_ID = 'direct-sale-off-catalog';

export interface DirectSaleFinancialsInput {
  exchangeRate: number;
  salePriceBs?: number | null;
  salePriceUsd?: number | null;
  costAmount?: number | null;
  costCurrency?: CostCurrency;
  preferBsBase?: boolean;
}

export interface DirectSaleFinancials {
  exchangeRate: number;
  salePriceBs: number;
  salePriceUsd: number;
  costUsd: number;
  costBs: number;
  profitUsd: number;
  profitBs: number;
  marginPct: number;
}

export interface MatchedCustomerSummary {
  uid: string;
  email: string | null;
  displayName: string | null;
  phone: string | null;
}

export interface CustomerLookupResult {
  found: boolean;
  matchedBy: 'email' | 'phone' | null;
  user: MatchedCustomerSummary | null;
}

export interface ReferenceConflict {
  source: 'paymentRefs' | 'orders' | 'bankLedger';
  existingOrderId: string | null;
  existingOrderCode: string | null;
  lockId?: string;
  existingLedgerId?: string | null;
  isOrphanLedger?: boolean;
  ledgerAmountBs?: number | null;
  ledgerAccountKey?: string | null;
}

export interface CheckDirectPaymentInput {
  reference: string;
  expectedAmountBs?: number | null;
  date?: string | null;
  account?: 'bdv' | 'binance';
}

export interface CheckDirectPaymentResult {
  verified: boolean;
  found: boolean;
  alreadyUsed: boolean;
  isNew: boolean;
  account?: 'bdv' | 'binance';
  conflictSource?: 'paymentRefs' | 'orders' | 'bankLedger' | null;
  existingOrderId: string | null;
  existingOrderCode: string | null;
  existingLedgerId?: string | null;
  isOrphanLedger?: boolean;
  ledgerAmountBs?: number | null;
  ledgerAccountKey?: string | null;
  pabiloPaymentId?: string | null;
  bankReferenceId?: string | null;
  amountBs: number | null;
  amountUsd: number | null;
  amountUsdt?: number | null;
  bank: string | null;
  date: string;
  reference: string;
  exchangeRate: number;
  message: string;
}

export interface RegisterDirectSaleInput {
  productName: string;
  notes?: string | null;
  paymentMethod?: DirectSalePaymentMethod;
  paymentReference?: string | null;
  skipBankVerification?: boolean;
  salePriceBs?: number | null;
  salePriceUsd?: number | null;
  costAmount?: number | null;
  costCurrency?: CostCurrency;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerName?: string | null;
}

export interface RegisterDirectSaleActor {
  uid: string;
  email: string | null;
}

export interface DirectSaleRecentItem {
  id: string;
  code: string;
  productName: string;
  paymentMethod: DirectSalePaymentMethod;
  paymentReference: string | null;
  pabiloVerified: boolean;
  salePriceBs: number;
  salePriceUsd: number;
  costUsd: number;
  costBs: number;
  profitUsd: number;
  profitBs: number;
  marginPct: number;
  exchangeRate: number;
  customerLinked: boolean;
  userId: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  customerName: string | null;
  notes: string | null;
  createdAtMs: number;
}

export interface DirectSaleRecentResult {
  items: DirectSaleRecentItem[];
  totals: {
    count: number;
    revenueBs: number;
    revenueUsd: number;
    costUsd: number;
    costBs: number;
    profitBs: number;
    profitUsd: number;
  };
}

/** Normaliza una referencia bancaria conservando solo dígitos. */
export function normalizeReferenceDigits(raw: string | null | undefined): string {
  return String(raw ?? '').replace(/\D/g, '');
}

/** Construye variantes de búsqueda para una referencia numérica (sin ceros + original). */
export function buildNumericReferenceVariants(raw: string | null | undefined): string[] {
  const digits = normalizeReferenceDigits(raw);
  if (!digits) return [];
  const stripped = digits.replace(/^0+/, '') || '0';
  return [...new Set([stripped, digits])];
}

/**
 * Extrae los últimos 10 dígitos de un teléfono venezolano (sin `+58`, `58`, `0`,
 * espacios ni guiones), p. ej. `0412-1234567`, `+58 412 1234567` y `584121234567`
 * devuelven todos `4121234567`.
 */
export function normalizeVenezuelanPhoneLast10(raw: string | null | undefined): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return null;
  let national = digits;
  if (national.startsWith('58') && national.length >= 12) {
    national = national.slice(2);
  }
  if (national.startsWith('0') && national.length === 11) {
    national = national.slice(1);
  }
  if (national.length < 10) return null;
  return national.slice(-10);
}

/** Construye todas las variantes típicas de un teléfono venezolano para consultas Firestore `in`. */
export function buildVenezuelanPhoneVariants(raw: string | null | undefined): string[] {
  const last10 = normalizeVenezuelanPhoneLast10(raw);
  const e164 = normalizePhone(raw);
  const set = new Set<string>();
  const trimmed = String(raw ?? '').trim();
  if (trimmed) set.add(trimmed);
  if (e164) set.add(e164);
  if (last10) {
    set.add(`+58${last10}`);
    set.add(`58${last10}`);
    set.add(`0${last10}`);
    set.add(last10);
  }
  return [...set].slice(0, 10);
}

/** Calcula de forma determinista y exacta venta, costo, ganancia y margen. */
export function computeDirectSaleFinancials(
  input: DirectSaleFinancialsInput
): DirectSaleFinancials {
  const exchangeRate = Number(input.exchangeRate);
  if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) {
    throw failedPrecondition('La tasa de cambio activa no está disponible.');
  }

  const rawBs = input.salePriceBs;
  const rawUsd = input.salePriceUsd;
  const hasBs = typeof rawBs === 'number' && Number.isFinite(rawBs) && rawBs > 0;
  const hasUsd = typeof rawUsd === 'number' && Number.isFinite(rawUsd) && rawUsd > 0;

  if (!hasBs && !hasUsd) {
    throw invalidArgument('Debes indicar un precio de venta válido mayor a 0 (en Bs o USD).');
  }

  let salePriceBs: number;
  let salePriceUsd: number;

  if (hasBs && !hasUsd) {
    salePriceBs = round(rawBs!, 2);
    salePriceUsd = round(salePriceBs / exchangeRate, 2);
  } else if (!hasBs && hasUsd) {
    salePriceUsd = round(rawUsd!, 2);
    salePriceBs = round(salePriceUsd * exchangeRate, 2);
  } else if (input.preferBsBase) {
    salePriceBs = round(rawBs!, 2);
    salePriceUsd = round(salePriceBs / exchangeRate, 2);
  } else {
    salePriceBs = round(rawBs!, 2);
    salePriceUsd = round(rawUsd!, 2);
  }

  const rawCost = Number(input.costAmount ?? 0);
  if (!Number.isFinite(rawCost) || rawCost < 0) {
    throw invalidArgument('El costo debe ser un número mayor o igual a 0.');
  }

  const costCurrency: CostCurrency = input.costCurrency === 'BS' ? 'BS' : 'USD';
  let costUsd: number;
  let costBs: number;

  if (costCurrency === 'BS') {
    costBs = round(rawCost, 2);
    costUsd = round(costBs / exchangeRate, 2);
  } else {
    costUsd = round(rawCost, 2);
    costBs = round(costUsd * exchangeRate, 2);
  }

  const profitUsd = round(salePriceUsd - costUsd, 2);
  const profitBs = round(salePriceBs - costBs, 2);
  const marginPct = salePriceUsd > 0 ? round((profitUsd / salePriceUsd) * 100, 2) : 0;

  return {
    exchangeRate: round(exchangeRate, 4),
    salePriceBs,
    salePriceUsd,
    costUsd,
    costBs,
    profitUsd,
    profitBs,
    marginPct,
  };
}

function mapPaymentMethodToOrderMethod(method: DirectSalePaymentMethod): PaymentMethod {
  if (method === 'binance') return 'binance_pay';
  if (method === 'pago_movil') return 'pagomovil_bdv';
  return 'transfer';
}

function toMillisSafe(value: unknown): number {
  if (!value) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'object' && value !== null && 'toMillis' in value) {
    const fn = (value as { toMillis?: () => number }).toMillis;
    if (typeof fn === 'function') return fn.call(value);
  }
  return 0;
}

function mapOrderToRecentItem(id: string, data: Partial<Order>): DirectSaleRecentItem {
  const ds = data.directSale;
  const salePriceBs = round(Number(data.pricing?.totalBs ?? data.montoBs ?? 0), 2);
  const salePriceUsd = round(Number(data.pricing?.totalUsd ?? data.montoUsd ?? 0), 2);
  const exchangeRate = round(Number(data.pricing?.rate ?? data.tasaBcv ?? 0), 4);
  const costUsd = round(Number(data.pricing?.costUsd ?? data.costoProveedorUsd ?? 0), 2);
  const costBs = round(
    Number(ds?.costBs ?? (exchangeRate > 0 ? costUsd * exchangeRate : 0)),
    2
  );
  const profitUsd = round(
    Number(data.pricing?.profitUsd ?? data.gananciaNetaUsd ?? salePriceUsd - costUsd),
    2
  );
  const profitBs = round(Number(ds?.profitBs ?? salePriceBs - costBs), 2);
  const marginPct = round(
    Number(ds?.marginPct ?? (salePriceUsd > 0 ? (profitUsd / salePriceUsd) * 100 : 0)),
    2
  );
  const userId = data.userId || (data.uid ? data.uid : null);

  return {
    id,
    code: data.code || id,
    productName: data.productName || data.paqueteNombre || 'Venta directa',
    paymentMethod: ds?.paymentMethodInput ?? (data.payment?.method === 'binance_pay' ? 'binance' : 'pago_movil'),
    paymentReference: data.payment?.reference ?? data.referencia ?? null,
    pabiloVerified: Boolean(ds?.pabiloVerified),
    salePriceBs,
    salePriceUsd,
    costUsd,
    costBs,
    profitUsd,
    profitBs,
    marginPct,
    exchangeRate,
    customerLinked: Boolean(userId),
    userId,
    customerEmail: data.customerEmail ?? data.user?.email ?? null,
    customerPhone: data.customerPhone ?? data.contactPhone ?? null,
    customerName: data.customerName ?? data.user?.displayName ?? null,
    notes: data.adminNote ?? null,
    createdAtMs: toMillisSafe(data.createdAt),
  };
}

function extractVerifierPabiloMeta(raw: Record<string, unknown> | null | undefined): {
  pabiloPaymentId: string | null;
  bankReferenceId: string | null;
} {
  if (!raw || typeof raw !== 'object') {
    return { pabiloPaymentId: null, bankReferenceId: null };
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

  const rawBankRef =
    nested?.bank_reference_id ??
    nested?.bankReferenceId ??
    data.bank_reference_id ??
    data.bankReferenceId;
  const bankReferenceId =
    typeof rawBankRef === 'string' || typeof rawBankRef === 'number'
      ? String(rawBankRef).trim() || null
      : null;

  return { pabiloPaymentId, bankReferenceId };
}

/** Busca si una referencia ya fue consumida en `paymentRefs`, `orders` o `bankLedger`. */
export async function findReferenceConflict(
  rawReference: string,
  deps?: {
    paymentRefsCol?: ReturnType<typeof paymentRefs>;
    ordersCol?: ReturnType<typeof orders>;
    bankLedgerCol?: FirebaseFirestore.CollectionReference;
    allowLetters?: boolean;
  }
): Promise<ReferenceConflict | null> {
  const allowLetters = deps?.allowLetters === true;
  const variants = allowLetters
    ? buildReferenceLookupVariants(rawReference, true)
    : buildNumericReferenceVariants(rawReference);
  if (variants.length === 0) return null;

  const pRefs = deps?.paymentRefsCol ?? paymentRefs();
  const oCol = deps?.ordersCol ?? orders();
  const lCol = deps?.bankLedgerCol ?? db.collection('bankLedger');

  const safeVariants = variants.slice(0, 10);
  const [lockSnaps, byReferencia, byPaymentRef, ledgerSnap] = await Promise.all([
    Promise.all(safeVariants.map((v) => pRefs.doc(v).get())),
    oCol.where('referencia', 'in', safeVariants).limit(5).get(),
    oCol.where('payment.reference', 'in', safeVariants).limit(5).get(),
    lCol.where('reference', 'in', safeVariants).limit(5).get(),
  ]);

  // 1) Priorizar órdenes reales activas (no canceladas/expiradas ni cmp_*)
  for (const doc of [...byReferencia.docs, ...byPaymentRef.docs]) {
    if (doc.id.startsWith('cmp_')) continue;
    const d = (doc.data() ?? {}) as Partial<Order>;
    if (d.status && ['cancelled', 'expired'].includes(d.status)) continue;
    return {
      source: 'orders',
      existingOrderId: doc.id,
      existingOrderCode: d.code ?? doc.id,
      isOrphanLedger: false,
    };
  }

  // 2) Comprobar si hay un ingreso huérfano en `bankLedger` (ej. `cmp_*` sin orden real)
  if (!ledgerSnap.empty) {
    const ledgerDoc = ledgerSnap.docs[0];
    const d = (ledgerDoc.data() ?? {}) as {
      type?: string;
      orderId?: string | null;
      orderCode?: string | null;
      amountBs?: number | null;
      accountKey?: string | null;
    };
    const isOrphan =
      d.type === 'inflow' &&
      bankLedgerService.isLedgerEntryLinkable({
        type: d.type,
        orderId: d.orderId ?? null,
        orderCode: d.orderCode ?? null,
      });
    if (isOrphan) {
      return {
        source: 'bankLedger',
        existingLedgerId: ledgerDoc.id,
        existingOrderId: d.orderId ?? null,
        existingOrderCode: d.orderCode ?? null,
        isOrphanLedger: true,
        ledgerAmountBs: typeof d.amountBs === 'number' ? d.amountBs : null,
        ledgerAccountKey: d.accountKey ?? null,
      };
    }
    return {
      source: 'bankLedger',
      existingLedgerId: ledgerDoc.id,
      existingOrderId: d.orderId ?? null,
      existingOrderCode: d.orderCode ?? null,
      isOrphanLedger: false,
    };
  }

  // 3) Candado en `paymentRefs`
  for (const snap of lockSnaps) {
    if (!snap.exists) continue;
    const d = (snap.data() ?? {}) as { orderId?: string | null; orderCode?: string | null };
    return {
      source: 'paymentRefs',
      existingOrderId: d.orderId ?? null,
      existingOrderCode: d.orderCode ?? null,
      lockId: snap.id,
      isOrphanLedger: false,
    };
  }

  return null;
}

/** Busca un usuario registrado por email (case-insensitive + Auth fallback) o teléfono venezolano. */
export async function lookupCustomer(
  input: { email?: string | null; phone?: string | null },
  deps?: {
    usersCol?: ReturnType<typeof users>;
    getUserByEmail?: (email: string) => Promise<{ uid: string; email?: string | null; displayName?: string | null; phoneNumber?: string | null }>;
  }
): Promise<CustomerLookupResult> {
  const uCol = deps?.usersCol ?? users();
  const getByEmail = deps?.getUserByEmail ?? ((e: string) => auth.getUserByEmail(e));

  const emailTrim = String(input.email ?? '').trim().toLowerCase();
  if (emailTrim) {
    const byEmail = await uCol.where('email', '==', emailTrim).limit(1).get();
    if (!byEmail.empty) {
      const doc = byEmail.docs[0];
      const d = doc.data() as { email?: string | null; displayName?: string | null; phone?: string | null };
      return {
        found: true,
        matchedBy: 'email',
        user: {
          uid: doc.id,
          email: d.email ?? emailTrim,
          displayName: d.displayName ?? null,
          phone: d.phone ?? null,
        },
      };
    }

    const emailCanonical = canonicalizeEmail(emailTrim);
    if (emailCanonical && emailCanonical !== emailTrim) {
      const byCanonical = await uCol.where('emailCanonical', '==', emailCanonical).limit(1).get();
      if (!byCanonical.empty) {
        const doc = byCanonical.docs[0];
        const d = doc.data() as { email?: string | null; displayName?: string | null; phone?: string | null };
        return {
          found: true,
          matchedBy: 'email',
          user: {
            uid: doc.id,
            email: d.email ?? emailTrim,
            displayName: d.displayName ?? null,
            phone: d.phone ?? null,
          },
        };
      }
    }

    try {
      const authUser = await getByEmail(emailTrim);
      if (authUser?.uid) {
        const profileSnap = await uCol.doc(authUser.uid).get();
        const pd = profileSnap.exists
          ? (profileSnap.data() as { email?: string | null; displayName?: string | null; phone?: string | null })
          : {};
        return {
          found: true,
          matchedBy: 'email',
          user: {
            uid: authUser.uid,
            email: pd.email ?? authUser.email ?? emailTrim,
            displayName: pd.displayName ?? authUser.displayName ?? null,
            phone: pd.phone ?? authUser.phoneNumber ?? null,
          },
        };
      }
    } catch {
      // No existe en Firebase Auth; continuar intentando por teléfono si aplica.
    }
  }

  const phoneRaw = String(input.phone ?? '').trim();
  if (phoneRaw) {
    const variants = buildVenezuelanPhoneVariants(phoneRaw);
    if (variants.length > 0) {
      const byNorm = await uCol.where('phoneNormalized', 'in', variants).limit(1).get();
      if (!byNorm.empty) {
        const doc = byNorm.docs[0];
        const d = doc.data() as { email?: string | null; displayName?: string | null; phone?: string | null };
        return {
          found: true,
          matchedBy: 'phone',
          user: {
            uid: doc.id,
            email: d.email ?? null,
            displayName: d.displayName ?? null,
            phone: d.phone ?? phoneRaw,
          },
        };
      }

      const byPhone = await uCol.where('phone', 'in', variants).limit(1).get();
      if (!byPhone.empty) {
        const doc = byPhone.docs[0];
        const d = doc.data() as { email?: string | null; displayName?: string | null; phone?: string | null };
        return {
          found: true,
          matchedBy: 'phone',
          user: {
            uid: doc.id,
            email: d.email ?? null,
            displayName: d.displayName ?? null,
            phone: d.phone ?? phoneRaw,
          },
        };
      }
    }
  }

  return { found: false, matchedBy: null, user: null };
}

/** Verifica una referencia bancaria contra índices anti-reuso y Pabilo sin crear orden. */
export async function checkDirectPayment(
  input: CheckDirectPaymentInput,
  deps?: {
    getConfigFn?: typeof getConfig;
    verifyPaymentFn?: typeof pabilo.verifyPayment;
    findConflictFn?: (ref: string) => Promise<ReferenceConflict | null>;
  }
): Promise<CheckDirectPaymentResult> {
  const account: 'bdv' | 'binance' = input.account === 'binance' ? 'binance' : 'bdv';
  const allowLetters = account === 'binance';
  const reference = allowLetters
    ? String(input.reference ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
    : normalizeReferenceDigits(input.reference);
  if (reference.length < 4) {
    throw invalidArgument(
      allowLetters
        ? 'La referencia de Binance debe tener al menos 4 caracteres.'
        : 'La referencia bancaria debe tener al menos 4 dígitos.'
    );
  }

  const config = await (deps?.getConfigFn ?? getConfig)();
  const exchangeRate = Number(config.rate?.value ?? 0);
  if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) {
    throw failedPrecondition('La tasa de cambio activa no está configurada.');
  }

  const dateFallback = String(input.date || '').trim() || statsService.dayKey();
  const findConflict =
    deps?.findConflictFn ??
    ((ref: string) => findReferenceConflict(ref, { allowLetters }));
  const conflict = await findConflict(reference);

  if (conflict) {
    const codeLabel = conflict.existingOrderCode || conflict.existingOrderId || 'otra operación';
    return {
      verified: false,
      found: true,
      alreadyUsed: true,
      isNew: false,
      account,
      conflictSource: conflict.source,
      existingOrderId: conflict.existingOrderId,
      existingOrderCode: conflict.existingOrderCode,
      existingLedgerId: conflict.existingLedgerId ?? null,
      isOrphanLedger: conflict.isOrphanLedger === true,
      ledgerAmountBs: conflict.ledgerAmountBs ?? null,
      ledgerAccountKey: conflict.ledgerAccountKey ?? null,
      pabiloPaymentId: null,
      bankReferenceId: null,
      amountBs: conflict.ledgerAmountBs ?? null,
      amountUsd:
        conflict.ledgerAmountBs != null
          ? round(conflict.ledgerAmountBs / exchangeRate, 2)
          : null,
      amountUsdt: null,
      bank: account === 'binance' ? 'Binance Pay' : (config.bank?.name ?? 'Banco de Venezuela'),
      date: dateFallback,
      reference,
      exchangeRate: round(exchangeRate, 4),
      message: conflict.isOrphanLedger
        ? `Hay un ingreso huérfano en Caja Bs (${conflict.existingOrderId || conflict.existingLedgerId}) sin orden final para esta referencia.`
        : `Esa referencia ya fue utilizada en ${codeLabel}.`,
    };
  }

  const expectedAmount =
    typeof input.expectedAmountBs === 'number' &&
    Number.isFinite(input.expectedAmountBs) &&
    input.expectedAmountBs > 0
      ? round(input.expectedAmountBs, 2)
      : null;

  const verifyFn = deps?.verifyPaymentFn ?? pabilo.verifyPayment;
  const result = await verifyFn({
    bankReference: reference,
    amount: expectedAmount,
    account,
  });

  const meta = extractVerifierPabiloMeta(result.raw);
  const reported =
    typeof result.reportedAmount === 'number' && result.reportedAmount > 0
      ? round(result.reportedAmount, 2)
      : null;
  const amountBs =
    reported !== null
      ? account === 'binance'
        ? round(reported * exchangeRate, 2)
        : reported
      : null;
  const amountUsd =
    reported !== null
      ? account === 'binance'
        ? reported
        : round(reported / exchangeRate, 2)
      : null;
  const amountUsdt = account === 'binance' ? reported : null;
  const alreadyUsed = result.found && !result.isNew;

  return {
    verified: result.found && result.isNew,
    found: result.found,
    alreadyUsed,
    isNew: result.isNew,
    account,
    conflictSource: null,
    existingOrderId: null,
    existingOrderCode: null,
    existingLedgerId: null,
    isOrphanLedger: false,
    ledgerAmountBs: null,
    ledgerAccountKey: null,
    pabiloPaymentId: meta.pabiloPaymentId,
    bankReferenceId: meta.bankReferenceId,
    amountBs,
    amountUsd,
    amountUsdt,
    bank: account === 'binance' ? 'Binance Pay' : (config.bank?.name ?? 'Banco de Venezuela'),
    date: result.reportedDate ?? dateFallback,
    reference,
    exchangeRate: round(exchangeRate, 4),
    message: result.message,
  };
}

/**
 * Registra de forma atómica una venta directa fuera de catálogo en `orders`,
 * bloquea la referencia en `paymentRefs` (si existe), registra en `bankLedger`
 * (solo `pago_movil`) y suma 1 sola vez en `stats`.
 */
export async function registerDirectSale(
  input: RegisterDirectSaleInput,
  actor: RegisterDirectSaleActor,
  deps?: {
    firestore?: FirebaseFirestore.Firestore;
    getConfigFn?: typeof getConfig;
    verifyPaymentFn?: typeof pabilo.verifyPayment;
    findConflictFn?: (ref: string) => Promise<ReferenceConflict | null>;
    lookupCustomerFn?: (q: { email?: string | null; phone?: string | null }) => Promise<CustomerLookupResult>;
    recordInflowFn?: typeof bankLedgerService.recordInflow;
    trackEventFn?: typeof statsService.trackEvent;
    notifyFn?: typeof notificationsService.notify;
    sendOrderPushFn?: typeof pushNotifications.sendOrderPush;
    generateCodeFn?: typeof generateOrderCode;
    nowFn?: typeof now;
  }
): Promise<{
  order: Order;
  customerLookup: CustomerLookupResult;
  financials: DirectSaleFinancials;
  bankLedgerRecorded: boolean;
}> {
  const productName = String(input.productName ?? '').trim();
  if (!productName) {
    throw invalidArgument('Indica qué producto o servicio vendiste.');
  }

  const paymentMethod: DirectSalePaymentMethod = input.paymentMethod ?? 'pago_movil';
  const skipBankVerification = Boolean(input.skipBankVerification);
  const rawRef = String(input.paymentReference ?? '').trim();
  const cleanRef = paymentMethod === 'pago_movil' || /^\d+$/.test(rawRef.replace(/[\s-]/g, ''))
    ? normalizeReferenceDigits(rawRef)
    : rawRef.toUpperCase().replace(/[^A-Z0-9]/g, '');

  if (paymentMethod === 'pago_movil' && cleanRef.length < 4) {
    throw invalidArgument('La referencia bancaria es obligatoria para Pago Móvil (mínimo 4 dígitos).');
  }

  const config = await (deps?.getConfigFn ?? getConfig)();
  const exchangeRate = Number(config.rate?.value ?? 0);
  if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) {
    throw failedPrecondition('La tasa de cambio activa no está configurada.');
  }

  const findConflict = deps?.findConflictFn ?? ((ref: string) => findReferenceConflict(ref));

  if (cleanRef) {
    const conflict = await findConflict(cleanRef);
    if (conflict) {
      throw new AppError(
        'already_exists',
        `La referencia ${cleanRef} ya fue utilizada en ${conflict.existingOrderCode || conflict.existingOrderId || 'otra orden'}.`,
        {
          existingOrderId: conflict.existingOrderId,
          existingOrderCode: conflict.existingOrderCode,
        }
      );
    }
  }

  let pabiloVerified = false;
  let pabiloResult: pabilo.PabiloVerifyResult | null = null;
  let effectiveSalePriceBs = input.salePriceBs ?? null;

  if (paymentMethod === 'pago_movil' && !skipBankVerification) {
    const verifyFn = deps?.verifyPaymentFn ?? pabilo.verifyPayment;
    pabiloResult = await verifyFn({
      bankReference: cleanRef,
      amount:
        typeof input.salePriceBs === 'number' && input.salePriceBs > 0
          ? round(input.salePriceBs, 2)
          : null,
      account: 'bdv',
    });

    if (!pabiloResult.found) {
      throw paymentRejected(
        pabiloResult.message || 'No encontramos ese pago en Pabilo. Revisa la referencia o activa el registro manual.',
        { canRetry: true }
      );
    }
    if (!pabiloResult.isNew) {
      throw new AppError(
        'already_exists',
        'Pabilo indica que esta referencia ya fue utilizada anteriormente.',
        { alreadyUsed: true }
      );
    }

    pabiloVerified = true;
    if ((effectiveSalePriceBs == null || effectiveSalePriceBs <= 0) && pabiloResult.reportedAmount && pabiloResult.reportedAmount > 0) {
      effectiveSalePriceBs = pabiloResult.reportedAmount;
    }
  }

  const financials = computeDirectSaleFinancials({
    exchangeRate,
    salePriceBs: effectiveSalePriceBs,
    salePriceUsd: input.salePriceUsd ?? null,
    costAmount: input.costAmount ?? 0,
    costCurrency: input.costCurrency ?? 'USD',
    preferBsBase: pabiloVerified,
  });

  const customerEmailRaw = String(input.customerEmail ?? '').trim().toLowerCase() || null;
  const customerPhoneRaw = String(input.customerPhone ?? '').trim() || null;
  const customerPhoneNormalized = customerPhoneRaw ? normalizePhone(customerPhoneRaw) || null : null;
  const customerNameRaw = String(input.customerName ?? '').trim() || null;

  const lookupFn = deps?.lookupCustomerFn ?? ((q) => lookupCustomer(q));
  const customerLookup =
    customerEmailRaw || customerPhoneRaw
      ? await lookupFn({ email: customerEmailRaw, phone: customerPhoneRaw })
      : { found: false, matchedBy: null, user: null };

  const matchedUser = customerLookup.user;
  const linkedUid = matchedUser ? matchedUser.uid : '';
  const ts = (deps?.nowFn ?? now)();
  const code = (deps?.generateCodeFn ?? generateOrderCode)();
  const database = deps?.firestore ?? db;
  const orderRef = database.collection('orders').doc();
  const orderMethod = mapPaymentMethodToOrderMethod(paymentMethod);
  const notes = String(input.notes ?? '').trim().slice(0, 500) || null;

  const lockIds = cleanRef
    ? [
        ...new Set([
          ...buildReferenceLookupVariants(cleanRef, paymentMethod === 'binance'),
          ...buildNumericReferenceVariants(cleanRef),
          ...(pabiloResult ? extractPabiloCanonicalLockIds(pabiloResult.raw, false) : []),
        ]),
      ].filter(Boolean)
    : [];

  const orderData: Omit<Order, 'id'> = {
    code,
    uid: linkedUid,
    userId: matchedUser ? matchedUser.uid : null,
    canal: 'WEB',
    origen: 'WEB',
    source: DIRECT_SALE_SOURCE,
    isManualOffCatalog: true,
    referencia: cleanRef || null,
    clienteContacto: customerPhoneNormalized ?? customerEmailRaw ?? matchedUser?.email ?? '',
    juego: DIRECT_SALE_GAME_NAME,
    paqueteNombre: productName,
    productIds: [DIRECT_SALE_PRODUCT_ID],
    montoBs: financials.salePriceBs,
    tasaBcv: financials.exchangeRate,
    montoUsd: financials.salePriceUsd,
    costoProveedorUsd: financials.costUsd,
    gananciaNetaUsd: financials.profitUsd,
    tipoDespacho: 'MANUAL',
    estado: 'COMPLETADO',
    subOrdenes: [],
    user: {
      email: matchedUser?.email ?? customerEmailRaw,
      displayName: matchedUser?.displayName ?? customerNameRaw,
      photoURL: null,
    },
    gameId: DIRECT_SALE_GAME_ID,
    gameName: DIRECT_SALE_GAME_NAME,
    providerGameId: null,
    provider: 'manual',
    providerFamily: 'ia',
    productId: DIRECT_SALE_PRODUCT_ID,
    productName,
    productSku: 'DIRECT-SALE',
    productAmount: 1,
    productBonus: null,
    fulfillment: 'manual',
    playerId: customerEmailRaw ?? customerPhoneNormalized ?? 'venta-directa',
    playerId2: null,
    playerNickname: customerNameRaw ?? matchedUser?.displayName ?? null,
    playerFields: {},
    pricing: {
      unitUsd: financials.salePriceUsd,
      quantity: 1,
      subtotalUsd: financials.salePriceUsd,
      discountUsd: 0,
      totalUsd: financials.salePriceUsd,
      walletAppliedUsd: 0,
      amountDueUsd: financials.salePriceUsd,
      rate: financials.exchangeRate,
      totalBs: financials.salePriceBs,
      couponCode: null,
      creatorCode: null,
      costUsd: financials.costUsd,
      profitUsd: financials.profitUsd,
    },
    creator: null,
    payment: {
      method: orderMethod,
      reference: cleanRef || null,
      reportedAmountBs: paymentMethod === 'pago_movil' ? financials.salePriceBs : null,
      partials: [],
      paidBs: paymentMethod === 'pago_movil' ? financials.salePriceBs : 0,
      verifiedAt: ts,
      attempts: pabiloVerified ? 1 : 0,
      providerResponse: pabiloResult?.raw ?? null,
      bankSnapshot:
        paymentMethod === 'binance'
          ? { code: '', name: 'Binance Pay', idNumber: '', phone: '', binancePayId: config.binancePay?.payId ?? '' }
          : {
              code: config.bank?.code ?? '0102',
              name: config.bank?.name ?? 'Banco de Venezuela',
              idNumber: config.bank?.idNumber ?? '',
              phone: config.bank?.phone ?? '',
            },
    },
    dispatch: {
      calls: [],
      startedAt: ts,
      completedAt: ts,
      lastError: null,
    },
    whatsappUrl: null,
    contactPhone: customerPhoneNormalized,
    deliveryEmail: customerEmailRaw,
    customerEmail: customerEmailRaw,
    customerPhone: customerPhoneRaw,
    customerPhoneNormalized,
    customerName: customerNameRaw ?? matchedUser?.displayName ?? null,
    customerSource: matchedUser ? 'web' : undefined,
    emailsSent: [],
    status: 'completed',
    customerNote: null,
    adminNote: notes,
    directSale: {
      paymentMethodInput: paymentMethod,
      costBs: financials.costBs,
      profitBs: financials.profitBs,
      marginPct: financials.marginPct,
      pabiloVerified,
      skipBankVerification,
      bankLedgerRecorded: false,
      registeredByUid: actor.uid,
      registeredByEmail: actor.email,
    },
    createdAt: ts,
    updatedAt: ts,
    expiresAt: ts,
  };

  await database.runTransaction(async (tx) => {
    if (lockIds.length > 0) {
      const lockRefs = lockIds.map((id) => database.collection('paymentRefs').doc(id));
      const lockSnaps = await Promise.all(lockRefs.map((ref) => tx.get(ref)));
      for (const snap of lockSnaps) {
        if (snap.exists) {
          const existing = (snap.data() ?? {}) as { orderId?: string; orderCode?: string };
          throw new AppError(
            'already_exists',
            `La referencia ${cleanRef} ya fue bloqueada por ${existing.orderCode || existing.orderId || 'otra orden'}.`,
            {
              existingOrderId: existing.orderId ?? null,
              existingOrderCode: existing.orderCode ?? null,
            }
          );
        }
      }
      for (const lockRef of lockRefs) {
        tx.create(lockRef, {
          orderId: orderRef.id,
          orderCode: code,
          uid: linkedUid,
          reference: cleanRef,
          kind: DIRECT_SALE_SOURCE,
          createdAt: ts,
        });
      }
    }
    tx.set(orderRef, orderData);
  });

  let bankLedgerRecorded = false;
  if (paymentMethod === 'pago_movil' && cleanRef) {
    try {
      const recordInflow = deps?.recordInflowFn ?? bankLedgerService.recordInflow;
      const inflowRes = await recordInflow({
        bankSnapshot: config.bank,
        paymentMethod: 'pagomovil_bdv',
        amountBs: financials.salePriceBs,
        source: 'web',
        orderId: orderRef.id,
        orderCode: code,
        reference: cleanRef,
        note: `Venta directa: ${productName}`,
        bcvRateSnapshot: financials.exchangeRate,
        createdAt: ts,
        createdBy: actor.email || actor.uid,
      });
      bankLedgerRecorded = Boolean(inflowRes.recorded || inflowRes.duplicate);
      if (bankLedgerRecorded) {
        orderData.directSale!.bankLedgerRecorded = true;
        await orderRef.update({ 'directSale.bankLedgerRecorded': true }).catch(() => {});
      }
    } catch (err) {
      log.warn('No se pudo registrar venta directa en bankLedger', {
        orderId: orderRef.id,
        code,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const createdOrder: Order = { id: orderRef.id, ...orderData };
  const trackEvent = deps?.trackEventFn ?? statsService.trackEvent;
  await trackEvent({ type: 'order_created', order: createdOrder });
  await trackEvent({ type: 'order_completed', order: createdOrder });

  if (linkedUid && !linkedUid.startsWith('whatsapp:')) {
    const notifyFn = deps?.notifyFn ?? notificationsService.notify;
    const sendOrderPushFn = deps?.sendOrderPushFn ?? pushNotifications.sendOrderPush;
    const route = `/orden/${createdOrder.id}`;
    await Promise.all([
      Promise.resolve()
        .then(() =>
          notifyFn({
            uid: linkedUid,
            title: '✅ ¡Recarga completada!',
            body: `Tu orden ${createdOrder.code} (${productName}) ya fue entregada.`,
            type: 'order',
            link: route,
          })
        )
        .catch((err) => {
          log.warn('No se pudo crear notificacion in-app para venta directa', {
            orderId: createdOrder.id,
            uid: linkedUid,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      Promise.resolve()
        .then(() =>
          sendOrderPushFn(createdOrder, 'completed', {
            title: '✅ ¡Recarga completada!',
            body: `Tu orden ${createdOrder.code} (${productName}) ya fue entregada.`,
            type: 'order_completed',
            orderId: createdOrder.id,
            orderCode: createdOrder.code,
            route,
          })
        )
        .catch((err) => {
          log.warn('No se pudo enviar push para venta directa', {
            orderId: createdOrder.id,
            uid: linkedUid,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
    ]);
  }

  return {
    order: createdOrder,
    customerLookup,
    financials,
    bankLedgerRecorded,
  };
}

/** Lista las últimas ventas directas del verificador con totales rápidos. */
export async function listRecentDirectSales(limit = 20): Promise<DirectSaleRecentResult> {
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  let docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];

  try {
    const snap = await orders()
      .where('source', '==', DIRECT_SALE_SOURCE)
      .orderBy('createdAt', 'desc')
      .limit(safeLimit)
      .get();
    docs = snap.docs;
  } catch {
    // Fallback sin índice compuesto: lee las últimas 100 órdenes y filtra por `source`.
    const snap = await orders().orderBy('createdAt', 'desc').limit(100).get();
    docs = snap.docs
      .filter((doc) => doc.data()?.source === DIRECT_SALE_SOURCE)
      .slice(0, safeLimit);
  }

  const items = docs.map((doc) => mapOrderToRecentItem(doc.id, doc.data() as Partial<Order>));
  const totals = items.reduce(
    (acc, item) => {
      acc.count += 1;
      acc.revenueBs = round(acc.revenueBs + item.salePriceBs, 2);
      acc.revenueUsd = round(acc.revenueUsd + item.salePriceUsd, 2);
      acc.costUsd = round(acc.costUsd + item.costUsd, 2);
      acc.costBs = round(acc.costBs + item.costBs, 2);
      acc.profitBs = round(acc.profitBs + item.profitBs, 2);
      acc.profitUsd = round(acc.profitUsd + item.profitUsd, 2);
      return acc;
    },
    { count: 0, revenueBs: 0, revenueUsd: 0, costUsd: 0, costBs: 0, profitBs: 0, profitUsd: 0 }
  );

  return { items, totals };
}
