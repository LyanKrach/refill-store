/**
 * Ciclo de vida de una orden.
 *
 * Flujo del documento técnico:
 *   crear orden → mostrar datos de Pago Móvil y monto exacto en Bs →
 *   el cliente paga y envía la referencia → se consulta a Pabilo →
 *   si `is_new === true` el pago es válido → despacho automático (Central One)
 *   o generación del enlace de WhatsApp (producto manual).
 *
 * Dos protecciones importantes viven aquí:
 *
 *  1. El monto en bolívares se CONGELA al crear la orden. Si la tasa cambia
 *     mientras el cliente está pagando, se le sigue exigiendo (y verificando)
 *     el monto que vio en pantalla.
 *  2. Antes de consultar a Pabilo se toma un candado local sobre la referencia
 *     (`paymentRefs/{referencia}`). `is_new` protege contra reutilizar una
 *     referencia ya consumida, pero no contra dos peticiones simultáneas con la
 *     misma referencia: ambas verían `is_new === true`. El candado sí.
 */
import { FieldValue } from 'firebase-admin/firestore';
import type { Query } from 'firebase-admin/firestore';
import { db, orders, paymentRefs, playerIdCache, steamGifterConfigDoc, now, minutesFromNow } from '../config/firebase';
import {
  failedPrecondition,
  forbidden,
  invalidArgument,
  maintenance,
  notFound,
  paymentRejected,
  rateLimited,
} from '../lib/errors';
import {
  buildReferenceLookupVariants,
  cleanReferenceInput,
  generateOrderCode,
  isBlockedEmailDomain,
  normalizeReference,
} from '../lib/ids';
import { paginate, type Page } from '../lib/pagination';
import { describeOrder } from '../lib/orderItem';
import { isDirectRechargeOrder } from '../lib/orderDelivery';
import { checkAmount, round, usdToBs } from '../lib/money';
import * as tiers from '../lib/tiers';
import { log } from '../lib/logger';
import * as centralOne from './centralOne';
import * as catalog from './catalog';
import * as couponsService from './coupons';
import * as creatorsService from './creators';
import * as pabilo from './pabilo';
import * as dispatchService from './dispatch';
import * as audit from './audit';
import * as notifications from './notifications';
import * as pushNotifications from './pushNotifications';
import * as adminAlerts from './adminAlerts';
import { sendOrderEmail } from './orderEmails';
import * as stats from './stats';
import * as userCartsService from './userCarts';
import * as usersService from './users';
import { addEvent } from './orderEvents';
import { getConfig } from './settings';
import { isEffectiveMaintenanceActive } from '../lib/maintenance';
import * as bankLedgerService from './bankLedger';
import { buildManualHandoff, buildManualOrderUrl } from './whatsapp';
import { buildCallPlan } from './dispatch';
import { isGuestWhatsappOrder } from '../lib/phone';
import { resolveWebUserForWhatsappOrder } from './whatsappSync';
import { todayCaracasKey } from './bcvRates';
import * as steamGifter from './steamGifter';
import {
  isCentralOneProvider,
  normalizeReadProvider,
  resolveDispatchMode,
} from './providers';
import type { AuthUser } from '../middleware/auth';
import type {
  AppConfig,
  DispatchCallResult,
  ManualWhatsappHandoff,
  Order,
  OrderBusinessEstado,
  OrderCartItem,
  OrderChannel,
  OrderCreatorRef,
  OrderPricing,
  OrderStatus,
  PaymentMethod,
  UserProfile,
} from '../types/models';

export const MAX_CART_ITEMS = 15;
export const MAX_CART_LINE_QUANTITY = 10;

export function formatCreatedOrderEventMessage(
  order: Pick<Order, 'payment' | 'pricing'>,
  options?: {
    prefix?: string;
    paidWithWallet?: boolean;
    walletAppliedUsd?: number;
    walletPaidLabel?: string;
  }
): string {
  const prefix = options?.prefix ?? 'Orden creada';
  const walletAppliedUsd = options?.walletAppliedUsd ?? order.pricing.walletAppliedUsd ?? 0;
  const paidWithWallet = options?.paidWithWallet ?? order.payment.method === 'wallet';

  if (paidWithWallet) {
    const label = options?.walletPaidLabel ?? 'pagada con tu saldo a favor';
    return `${prefix} y ${label} ($${walletAppliedUsd.toFixed(2)}).`;
  }

  const method = String(order.payment.method ?? '').toLowerCase();
  const amountDueUsd =
    typeof order.pricing.amountDueUsd === 'number'
      ? order.pricing.amountDueUsd
      : Math.max(0, order.pricing.totalUsd - walletAppliedUsd);

  if (method === 'binance_pay') {
    const details =
      walletAppliedUsd > 0
        ? `Binance Pay, se aplicaron $${walletAppliedUsd.toFixed(2)} de saldo`
        : 'Binance Pay';
    return `${prefix} por $${amountDueUsd.toFixed(2)} USDT (${details}).`;
  }

  if (method === 'wallet' || method === 'zinli' || order.pricing.totalBs <= 0) {
    const suffix =
      walletAppliedUsd > 0
        ? ` (se aplicaron $${walletAppliedUsd.toFixed(2)} de saldo)`
        : '';
    return `${prefix} por $${amountDueUsd.toFixed(2)} USD${suffix}.`;
  }

  return walletAppliedUsd > 0
    ? `${prefix} por ${order.pricing.totalBs.toFixed(2)} Bs (se aplicaron $${walletAppliedUsd.toFixed(2)} de saldo).`
    : `${prefix} por ${order.pricing.totalBs.toFixed(2)} Bs.`;
}

export function isCartOrder(order: Pick<Order, 'isCartOrder' | 'items'>): boolean {
  return Boolean(order.isCartOrder && Array.isArray(order.items) && order.items.length > 0);
}

export function hasAutoItems(order: Pick<Order, 'isCartOrder' | 'items' | 'fulfillment'>): boolean {
  if (isCartOrder(order)) {
    return order.items!.some((item) => item.fulfillmentType === 'auto');
  }
  return order.fulfillment === 'auto';
}

export function hasManualItems(order: Pick<Order, 'isCartOrder' | 'items' | 'fulfillment'>): boolean {
  if (isCartOrder(order)) {
    return order.items!.some((item) => item.fulfillmentType === 'manual');
  }
  return order.fulfillment === 'manual';
}

async function decrementOrderStock(order: Order): Promise<void> {
  if (isCartOrder(order)) {
    const qtyByProduct = new Map<string, number>();
    for (const item of order.items!) {
      qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) ?? 0) + item.quantity);
    }
    await Promise.all(
      [...qtyByProduct.entries()].map(([productId, qty]) => catalog.decrementStock(productId, qty))
    );
    return;
  }
  if (order.gameId !== 'wallet') {
    await catalog.decrementStock(order.productId, order.pricing.quantity);
  }
}

async function incrementOrderGameSales(order: Order): Promise<void> {
  if (isCartOrder(order)) {
    const uniqueGames = [...new Set(order.items!.map((item) => item.gameId).filter((g) => g && g !== 'multi' && g !== 'wallet'))];
    await Promise.all(uniqueGames.map((gameId) => catalog.incrementGameSales(gameId)));
    return;
  }
  if (order.gameId && order.gameId !== 'multi' && order.gameId !== 'wallet') {
    await catalog.incrementGameSales(order.gameId);
  }
}

function assertStoreNotInMaintenance(config: AppConfig, user: AuthUser): void {
  if (isEffectiveMaintenanceActive(config) && !user.isStaff) {
    throw maintenance(config.features.maintenanceMessage);
  }
}

// ---------------------------------------------------------------------------
// Lectura
// ---------------------------------------------------------------------------

export async function getOrder(orderId: string): Promise<Order> {
  const snap = await orders().doc(orderId).get();
  if (!snap.exists) throw notFound('Orden no encontrada.');
  const order = { id: snap.id, ...snap.data() } as Order;
  if (order.status === 'awaiting_manual' && !order.whatsappUrl) {
    try {
      const config = await getConfig();
      const adminPhone =
        config.whatsapp?.adminNumber?.trim() ||
        config.whatsapp?.supportNumber?.trim() ||
        '584122686326';
      order.whatsappUrl = buildManualOrderUrl(order, adminPhone);
    } catch (_) { }
  }
  return order;
}

/** Carga la orden verificando que pertenezca al usuario (o que sea staff). */
export async function getOrderFor(orderId: string, user: AuthUser): Promise<Order> {
  const order = await getOrder(orderId);
  if (order.uid !== user.uid && !user.isStaff) {
    throw forbidden('Esa orden no es tuya.');
  }
  return order;
}

export interface ListOrdersOptions {
  uid?: string;
  status?: OrderStatus | OrderStatus[];
  gameId?: string;
  fulfillment?: 'auto' | 'manual';
  playerId?: string;
  limit: number;
  /** Cursor opaco devuelto por la página anterior. */
  cursor?: string;
}

/** Aplica los filtros comunes, sin ordenar ni limitar. */
function ordersQuery(options: Omit<ListOrdersOptions, 'limit' | 'cursor'>): Query {
  let query: Query = orders();

  if (options.uid) query = query.where('uid', '==', options.uid);
  if (options.gameId) query = query.where('gameId', '==', options.gameId);
  if (options.fulfillment) query = query.where('fulfillment', '==', options.fulfillment);
  if (options.playerId) query = query.where('playerId', '==', options.playerId);

  if (Array.isArray(options.status)) {
    if (options.status.length > 0) query = query.where('status', 'in', options.status.slice(0, 10));
  } else if (options.status) {
    query = query.where('status', '==', options.status);
  }

  return query;
}

/** Una página de órdenes, con el cursor para pedir la siguiente. */
export async function listOrdersPage(
  options: ListOrdersOptions & { withTotal?: boolean }
): Promise<Page<Order>> {
  return paginate(
    ordersQuery(options),
    {
      orderBy: 'createdAt',
      limit: options.limit,
      cursor: options.cursor,
      withTotal: options.withTotal,
    },
    (id, data) => ({ id, ...data }) as Order
  );
}

/** Lista simple, para usos internos que no pintan una tabla (CSV, fichas). */
export async function listOrders(options: ListOrdersOptions): Promise<Order[]> {
  const snap = await ordersQuery(options)
    .orderBy('createdAt', 'desc')
    .limit(options.limit)
    .get();

  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }) as Order);
}

/**
 * Vista de la orden para el cliente: sin la nota interna, sin los metadatos
 * anti-fraude y, sobre todo, sin el costo ni la utilidad del negocio.
 */
export type CustomerOrder = Omit<
  Order,
  'adminNote' | 'meta' | 'creator' | 'pricing' | 'costoProveedorUsd' | 'gananciaNetaUsd'
> & {
  pricing: Omit<OrderPricing, 'costUsd' | 'profitUsd'>;
};

export function toCustomerOrder(order: Order): CustomerOrder {
  // `creator` lleva el porcentaje de comisión pactado: es un acuerdo entre la
  // tienda y el creador, no algo que el comprador tenga que ver. El código sí
  // se queda en `pricing.creatorCode`, porque el cliente lo escribió.
  const {
    adminNote: _adminNote,
    meta: _meta,
    creator: _creator,
    costoProveedorUsd: _costoProveedorUsd,
    gananciaNetaUsd: _gananciaNetaUsd,
    providerReceipts: _providerReceipts,
    pricing: fullPricing,
    ...rest
  } = order;
  const { costUsd: _costUsd, profitUsd: _profitUsd, ...pricing } = fullPricing;
  // Los códigos se entregan sólo por `deliveredCodes` y sólo con la orden
  // completada. Las órdenes viejas los tienen también por llamada: una
  // entregada a medias y luego reembolsada los dejaba leer igual.
  // Los comprobantes internos (`providerReceipt`) tampoco salen en la vista cliente.
  const dispatch = rest.dispatch
    ? {
        ...rest.dispatch,
        calls: (rest.dispatch.calls ?? []).map(
          ({ deliveredCodes: _codes, providerReceipt: _receipt, ...call }) => call
        ),
      }
    : rest.dispatch;
  return {
    ...rest,
    ...(Array.isArray(rest.items)
      ? {
          items: rest.items.map(
            ({ unitCostUsd: _uCost, costUsd: _iCost, profitUsd: _iProfit, ...safeItem }) =>
              safeItem as OrderCartItem
          ),
        }
      : {}),
    dispatch,
    deliveredCodes:
      order.status === 'completed' && !isDirectRechargeOrder(order)
        ? order.deliveredCodes ?? []
        : [],
    deliveredAccount: order.status === 'completed' ? order.deliveredAccount ?? null : null,
    pricing,
  };
}

export interface PaymentInstructions {
  /** Con qué método se creó la orden: decide qué datos pinta la tienda. */
  method: Order['payment']['method'];
  bank: Order['payment']['bankSnapshot'];
  /** Lo que queda por transferir. Si hubo pagos parciales, ya va descontado. */
  amountBs: number;
  /** Total de la orden, para poder decir «van X de Y». */
  totalBs: number;
  /** Suma de los pagos parciales ya acreditados. */
  paidBs: number;
  partials: Order['payment']['partials'];
  amountUsd: number;
  /** Total pendiente tras aplicar saldo, en USD (Binance lo cobra en USDT). */
  totalUsd: number;
  walletAppliedUsd: number;
  rate: number;
  expiresAt: number;
  referenceMinLength: number;
  referenceMaxLength: number;
}

/**
 * Instrucciones de pago de una orden.
 *
 * Se extrajo de la ruta de creación porque el cliente también las necesita al
 * RETOMAR una orden pendiente: antes, «Completar el pago» arrancaba un checkout
 * nuevo desde cero y volvía a pedir el ID.
 */
export function toPaymentInstructions(
  order: Order,
  config: { checkout: { referenceMinLength: number; referenceMaxLength: number } }
): PaymentInstructions {
  const paidBs = round(order.payment.paidBs ?? 0, 2);
  const totalUsd = order.pricing.amountDueUsd ?? order.pricing.totalUsd;
  const paidUsd = order.pricing.rate > 0 ? round(paidBs / order.pricing.rate, 2) : 0;

  return {
    method: order.payment.method,
    bank: order.payment.bankSnapshot,
    // Lo pendiente, no el total: si ya abonó algo, pedirle el total otra vez
    // es justo lo que hacía que perdiera el dinero anterior.
    amountBs: round(order.pricing.totalBs - paidBs, 2),
    totalBs: order.pricing.totalBs,
    paidBs,
    partials: order.payment.partials ?? [],
    amountUsd: round(Math.max(0, totalUsd - paidUsd), 2),
    totalUsd,
    walletAppliedUsd: order.pricing.walletAppliedUsd ?? 0,
    rate: order.pricing.rate,
    expiresAt: order.expiresAt.toMillis(),
    referenceMinLength: config.checkout.referenceMinLength,
    referenceMaxLength: config.checkout.referenceMaxLength,
  };
}

// ---------------------------------------------------------------------------
// Creación
// ---------------------------------------------------------------------------

export interface CreateOrderInput {
  gameId: string;
  productId: string;
  /**
   * Datos del comprador por clave de campo (`{ playerId, zoneId }`).
   * Se acepta también una cadena suelta por compatibilidad con clientes viejos.
   */
  playerFields: Record<string, string> | string;
  /** Nombre o apodo verificado del jugador. */
  playerNickname?: string | null;
  quantity: number;
  couponCode?: string | null;
  clientPlatform?: 'web' | 'app';
  /** Código del creador de contenido que trajo la venta. */
  creatorCode?: string | null;
  /** Cómo va a pagar. Por defecto, Pago Móvil. */
  paymentMethod?: PaymentMethod;
  /** Teléfono de contacto, cuando el producto manual lo pide. */
  contactPhone?: string | null;
  /** Correo destino para transferencias de cuentas manuales (ej. IA / Muse). */
  deliveryEmail?: string | null;
  targetEmail?: string | null;
  /** Descontar del saldo a favor lo que alcance. */
  useWallet?: boolean;
  /** Monto personalizado a aplicar desde RefillCoins (si se omite, aplica el máximo posible). */
  walletAmountUsd?: number;
  customerNote?: string | null;
  ip: string | null;
  userAgent: string | null;
}

/**
 * Calcula en servidor cuánto saldo en RefillCoins se aplica y cuánto queda pendiente.
 * Siempre acota contra el saldo real del usuario y el total de la orden.
 */
export function computeWalletSplit(params: {
  useWallet: boolean;
  walletEnabled: boolean;
  walletBalanceUsd: number;
  totalUsd: number;
  walletAmountUsd?: number;
}): { walletAppliedUsd: number; amountDueUsd: number; paidWithWallet: boolean } {
  const orderTotal = Math.max(0, round(params.totalUsd, 4));
  const roundedOrderTotal = round(orderTotal, 2);

  if (!params.useWallet || !params.walletEnabled) {
    return {
      walletAppliedUsd: 0,
      amountDueUsd: roundedOrderTotal,
      paidWithWallet: false,
    };
  }

  const balance = Math.max(0, round(params.walletBalanceUsd, 2));
  const requested =
    params.walletAmountUsd === undefined
      ? Math.min(balance, orderTotal)
      : Math.min(Math.max(0, round(params.walletAmountUsd, 2)), balance, orderTotal);

  let walletAppliedUsd = Math.max(0, round(requested, 2));
  const rawDueUsd = round(Math.max(0, orderTotal - walletAppliedUsd), 4);
  let amountDueUsd = round(rawDueUsd, 2);

  // Un resto de céntimos no se puede transferir ni verificar contra el banco:
  // si el saldo casi cubre el total y alcanza, se cubre entero.
  if (rawDueUsd > 0 && rawDueUsd < 0.01 && roundedOrderTotal <= balance) {
    walletAppliedUsd = roundedOrderTotal;
    amountDueUsd = 0;
  }

  const paidWithWallet = walletAppliedUsd > 0 && amountDueUsd === 0;
  return { walletAppliedUsd, amountDueUsd, paidWithWallet };
}

/**
 * Caduca las órdenes impagas ya vencidas de un usuario.
 *
 * Se llama justo antes del tope de órdenes abiertas: sin esto, una orden que
 * venció hace horas seguía contando y el cliente quedaba bloqueado hasta que
 * pasara la tarea programada. Devuelve cuántas cerró.
 */
async function expireOwnStaleOrders(uid: string): Promise<number> {
  const snap = await orders()
    .where('uid', '==', uid)
    .where('status', 'in', ['awaiting_payment', 'payment_rejected'])
    .limit(20)
    .get();

  const stale = snap.docs.filter((doc) => {
    const expiresAt = (doc.data() as Order).expiresAt;
    return expiresAt && expiresAt.toMillis() < Date.now();
  });

  await Promise.all(stale.map((doc) => expireOrder({ id: doc.id, ...doc.data() } as Order)));
  return stale.length;
}

const UNPAID_CANCEL_COOLDOWN_WINDOW_MS = 60 * 60_000;
const UNPAID_CANCEL_COOLDOWN_THRESHOLD = 4;

/**
 * Frena el bucle de crear y cancelar/caducar órdenes sin pagar ($0): si un
 * cliente acumula >= 4 órdenes `cancelled` o `expired` con `paidBs === 0` en los
 * últimos 60 minutos, bloquea nuevas órdenes con HTTP 429.
 */
async function assertNotInUnpaidCancelCooldown(user: AuthUser): Promise<void> {
  if (user.isAdmin || user.isStaff) return;

  const cutoffMs = Date.now() - UNPAID_CANCEL_COOLDOWN_WINDOW_MS;
  const snap = await orders()
    .where('uid', '==', user.uid)
    .orderBy('createdAt', 'desc')
    .limit(30)
    .get();

  let unpaidAbortedCount = 0;
  for (const doc of snap.docs) {
    const data = doc.data() as Partial<Order>;
    if (data.status !== 'cancelled' && data.status !== 'expired') continue;
    if (Number(data.payment?.paidBs ?? 0) !== 0) continue;
    const eventTs = data.updatedAt ?? data.createdAt;
    if (!eventTs || typeof eventTs.toMillis !== 'function') continue;
    if (eventTs.toMillis() >= cutoffMs) {
      unpaidAbortedCount += 1;
    }
  }

  if (unpaidAbortedCount >= UNPAID_CANCEL_COOLDOWN_THRESHOLD) {
    throw rateLimited(
      'Has acumulado demasiadas órdenes canceladas o vencidas sin pagar en los últimos 60 minutos. Espera una hora antes de crear otra.'
    );
  }
}

export async function createOrder(
  user: AuthUser,
  profile: UserProfile,
  input: CreateOrderInput
): Promise<Order> {
  if (isBlockedEmailDomain(user.email ?? profile.email)) {
    throw invalidArgument('No se permiten correos de dominios de prueba o desechables.');
  }

  const config = await getConfig();

  assertStoreNotInMaintenance(config, user);

  usersService.assertNotBanned(profile);
  await usersService.assertEmailVerified(user, profile);

  const [game, product] = await Promise.all([
    catalog.getGame(input.gameId),
    catalog.getProduct(input.productId),
  ]);

  if (product.gameId !== game.id) {
    throw invalidArgument('Ese producto no pertenece al juego seleccionado.');
  }

  const usesCentralOne = centralOne.productUsesCentralOne(product);
  let stockMap = usesCentralOne ? await centralOne.getLiveCatalogStockMap() : null;
  let availability = centralOne.resolveProductLiveAvailability(product, stockMap);
  // Si el stock guardado/cacheado es bajo (<= 5), fuerza una lectura fresca contra el
  // proveedor para evitar sobreventa sin añadir latencia a productos ilimitados.
  if (
    usesCentralOne &&
    availability.available &&
    availability.stock !== null &&
    availability.stock > 0 &&
    availability.stock <= 5
  ) {
    const freshStockMap = await centralOne.getLiveCatalogStockMap({ forceRefresh: true });
    if (freshStockMap) {
      stockMap = freshStockMap;
      availability = centralOne.resolveProductLiveAvailability(product, stockMap);
    }
  }
  const effectiveProduct = availability.checked
    ? { ...product, active: availability.available, stock: availability.stock }
    : product;
  const effectiveGame =
    availability.available && catalog.isTemporarilyOutOfStockCentralOneGame(game)
      ? { ...game, active: true, hiddenReason: null }
      : game;

  catalog.assertPurchasable(effectiveProduct, effectiveGame);
  const rawEmailInput = (input.deliveryEmail ?? input.targetEmail ?? '').trim();
  const normalizedPlayerFieldsInput =
    typeof input.playerFields === 'string'
      ? input.playerFields
      : {
          ...(input.playerFields ?? {}),
          ...(rawEmailInput && !input.playerFields?.deliveryEmail
            ? { deliveryEmail: rawEmailInput }
            : {}),
        };
  const productRequiresDeliveryEmail = effectiveProduct.requiresDeliveryEmail === true;
  const productSkipsPlayerData = effectiveProduct.requiresDeliveryEmail === false;
  const playerData = productSkipsPlayerData
    ? { playerId: '', playerId2: null, values: {} }
    : catalog.resolvePlayerData(normalizedPlayerFieldsInput, effectiveGame);
  const deliveryEmail = productRequiresDeliveryEmail
    ? (
        (typeof normalizedPlayerFieldsInput === 'object'
          ? ((normalizedPlayerFieldsInput as Record<string, string>).deliveryEmail ??
              (normalizedPlayerFieldsInput as Record<string, string>).targetEmail)
          : undefined) ??
        playerData.values.deliveryEmail ??
        playerData.values.targetEmail ??
        rawEmailInput
      ).trim() || null
    : null;
  if (productRequiresDeliveryEmail && (!deliveryEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(deliveryEmail))) {
    throw invalidArgument('Ingresa un correo electrónico válido para transferir la cuenta.');
  }

  if (effectiveProduct.fulfillment === 'manual' && !config.features.manualProductsEnabled) {
    throw failedPrecondition('Los productos manuales están desactivados temporalmente.');
  }

  if (effectiveProduct.stock !== null && effectiveProduct.stock < input.quantity) {
    throw failedPrecondition(
      effectiveProduct.stock === 1
        ? 'Sólo queda 1 unidad de ese producto.'
        : `Sólo quedan ${effectiveProduct.stock} unidades de ese producto.`
    );
  }

  // La ruta ya lo valida, pero el servicio también lo exige para cualquier
  // otro llamador: una recarga de Central One va a una cuenta y cada unidad
  // sería otro pedido al mismo jugador (un pase repetido falla ya cobrado).
  const maxQuantity = catalog.maxOrderQuantity(product, game);
  if (maxQuantity !== null && Math.trunc(input.quantity) > maxQuantity) {
    throw invalidArgument('Esta recarga se compra de a una unidad por orden.');
  }

  // Evita que un usuario acumule órdenes sin pagar y bloquee el inventario.
  // Antes de contar se cierran las que ya vencieron: si no, una orden muerta
  // hace horas seguiría ocupando cupo hasta el siguiente barrido programado.
  await expireOwnStaleOrders(user.uid);

  const openOrders = await orders()
    .where('uid', '==', user.uid)
    .where('status', 'in', ['awaiting_payment', 'verifying', 'payment_rejected'])
    .count()
    .get();

  if (openOrders.data().count >= config.checkout.maxOpenOrdersPerUser) {
    throw failedPrecondition(
      `Tienes ${openOrders.data().count} órdenes sin pagar. Complétalas o cancélalas antes de crear otra.`,
      { code: 'too_many_open_orders', openOrders: openOrders.data().count }
    );
  }

  await assertNotInUnpaidCancelCooldown(user);

  // --- Precios ---
  const quantity = Math.max(1, Math.min(10, Math.trunc(input.quantity)));
  const unitUsd = round(product.priceUsd, 4);
  const subtotalUsd = round(unitUsd * quantity, 4);

  let baseDiscountUsd = 0;
  let couponCode: string | null = null;
  let couponReservationKeys: string[] = [];
  const wantsCoupon = Boolean(input.couponCode && config.features.couponsEnabled);
  const canReserveCouponInTx =
    wantsCoupon && typeof couponsService.prepareCouponReservationInTx === 'function';

  // Descuento por nivel de fidelidad (recarga directa vs Gift Cards/streaming/otros).
  const isDirectGame = tiers.isDirectRechargeGame(game, product);
  const tierRates = await usersService.tierDiscountRates(profile.tier);
  const tierPercent = isDirectGame ? tierRates.directPercent : tierRates.otherPercent;
  const tierDiscountUsd = tierPercent > 0 ? round((subtotalUsd * tierPercent) / 100, 2) : 0;
  if (tierDiscountUsd > 0) {
    baseDiscountUsd = tierDiscountUsd;
  }

  // Fallback sólo para entornos de test legacy sin `prepareCouponReservationInTx`.
  if (wantsCoupon && !canReserveCouponInTx && input.couponCode) {
    const evaluation = await couponsService.evaluate({
      code: input.couponCode,
      uid: user.uid,
      subtotalUsd,
      gameId: game.id,
      productId: product.id,
      playerId: playerData.playerId,
      clientPlatform: input.clientPlatform ?? 'web',
    });
    baseDiscountUsd = round(baseDiscountUsd + evaluation.discountUsd, 2);
    couponCode = evaluation.coupon.code;
  }

  // Cada método muestra y verifica su propia cuenta receptora.
  const wantsTransfer = input.paymentMethod === 'transfer' && config.transfer.enabled;
  const wantsBinancePay = input.paymentMethod === 'binance_pay' && config.binancePay.enabled;
  if (input.paymentMethod === 'transfer' && !config.transfer.enabled) {
    throw failedPrecondition('La transferencia bancaria no está disponible ahora mismo.');
  }
  if (input.paymentMethod === 'binance_pay' && !config.binancePay.enabled) {
    throw failedPrecondition('Binance Pay no está disponible ahora mismo.');
  }

  // Sólo se guarda si el producto lo pide: un teléfono suelto en órdenes que
  // no lo necesitan es un dato personal de más.
  const contactPhone =
    product.fulfillment === 'manual' && product.manualFlow === 'phone'
      ? (input.contactPhone?.trim() || null)
      : null;

  if (product.fulfillment === 'manual' && product.manualFlow === 'phone' && !contactPhone) {
    throw invalidArgument('Necesitamos tu número de teléfono para entregarte este producto.');
  }

  // El código de creador va en su propio carril, no en el del cupón: así el
  // cliente puede usar una promo y el código de su creador a la vez.
  let creatorRef: OrderCreatorRef | null = null;
  if (input.creatorCode && config.features.creatorsEnabled) {
    const resolved = await creatorsService.resolveForPurchase(input.creatorCode, user.uid);
    creatorRef = resolved.ref;
    if (resolved.creator.discountPercent > 0) {
      baseDiscountUsd = round(baseDiscountUsd + (subtotalUsd * resolved.creator.discountPercent) / 100, 2);
    }
  }

  // Nunca por debajo de un céntimo: el monto debe poder pagarse y verificarse.
  let discountUsd = Math.min(baseDiscountUsd, round(subtotalUsd - 0.01, 4));
  let totalUsd = round(subtotalUsd - discountUsd, 4);
  const rate = config.rate.value;
  const costUsd = round(product.costUsd * quantity, 4);

  const rawProvider = product.provider ?? game.provider ?? (product.fulfillment === 'manual' ? 'manual' : 'centralone');
  const orderProvider = normalizeReadProvider(rawProvider);
  const providerDispatchMode = await resolveDispatchMode(orderProvider);
  const hasCentralOneCall = product.calls.some((call) =>
    isCentralOneProvider(call.provider ?? orderProvider)
  );
  const effectiveFulfillment: 'auto' | 'manual' =
    product.fulfillment === 'manual' || (providerDispatchMode === 'manual' && !hasCentralOneCall)
      ? 'manual'
      : 'auto';

  // --- Preparación del plan y orden ---
  // Los datos que pide Central One (`targetFields`) se congelan en el plan: del
  // call si los trae, si no del producto. El PATCH del panel reemplaza `calls`
  // entero y podía dejarlos fuera; la copia del producto es la que sobrevive.
  const callsToPlan = product.calls.map((call) => {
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
      ? Array.from({ length: quantity }, () => buildCallPlan(callsToPlan))
          .flat()
          .map((call, index) => ({ ...call, index }))
      : [];
  const productIds = product.calls.flatMap((c) =>
    Array.from({ length: Math.max(1, c.quantity * quantity) }, () => c.packageId)
  );

  let playerNickname = input.playerNickname?.trim() || null;
  if (!playerNickname && playerData.playerId) {
    const cacheKey = centralOne.buildCacheKey(game.id, playerData.playerId, playerData.playerId2);
    try {
      const cachedDoc = await playerIdCache().doc(cacheKey).get();
      if (cachedDoc.exists) {
        playerNickname = cachedDoc.data()?.playerName || null;
      }
    } catch {
      // Ignorar fallo de lectura en caché
    }
  }

  const orderRef = orders().doc();
  const orderCode = generateOrderCode();
  const timestamp = now();
  const expiresAt = minutesFromNow(config.checkout.orderExpiryMinutes);

  const buildOrderPayload = (
    split: {
      walletAppliedUsd: number;
      amountDueUsd: number;
      paidWithWallet: boolean;
    },
    pricingOverride?: {
      discountUsd: number;
      totalUsd: number;
      couponCode: string | null;
      couponReservationKeys: string[];
    }
  ): { order: Omit<Order, 'id'>; totalBs: number } => {
    const finalDiscountUsd = pricingOverride ? pricingOverride.discountUsd : discountUsd;
    const finalTotalUsd = pricingOverride ? pricingOverride.totalUsd : totalUsd;
    const finalCouponCode = pricingOverride ? pricingOverride.couponCode : couponCode;
    const finalReservationKeys = pricingOverride
      ? pricingOverride.couponReservationKeys
      : couponReservationKeys;
    const paymentMethod: PaymentMethod = split.paidWithWallet
      ? 'wallet'
      : wantsTransfer
        ? 'transfer'
        : wantsBinancePay
          ? 'binance_pay'
          : 'pagomovil_bdv';

    /** Congela los datos que se le muestran al cliente para este método. */
    const bankSnapshot = () =>
      paymentMethod === 'transfer'
        ? {
            code: config.transfer.code,
            name: config.transfer.name,
            idNumber: config.transfer.idNumber,
            // El Pago Móvil no aplica aquí, pero el campo existe en el modelo.
            phone: '',
            accountNumber: config.transfer.accountNumber,
            accountType: config.transfer.accountType,
          }
        : paymentMethod === 'binance_pay'
          ? { code: '', name: 'Binance Pay', idNumber: '', phone: '', binancePayId: config.binancePay.payId }
          : {
              code: config.bank.code,
              name: config.bank.name,
              idNumber: config.bank.idNumber,
              phone: config.bank.phone,
            };

    const totalBs = usdToBs(split.amountDueUsd, rate, config.pricing.roundToBs);

    const order: Omit<Order, 'id'> = {
      code: orderCode,
      uid: user.uid,
      userId: user.uid,
      canal: 'WEB',
      origen: 'WEB',
      clienteContacto: contactPhone ?? deliveryEmail ?? user.email ?? '',
      juego: game.name,
      paqueteNombre: product.name,
      productIds,
      montoBs: totalBs,
      tasaBcv: rate,
      montoUsd: finalTotalUsd,
      costoProveedorUsd: costUsd,
      gananciaNetaUsd: round(finalTotalUsd - costUsd, 4),
      tipoDespacho: effectiveFulfillment === 'auto' ? 'AUTOMATICO' : 'MANUAL',
      ...(split.paidWithWallet
        ? { estado: effectiveFulfillment === 'auto' ? 'PAGO_VALIDADO' : 'REVISION_MANUAL' }
        : {}),
      subOrdenes: [],
      user: {
        email: user.email,
        displayName: profile.displayName ?? user.displayName,
        photoURL: profile.photoURL ?? user.photoURL,
      },
      gameId: game.id,
      gameName: game.name,
      providerGameId: game.apiGameId,
      // Queda congelado: cambiar de proveedor mañana no altera una compra ya pagada.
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
      playerNickname,
      playerFields: playerData.values,
      pricing: {
        unitUsd,
        quantity,
        subtotalUsd,
        discountUsd: finalDiscountUsd,
        totalUsd: finalTotalUsd,
        walletAppliedUsd: split.walletAppliedUsd,
        amountDueUsd: split.amountDueUsd,
        rate,
        totalBs,
        couponCode: finalCouponCode,
        ...(finalReservationKeys.length > 0 ? { couponReservationKeys: finalReservationKeys } : {}),
        creatorCode: creatorRef?.code ?? null,
        costUsd,
        profitUsd: round(finalTotalUsd - costUsd, 4),
        tierDiscountUsd: Math.min(tierDiscountUsd, finalDiscountUsd),
        tierDirectPercent: tierRates.directPercent,
        tierOtherPercent: tierRates.otherPercent,
      },
      creator: creatorRef,
      contactPhone,
      deliveryEmail,
      emailsSent: [],
      payment: {
        method: paymentMethod,
        reference: null,
        reportedAmountBs: null,
        partials: [],
        paidBs: 0,
        verifiedAt: split.paidWithWallet ? timestamp : null,
        attempts: 0,
        providerResponse: null,
        bankSnapshot: bankSnapshot(),
      },
      dispatch: {
        // El plan se calcula ahora y se guarda en la orden: si el admin edita el
        // producto más tarde, esta orden conserva las llamadas que se cotizaron
        // al comprar. Con cantidad > 1 el plan completo se repite.
        calls: plannedCalls,
        startedAt: null,
        completedAt: null,
        lastError: null,
      },
      whatsappUrl: null,
      // Pagada con saldo: no hay transferencia que verificar, así que entra
      // directamente en la cola de entrega.
      status: split.paidWithWallet ? 'paid' : 'awaiting_payment',
      customerNote: input.customerNote?.slice(0, 300) ?? null,
      adminNote: null,
      meta: { ip: input.ip, userAgent: input.userAgent },
      createdAt: timestamp,
      updatedAt: timestamp,
      expiresAt,
    };

    return { order, totalBs };
  };

  // --- Saldo a favor + creación atómica ---
  // Cuando el cliente solicita aplicar saldo, la lectura del saldo vivo, el
  // débito y la escritura de la orden ocurren dentro de la MISMA transacción de
  // Firestore: así es imposible descontar saldo sin crear la orden o gastar dos
  // veces el mismo dinero en peticiones concurrentes.
  const walletEnabled = config.checkout.walletEnabled !== false;
  let order: Omit<Order, 'id'>;
  let walletAppliedUsd = 0;
  let paidWithWallet = false;
  let totalBs = 0;

  if ((input.useWallet && walletEnabled) || canReserveCouponInTx) {
    const movementId = `order_${orderRef.id}`;
    const txOutcome = await db.runTransaction(async (tx) => {
      const [walletState, couponPlan] = await Promise.all([
        input.useWallet && walletEnabled
          ? usersService.readWalletInTx(tx, user.uid, movementId)
          : Promise.resolve(null),
        canReserveCouponInTx && input.couponCode
          ? couponsService.prepareCouponReservationInTx(tx, {
              code: input.couponCode,
              uid: user.uid,
              subtotalUsd,
              gameId: game.id,
              productId: product.id,
              playerId: playerData.playerId,
              clientPlatform: input.clientPlatform ?? 'web',
              orderId: orderRef.id,
            })
          : Promise.resolve(null),
      ]);

      const nextDiscountUsd = Math.min(
        round(baseDiscountUsd + (couponPlan?.discountUsd ?? 0), 2),
        round(subtotalUsd - 0.01, 4)
      );
      const nextTotalUsd = round(subtotalUsd - nextDiscountUsd, 4);
      const nextCouponCode = couponPlan?.coupon.code ?? couponCode;
      const nextReservationKeys = couponPlan?.reservationKeys ?? [];

      const liveBalance = walletState
        ? walletState.userSnap.exists
          ? ((walletState.userSnap.data()?.walletBalanceUsd as number | undefined) ?? 0)
          : (profile.walletBalanceUsd ?? 0)
        : (profile.walletBalanceUsd ?? 0);

      const split = computeWalletSplit({
        useWallet: Boolean(input.useWallet && walletEnabled),
        walletEnabled,
        walletBalanceUsd: liveBalance,
        totalUsd: nextTotalUsd,
        walletAmountUsd: input.walletAmountUsd,
      });

      const built = buildOrderPayload(split, {
        discountUsd: nextDiscountUsd,
        totalUsd: nextTotalUsd,
        couponCode: nextCouponCode,
        couponReservationKeys: nextReservationKeys,
      });

      if (walletState && split.walletAppliedUsd > 0) {
        usersService.writeWalletInTx(tx, walletState, {
          uid: user.uid,
          deltaUsd: -split.walletAppliedUsd,
          reason: `Pago de la orden ${product.name}`,
          orderId: orderRef.id,
          orderCode,
          movementId,
        });
      }

      if (couponPlan) {
        couponPlan.applyWrites(tx);
      }

      tx.set(orderRef, built.order);

      return {
        order: built.order,
        totalBs: built.totalBs,
        walletAppliedUsd: split.walletAppliedUsd,
        paidWithWallet: split.paidWithWallet,
        discountUsd: nextDiscountUsd,
        totalUsd: nextTotalUsd,
        couponCode: nextCouponCode,
        couponReservationKeys: nextReservationKeys,
      };
    });

    order = txOutcome.order;
    totalBs = txOutcome.totalBs;
    walletAppliedUsd = txOutcome.walletAppliedUsd;
    paidWithWallet = txOutcome.paidWithWallet;
    discountUsd = txOutcome.discountUsd;
    totalUsd = txOutcome.totalUsd;
    couponCode = txOutcome.couponCode;
    couponReservationKeys = txOutcome.couponReservationKeys;
  } else {
    const split = computeWalletSplit({
      useWallet: false,
      walletEnabled,
      walletBalanceUsd: profile.walletBalanceUsd ?? 0,
      totalUsd,
      walletAmountUsd: input.walletAmountUsd,
    });
    const built = buildOrderPayload(split);
    order = built.order;
    totalBs = built.totalBs;
    walletAppliedUsd = split.walletAppliedUsd;
    paidWithWallet = split.paidWithWallet;
    await orderRef.set(order);
  }

  await Promise.all([
    addEvent({
      orderId: orderRef.id,
      type: 'created',
      message: formatCreatedOrderEventMessage(order, {
        paidWithWallet,
        walletAppliedUsd,
      }),
      status: order.status,
      actor: 'customer',
      actorUid: user.uid,
    }),
    usersService.registerCreatedOrder(user.uid),
    stats.trackEvent({ type: 'order_created', order: { id: orderRef.id, ...order } }),
    audit.record({
      action: audit.ACTIONS.ORDER_CREATED,
      actorUid: user.uid,
      actorEmail: user.email,
      targetType: 'order',
      targetId: orderRef.id,
      summary: `Orden ${order.code}: ${describeOrder({ ...order, id: orderRef.id })} para ${order.playerId}.`,
      data: { totalUsd, totalBs, rate, walletAppliedUsd },
      ip: input.ip,
    }),
  ]);

  log.info('Orden creada', { orderId: orderRef.id, code: order.code, totalBs, walletAppliedUsd });

  if (paidWithWallet) {
    await Promise.all([
      catalog.decrementStock(product.id, quantity),
      couponCode
        ? couponsService.consume(couponCode, {
            orderId: orderRef.id,
            reservationKeys: couponReservationKeys,
          })
        : Promise.resolve(),
      sendOrderEmail('payment_verified', orderRef.id),
    ]);

    if (effectiveFulfillment === 'auto') {
      await dispatchService.dispatchOrder(orderRef.id);
    } else {
      await dispatchService.prepareManualOrder(orderRef.id);
    }

    return getOrder(orderRef.id);
  }

  return { id: orderRef.id, ...order };
}

export interface CreateCartOrderItemInput {
  gameId: string;
  productId: string;
  quantity: number;
  playerFields?: Record<string, string>;
  playerId?: string;
  serverId?: string | null;
  playerNickname?: string | null;
  deliveryEmail?: string | null;
  targetEmail?: string | null;
  contactPhone?: string | null;
  manualData?: Record<string, string> | null;
  /** Solo usado desde `botMeta` (server-to-server `/api/bot/*`); jamás desde clientes públicos. */
  unitPriceUsdOverride?: number;
}

export interface CreateCartOrderBotMeta {
  source: string;
  canal: OrderChannel;
  customerSource: 'whatsapp_registered' | 'whatsapp_guest';
  isGuestWhatsapp: boolean;
  customerName?: string | null;
  customerPhone?: string | null;
  customerPhoneNormalized?: string | null;
  whatsappRawJid?: string | null;
  chatJid?: string | null;
  skipEmailVerification?: boolean;
  rateOverride?: number;
  totalBsOverride?: number;
  botPricingBreakdown?: {
    webSubtotalUsd: number;
    webSubtotalBs: number;
    botMarkupUsd: number;
    botMarkupBs: number;
    webExchangeRateBs: number;
  };
}

export interface CreateCartOrderInput {
  items: CreateCartOrderItemInput[];
  couponCode?: string | null;
  clientPlatform?: 'web' | 'app';
  creatorCode?: string | null;
  paymentMethod?: PaymentMethod;
  contactPhone?: string | null;
  deliveryEmail?: string | null;
  targetEmail?: string | null;
  useWallet?: boolean;
  walletAmountUsd?: number;
  customerNote?: string | null;
  ip: string | null;
  userAgent: string | null;
  botMeta?: CreateCartOrderBotMeta;
}

/** Reparte un descuento entero en centavos de forma proporcional (largest-remainder). */
function allocateDiscountCents(
  poolCents: number,
  eligibleIndices: number[],
  remainingCents: number[]
): number[] {
  const allocated = new Array<number>(remainingCents.length).fill(0);
  if (poolCents <= 0 || eligibleIndices.length === 0) return allocated;

  const eligibleTotal = eligibleIndices.reduce((sum, idx) => sum + Math.max(0, remainingCents[idx]), 0);
  if (eligibleTotal <= 0) return allocated;

  const target = Math.min(poolCents, eligibleTotal);
  const shares = eligibleIndices.map((idx) => {
    const cap = Math.max(0, remainingCents[idx]);
    const exact = (target * cap) / eligibleTotal;
    const floor = Math.min(cap, Math.floor(exact));
    return { idx, cap, floor, remainder: exact - Math.floor(exact) };
  });

  let assigned = shares.reduce((sum, s) => sum + s.floor, 0);
  let leftover = target - assigned;
  shares.sort((a, b) => b.remainder - a.remainder || a.idx - b.idx);
  for (let i = 0; i < shares.length && leftover > 0; i += 1) {
    if (shares[i].floor < shares[i].cap) {
      shares[i].floor += 1;
      leftover -= 1;
      assigned += 1;
    }
  }
  for (const s of shares) {
    allocated[s.idx] = s.floor;
  }
  return allocated;
}

function summarizeCartItemsForRoot(items: OrderCartItem[]): {
  gameId: string;
  gameName: string;
  productId: string;
  productName: string;
  productSku: string;
  productAmount: number | null;
  productBonus: number | null;
  playerId: string;
  playerId2: string | null;
  playerNickname: string | null;
  providerGameId: number | string | null;
  provider: string;
  providerFamily: 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia';
  fulfillment: 'auto' | 'manual';
  sameAccount: boolean;
} {
  const uniqueGameIds = [...new Set(items.map((i) => i.gameId))];
  const uniqueGameNames = [...new Set(items.map((i) => i.gameName))];
  const sameGame = uniqueGameIds.length === 1;
  const uniqueAccountKeys = new Set(
    items
      .filter((i) => Boolean(i.playerId || i.deliveryEmail))
      .map(
        (i) =>
          `${i.gameId}::${(i.playerId || '').trim()}::${(i.serverId || '').trim()}::${(i.deliveryEmail || '').trim().toLowerCase()}`
      )
  );
  const sameAccount = sameGame && uniqueAccountKeys.size <= 1;
  const firstWithPlayer = items.find((i) => i.playerId) ?? items[0];

  const labelItem = (item: OrderCartItem) =>
    item.quantity > 1 ? `${item.quantity}× ${item.productName}` : item.productName;
  const productName =
    items.length === 1
      ? items[0].productName
      : items.length === 2
        ? `${labelItem(items[0])} + ${labelItem(items[1])}`
        : `${labelItem(items[0])} + ${labelItem(items[1])} (+${items.length - 2} más)`;

  const gameName = sameGame
    ? items[0].gameName
    : uniqueGameNames.length <= 3
      ? uniqueGameNames.join(' + ')
      : `${uniqueGameNames.slice(0, 3).join(' + ')} (+${uniqueGameNames.length - 3})`;

  // Nunca unido por comas para no confundir la guarda multi-ID en legacy readers.
  const playerLabels = Array.from(
    new Map(
      items
        .filter((i) => Boolean(i.playerId || i.deliveryEmail))
        .map((i) => {
          const val = (i.playerId || i.deliveryEmail || '').trim();
          const srv = (i.serverId || '').trim();
          const target = srv ? `${val} (${srv})` : val;
          const key = `${i.gameId}::${val}::${srv}`;
          return [key, sameGame ? target : `${i.gameName}: ${target}`];
        })
    ).values()
  );

  const autoItems = items.filter((i) => i.fulfillmentType === 'auto');
  const fulfillment: 'auto' | 'manual' = autoItems.length > 0 ? 'auto' : 'manual';
  const uniqueAutoProviders = [...new Set(autoItems.map((i) => i.provider))];
  const provider =
    autoItems.length === 0
      ? 'manual'
      : uniqueAutoProviders.length === 1
        ? uniqueAutoProviders[0]
        : autoItems[0].provider;
  const uniqueFamilies = [...new Set(items.map((i) => i.providerFamily ?? 'topup'))];
  const providerFamily = uniqueFamilies.length === 1 ? uniqueFamilies[0] : 'topup';

  return {
    gameId: sameGame ? items[0].gameId : 'multi',
    gameName,
    productId: items.length === 1 ? items[0].productId : 'cart',
    productName,
    productSku: items.length === 1 ? (items[0].productSku ?? '') : 'CART',
    productAmount: items.length === 1 ? (items[0].productAmount ?? null) : null,
    productBonus: items.length === 1 ? (items[0].productBonus ?? null) : null,
    playerId: sameAccount
      ? (firstWithPlayer?.playerId ?? '')
      : playerLabels.join(' | ').slice(0, 120),
    playerId2: sameAccount ? (firstWithPlayer?.serverId ?? null) : null,
    playerNickname: sameAccount ? (firstWithPlayer?.playerNickname ?? null) : null,
    providerGameId: sameGame ? (items[0].providerGameId ?? null) : null,
    provider,
    providerFamily,
    fulfillment,
    sameAccount,
  };
}

function applyDiscountsToCartItems(
  baseItems: OrderCartItem[],
  params: {
    globalDiscountUsd: number;
    couponDiscountUsd: number;
    eligibleCouponItemIds?: string[] | null;
    perItemLoyaltyCents?: number[];
  }
): {
  items: OrderCartItem[];
  subtotalUsd: number;
  discountUsd: number;
  totalUsd: number;
  costUsd: number;
  profitUsd: number;
  appliedLoyaltyUsd: number;
} {
  const subtotalCents = baseItems.map((i) => Math.max(0, Math.round(i.subtotalUsd * 100)));
  const totalSubtotalCents = subtotalCents.reduce((s, c) => s + c, 0);
  const maxOrderDiscountCents = Math.max(0, totalSubtotalCents - 1);

  const allIndices = baseItems.map((_, idx) => idx);
  const eligibleCouponSet =
    Array.isArray(params.eligibleCouponItemIds) && params.eligibleCouponItemIds.length > 0
      ? new Set(params.eligibleCouponItemIds)
      : null;
  const couponIndices = eligibleCouponSet
    ? baseItems
        .map((item, idx) => (eligibleCouponSet.has(item.itemId) ? idx : -1))
        .filter((idx) => idx >= 0)
    : allIndices;

  const remaining = [...subtotalCents];
  // Descuento de cupón primero (acotado estrictamente a los ítems elegibles).
  const rawCouponCents = Math.min(Math.max(0, Math.round(params.couponDiscountUsd * 100)), maxOrderDiscountCents);
  const couponAlloc = allocateDiscountCents(rawCouponCents, couponIndices, remaining);
  let totalDiscountCents = 0;
  for (let i = 0; i < remaining.length; i += 1) {
    remaining[i] -= couponAlloc[i];
    totalDiscountCents += couponAlloc[i];
  }

  // Descuento de lealtad dual exacto por ítem (juegos directos vs. otros productos).
  const loyaltyAlloc = new Array<number>(baseItems.length).fill(0);
  let appliedLoyaltyCents = 0;
  if (Array.isArray(params.perItemLoyaltyCents)) {
    for (let i = 0; i < baseItems.length; i += 1) {
      const headroom = Math.max(0, maxOrderDiscountCents - totalDiscountCents);
      const wanted = Math.max(0, Math.round(params.perItemLoyaltyCents[i] ?? 0));
      const applied = Math.min(wanted, remaining[i], headroom);
      loyaltyAlloc[i] = applied;
      remaining[i] -= applied;
      totalDiscountCents += applied;
      appliedLoyaltyCents += applied;
    }
  }

  // Descuentos globales (código de creador y compatibilidad) sobre el remanente.
  const headroom = Math.max(0, maxOrderDiscountCents - totalDiscountCents);
  const rawGlobalCents = Math.min(Math.max(0, Math.round(params.globalDiscountUsd * 100)), headroom);
  const globalAlloc = allocateDiscountCents(rawGlobalCents, allIndices, remaining);

  let finalDiscountCents = 0;
  let totalCostCents = 0;
  const items = baseItems.map((item, idx) => {
    const discCents = couponAlloc[idx] + loyaltyAlloc[idx] + globalAlloc[idx];
    const itemTotalCents = Math.max(0, subtotalCents[idx] - discCents);
    const itemCostCents = Math.max(0, Math.round(item.costUsd * 100));
    const discountUsd = round(discCents / 100, 2);
    const totalUsd = round(itemTotalCents / 100, 2);
    const costUsd = round(itemCostCents / 100, 2);
    const profitUsd = round(totalUsd - costUsd, 2);
    finalDiscountCents += discCents;
    totalCostCents += itemCostCents;
    return { ...item, discountUsd, totalUsd, costUsd, profitUsd };
  });

  const subtotalUsd = round(totalSubtotalCents / 100, 2);
  const discountUsd = round(finalDiscountCents / 100, 2);
  const totalUsd = round((totalSubtotalCents - finalDiscountCents) / 100, 2);
  const costUsd = round(totalCostCents / 100, 2);
  const profitUsd = round(totalUsd - costUsd, 2);
  const appliedLoyaltyUsd = round(appliedLoyaltyCents / 100, 2);
  return { items, subtotalUsd, discountUsd, totalUsd, costUsd, profitUsd, appliedLoyaltyUsd };
}

function sanitizeManualData(raw: Record<string, string> | null | undefined): Record<string, string> | null {
  if (!raw || typeof raw !== 'object') return null;
  const entries = Object.entries(raw)
    .map(([k, v]) => [String(k).trim().slice(0, 40), String(v ?? '').trim().slice(0, 300)] as const)
    .filter(([k, v]) => k.length > 0 && v.length > 0)
    .slice(0, 10);
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

export async function createCartOrder(
  user: AuthUser,
  profile: UserProfile,
  input: CreateCartOrderInput
): Promise<Order> {
  if (isBlockedEmailDomain(user.email ?? profile.email)) {
    throw invalidArgument('No se permiten correos de dominios de prueba o desechables.');
  }
  if (!Array.isArray(input.items) || input.items.length < 1) {
    throw invalidArgument('El carrito debe contener al menos un producto.');
  }
  if (input.items.length > MAX_CART_ITEMS) {
    throw invalidArgument(`Puedes agregar hasta ${MAX_CART_ITEMS} líneas por orden.`);
  }

  const config = await getConfig();
  assertStoreNotInMaintenance(config, user);
  usersService.assertNotBanned(profile);
  if (input.botMeta?.skipEmailVerification !== true) {
    await usersService.assertEmailVerified(user, profile);
  }

  // Cargar juegos y productos únicos en paralelo.
  const uniqueGameIds = [...new Set(input.items.map((i) => i.gameId))];
  const uniqueProductIds = [...new Set(input.items.map((i) => i.productId))];
  const [gameList, productList] = await Promise.all([
    Promise.all(uniqueGameIds.map((gid) => catalog.getGame(gid))),
    Promise.all(uniqueProductIds.map((pid) => catalog.getProduct(pid))),
  ]);
  const gameMap = new Map(gameList.map((g) => [g.id, g]));
  const productMap = new Map(productList.map((p) => [p.id, p]));

  const anyUsesCentralOne = productList.some((p) => centralOne.productUsesCentralOne(p));
  let stockMap = anyUsesCentralOne ? await centralOne.getLiveCatalogStockMap() : null;
  const needsFreshStock =
    anyUsesCentralOne &&
    productList.some((p) => {
      if (!centralOne.productUsesCentralOne(p)) return false;
      const avail = centralOne.resolveProductLiveAvailability(p, stockMap);
      return avail.available && avail.stock !== null && avail.stock > 0 && avail.stock <= 5;
    });
  if (needsFreshStock) {
    const freshStockMap = await centralOne.getLiveCatalogStockMap({ forceRefresh: true });
    if (freshStockMap) stockMap = freshStockMap;
  }

  // Acumular cantidades por productId para impedir saltarse stock o límite único dividiendo líneas.
  const totalQtyByProduct = new Map<string, number>();
  for (const rawItem of input.items) {
    const lineQty = Math.trunc(rawItem.quantity ?? 1);
    if (!Number.isInteger(lineQty) || lineQty < 1 || lineQty > MAX_CART_LINE_QUANTITY) {
      throw invalidArgument(`La cantidad por línea debe estar entre 1 y ${MAX_CART_LINE_QUANTITY}.`);
    }
    totalQtyByProduct.set(rawItem.productId, (totalQtyByProduct.get(rawItem.productId) ?? 0) + lineQty);
  }

  const baseItems: OrderCartItem[] = [];
  const plannedCalls: DispatchCallResult[] = [];
  const nicknameCache = new Map<string, string | null>();
  const rootContactPhone = input.contactPhone?.trim() || null;
  const rootDeliveryEmail = (input.deliveryEmail ?? input.targetEmail ?? '').trim();

  for (let i = 0; i < input.items.length; i += 1) {
    const rawItem = input.items[i];
    const lineQty = Math.trunc(rawItem.quantity ?? 1);
    const game = gameMap.get(rawItem.gameId)!;
    const product = productMap.get(rawItem.productId)!;

    if (product.gameId !== game.id) {
      throw invalidArgument(`El producto «${product.name}» no pertenece al juego «${game.name}».`);
    }

    const usesCentralOne = centralOne.productUsesCentralOne(product);
    const availability = usesCentralOne
      ? centralOne.resolveProductLiveAvailability(product, stockMap)
      : { checked: false, available: true, stock: product.stock };
    const effectiveProduct = availability.checked
      ? { ...product, active: availability.available, stock: availability.stock }
      : product;
    const effectiveGame =
      availability.available && catalog.isTemporarilyOutOfStockCentralOneGame(game)
        ? { ...game, active: true, hiddenReason: null }
        : game;

    catalog.assertPurchasable(effectiveProduct, effectiveGame);

    const isManual = effectiveProduct.fulfillment === 'manual';
    if (isManual && !config.features.manualProductsEnabled) {
      throw failedPrecondition('Los productos manuales están desactivados temporalmente.');
    }

    const maxQty = catalog.maxOrderQuantity(effectiveProduct, effectiveGame);
    const totalProductQty = totalQtyByProduct.get(effectiveProduct.id) ?? lineQty;
    if (maxQty !== null && (lineQty > maxQty || totalProductQty > maxQty)) {
      throw invalidArgument(
        maxQty === 1
          ? `El producto «${effectiveProduct.name}» es único/no acumulable y sólo permite 1 unidad por orden.`
          : `Puedes comprar hasta ${maxQty} unidades de «${effectiveProduct.name}» por orden.`
      );
    }

    if (effectiveProduct.stock !== null && effectiveProduct.stock < totalProductQty) {
      throw failedPrecondition(
        effectiveProduct.stock === 1
          ? `Sólo queda 1 unidad de «${effectiveProduct.name}».`
          : `Sólo quedan ${effectiveProduct.stock} unidades de «${effectiveProduct.name}».`
      );
    }

    // Construir campos de jugador respetando `playerFields`, `playerId` y `serverId`.
    const gameFields = catalog.resolvePlayerFields(effectiveGame);
    const primaryFieldKey =
      gameFields.find((f) => f.providerField === 'player_id')?.key ?? gameFields[0]?.key ?? 'playerId';
    const secondaryFieldKey =
      gameFields.find((f) => f.providerField === 'player_id2')?.key ?? null;
    const itemEmailInput = (rawItem.deliveryEmail ?? rawItem.targetEmail ?? rootDeliveryEmail).trim();
    const mergedFields: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawItem.playerFields ?? {})) {
      mergedFields[k] = typeof v === 'string' ? v.trim() : v;
    }
    if (rawItem.playerId && !mergedFields[primaryFieldKey]) {
      mergedFields[primaryFieldKey] = rawItem.playerId.trim();
    }
    if (rawItem.serverId && secondaryFieldKey && !mergedFields[secondaryFieldKey]) {
      mergedFields[secondaryFieldKey] = rawItem.serverId.trim();
    }
    if (itemEmailInput && !mergedFields.deliveryEmail) {
      mergedFields.deliveryEmail = itemEmailInput;
    }

    const productRequiresDeliveryEmail = effectiveProduct.requiresDeliveryEmail === true;
    const productSkipsPlayerData = effectiveProduct.requiresDeliveryEmail === false;
    const playerData = productSkipsPlayerData
      ? { playerId: '', playerId2: null, values: {} }
      : catalog.resolvePlayerData(mergedFields, effectiveGame);

    const deliveryEmail = productRequiresDeliveryEmail
      ? (
          mergedFields.deliveryEmail ??
          mergedFields.targetEmail ??
          playerData.values.deliveryEmail ??
          playerData.values.targetEmail ??
          itemEmailInput
        ).trim() || null
      : null;
    if (
      productRequiresDeliveryEmail &&
      (!deliveryEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(deliveryEmail))
    ) {
      throw invalidArgument(`Ingresa un correo electrónico válido para «${effectiveProduct.name}».`);
    }

    const itemContactPhone =
      isManual && effectiveProduct.manualFlow === 'phone'
        ? (rawItem.contactPhone?.trim() || rootContactPhone)
        : (rawItem.contactPhone?.trim() || null);
    if (isManual && effectiveProduct.manualFlow === 'phone' && !itemContactPhone) {
      throw invalidArgument(
        `Necesitamos tu número de teléfono para entregar «${effectiveProduct.name}».`
      );
    }

    // Carrito multicuenta: cada línea preserva su propio `playerId` / `serverId`
    // aunque comparta `gameId` y `productId` con otra línea de la misma orden.
    let playerNickname = rawItem.playerNickname?.trim() || null;
    if (!playerNickname && playerData.playerId) {
      const cacheKey = centralOne.buildCacheKey(game.id, playerData.playerId, playerData.playerId2);
      if (nicknameCache.has(cacheKey)) {
        playerNickname = nicknameCache.get(cacheKey) ?? null;
      } else {
        try {
          const cachedDoc = await playerIdCache().doc(cacheKey).get();
          playerNickname = cachedDoc.exists ? (cachedDoc.data()?.playerName || null) : null;
        } catch {
          playerNickname = null;
        }
        nicknameCache.set(cacheKey, playerNickname);
      }
    }

    const itemId = `item-${i + 1}`;
    const itemProvider = normalizeReadProvider(
      effectiveProduct.provider ??
        effectiveGame.provider ??
        (isManual ? 'manual' : 'centralone')
    );
    const itemDispatchMode = await resolveDispatchMode(itemProvider);
    const itemHasCentralOneCall = (effectiveProduct.calls ?? []).some((call) =>
      isCentralOneProvider(call.provider ?? itemProvider)
    );
    const effectiveItemIsManual = isManual || (itemDispatchMode === 'manual' && !itemHasCentralOneCall);
    const itemProviderFamily = effectiveGame.providerFamily ?? 'topup';
    const rawUnitCost =
      effectiveProduct.costUsd > 0
        ? effectiveProduct.costUsd
        : (effectiveProduct.calls ?? []).reduce(
            (sum, c) =>
              sum + Math.max(0, Number((c as { costUsd?: number }).costUsd ?? 0)) * Math.max(1, c.quantity),
            0
          );
    const unitPriceUsd =
      input.botMeta &&
      typeof rawItem.unitPriceUsdOverride === 'number' &&
      Number.isFinite(rawItem.unitPriceUsdOverride) &&
      rawItem.unitPriceUsdOverride > 0
        ? round(rawItem.unitPriceUsdOverride, 4)
        : round(effectiveProduct.priceUsd, 4);
    const unitCostUsd = round(rawUnitCost, 4);
    const subtotalUsd = round(unitPriceUsd * lineQty, 2);
    const costUsd = round(unitCostUsd * lineQty, 2);

    const callsToPlan = effectiveItemIsManual
      ? []
      : (effectiveProduct.calls ?? []).map((call) => {
          const callProvider = normalizeReadProvider(call.provider ?? itemProvider);
          const base = {
            ...call,
            provider: callProvider,
            providerGameId: call.providerGameId ?? effectiveGame.apiGameId ?? null,
          };
          if (!isCentralOneProvider(callProvider) || Array.isArray(call.targetFields)) return base;
          return Array.isArray(effectiveProduct.targetFields)
            ? { ...base, targetFields: [...effectiveProduct.targetFields] }
            : base;
        });

    const packageIds = effectiveItemIsManual
      ? []
      : callsToPlan.flatMap((c) =>
          Array.from({ length: Math.max(1, c.quantity) }, () => c.packageId)
        );

    const isDirectGame = tiers.isDirectRechargeGame(effectiveGame, effectiveProduct);
    baseItems.push({
      itemId,
      gameId: effectiveGame.id,
      gameName: effectiveGame.name,
      productId: effectiveProduct.id,
      productName: effectiveProduct.name,
      productSku: effectiveProduct.sku,
      productAmount: effectiveProduct.amount,
      productBonus: effectiveProduct.bonus,
      packageId: packageIds[0] ?? null,
      ...(packageIds.length > 0 ? { packageIds } : {}),
      providerGameId: effectiveGame.apiGameId ?? null,
      providerFamily: itemProviderFamily,
      loyaltyDiscountGroup: isDirectGame ? 'direct_game' : 'other',
      quantity: lineQty,
      unitPriceUsd,
      unitCostUsd,
      subtotalUsd,
      discountUsd: 0,
      totalUsd: subtotalUsd,
      costUsd,
      profitUsd: round(subtotalUsd - costUsd, 2),
      fulfillmentType: effectiveItemIsManual ? 'manual' : 'auto',
      provider: itemProvider,
      manualFlow: effectiveItemIsManual ? (effectiveProduct.manualFlow ?? 'notify') : null,
      playerId: playerData.playerId,
      serverId: playerData.playerId2,
      playerNickname,
      playerFields: playerData.values,
      deliveryEmail,
      contactPhone: itemContactPhone,
      manualData: sanitizeManualData(rawItem.manualData),
      status: effectiveItemIsManual ? 'manual_pending' : 'pending',
      completedAt: null,
    });

    if (!effectiveItemIsManual) {
      const expanded = Array.from({ length: lineQty }, () => buildCallPlan(callsToPlan)).flat();
      const callCount = expanded.length;
      const evenCallCost = callCount > 0 ? round(costUsd / callCount, 4) : 0;
      for (const call of expanded) {
        plannedCalls.push({
          ...call,
          index: plannedCalls.length,
          itemId,
          gameId: effectiveGame.id,
          productId: effectiveProduct.id,
          provider: call.provider ?? itemProvider,
          providerGameId: call.providerGameId ?? effectiveGame.apiGameId ?? null,
          providerFamily: itemProviderFamily,
          playerId: playerData.playerId || null,
          serverId: playerData.playerId2 ?? null,
          playerNickname,
          costUsd: evenCallCost,
        });
      }
    }
  }

  // Verificar cupo de órdenes abiertas y cooldown.
  await expireOwnStaleOrders(user.uid);
  const openOrders = await orders()
    .where('uid', '==', user.uid)
    .where('status', 'in', ['awaiting_payment', 'verifying', 'payment_rejected'])
    .count()
    .get();
  if (openOrders.data().count >= config.checkout.maxOpenOrdersPerUser) {
    throw failedPrecondition(
      `Tienes ${openOrders.data().count} órdenes sin pagar. Complétalas o cancélalas antes de crear otra.`,
      { code: 'too_many_open_orders', openOrders: openOrders.data().count }
    );
  }
  await assertNotInUnpaidCancelCooldown(user);

  const wantsTransfer = input.paymentMethod === 'transfer' && config.transfer.enabled;
  const wantsBinancePay = input.paymentMethod === 'binance_pay' && config.binancePay.enabled;
  if (input.paymentMethod === 'transfer' && !config.transfer.enabled) {
    throw failedPrecondition('La transferencia bancaria no está disponible ahora mismo.');
  }
  if (input.paymentMethod === 'binance_pay' && !config.binancePay.enabled) {
    throw failedPrecondition('Binance Pay no está disponible ahora mismo.');
  }

  const rawSubtotalUsd = round(baseItems.reduce((s, item) => s + item.subtotalUsd, 0), 2);
  const tierRates = await usersService.tierDiscountRates(profile.tier);
  const perItemLoyaltyCents = baseItems.map((item) => {
    const pct =
      item.loyaltyDiscountGroup === 'other' ? tierRates.otherPercent : tierRates.directPercent;
    item.loyaltyDiscountPercent = pct;
    return pct > 0 ? Math.round((Math.round(item.subtotalUsd * 100) * pct) / 100) : 0;
  });

  let baseDiscountUsd = 0;
  let creatorRef: OrderCreatorRef | null = null;
  if (input.creatorCode && config.features.creatorsEnabled) {
    const resolved = await creatorsService.resolveForPurchase(input.creatorCode, user.uid);
    creatorRef = resolved.ref;
    if (resolved.creator.discountPercent > 0) {
      baseDiscountUsd = round((rawSubtotalUsd * resolved.creator.discountPercent) / 100, 2);
    }
  }

  const couponLineItems = baseItems.map((item) => ({
    itemId: item.itemId,
    gameId: item.gameId,
    productId: item.productId,
    subtotalUsd: item.subtotalUsd,
    playerId: item.playerId || null,
  }));

  let couponCode: string | null = null;
  let couponDiscountUsd = 0;
  let eligibleCouponItemIds: string[] | null = null;
  let couponReservationKeys: string[] = [];
  const wantsCoupon = Boolean(input.couponCode && config.features.couponsEnabled);
  const canReserveCouponInTx =
    wantsCoupon && typeof couponsService.prepareCouponReservationInTx === 'function';

  if (wantsCoupon && !canReserveCouponInTx && input.couponCode) {
    const evaluation = await couponsService.evaluate({
      code: input.couponCode,
      uid: user.uid,
      subtotalUsd: rawSubtotalUsd,
      gameId: baseItems[0].gameId,
      productId: baseItems[0].productId,
      playerId: baseItems[0].playerId || null,
      clientPlatform: input.clientPlatform ?? 'web',
      items: couponLineItems,
    });
    couponCode = evaluation.coupon.code;
    couponDiscountUsd = evaluation.discountUsd;
    eligibleCouponItemIds = evaluation.eligibleItemIds ?? null;
  }

  const rate = config.rate.value;
  const orderRef = orders().doc();
  const orderCode = generateOrderCode();
  const timestamp = now();
  const expiresAt = minutesFromNow(config.checkout.orderExpiryMinutes);
  const totalUnits = baseItems.reduce((sum, item) => sum + item.quantity, 0);
  const productIds = plannedCalls.map((c) => c.packageId);
  const firstPhone = baseItems.find((i) => i.contactPhone)?.contactPhone ?? rootContactPhone;
  const firstEmail = baseItems.find((i) => i.deliveryEmail)?.deliveryEmail ?? (rootDeliveryEmail || null);

  const buildCartOrderPayload = (
    pricingData: ReturnType<typeof applyDiscountsToCartItems>,
    split: { walletAppliedUsd: number; amountDueUsd: number; paidWithWallet: boolean },
    metaCoupon: { code: string | null; reservationKeys: string[] }
  ): { order: Omit<Order, 'id'>; totalBs: number } => {
    const rootSummary = summarizeCartItemsForRoot(pricingData.items);
    const paymentMethod: PaymentMethod = split.paidWithWallet
      ? 'wallet'
      : wantsTransfer
        ? 'transfer'
        : wantsBinancePay
          ? 'binance_pay'
          : 'pagomovil_bdv';
    const bankSnapshot =
      paymentMethod === 'transfer'
        ? {
            code: config.transfer.code,
            name: config.transfer.name,
            idNumber: config.transfer.idNumber,
            phone: '',
            accountNumber: config.transfer.accountNumber,
            accountType: config.transfer.accountType,
          }
        : paymentMethod === 'binance_pay'
          ? { code: '', name: 'Binance Pay', idNumber: '', phone: '', binancePayId: config.binancePay.payId }
          : {
              code: config.bank.code,
              name: config.bank.name,
              idNumber: config.bank.idNumber,
              phone: config.bank.phone,
            };
    const effectiveRate =
      input.botMeta &&
      typeof input.botMeta.rateOverride === 'number' &&
      Number.isFinite(input.botMeta.rateOverride) &&
      input.botMeta.rateOverride > 0
        ? input.botMeta.rateOverride
        : rate;
    const totalBs =
      input.botMeta &&
      typeof input.botMeta.totalBsOverride === 'number' &&
      Number.isFinite(input.botMeta.totalBsOverride) &&
      input.botMeta.totalBsOverride > 0
        ? round(input.botMeta.totalBsOverride, 2)
        : usdToBs(split.amountDueUsd, effectiveRate, config.pricing.roundToBs);
    const hasAuto = rootSummary.fulfillment === 'auto';

    const order: Omit<Order, 'id'> = {
      isCartOrder: true,
      items: pricingData.items,
      code: orderCode,
      uid: user.uid,
      userId: user.uid,
      canal: input.botMeta?.canal ?? 'WEB',
      origen: input.botMeta?.canal ?? 'WEB',
      ...(input.botMeta
        ? {
            source: input.botMeta.source,
            customerSource: input.botMeta.customerSource,
            isGuestWhatsapp: input.botMeta.isGuestWhatsapp,
            ...(input.botMeta.customerName !== undefined
              ? { customerName: input.botMeta.customerName }
              : {}),
            ...(input.botMeta.customerPhone !== undefined
              ? { customerPhone: input.botMeta.customerPhone }
              : {}),
            ...(input.botMeta.customerPhoneNormalized !== undefined
              ? { customerPhoneNormalized: input.botMeta.customerPhoneNormalized }
              : {}),
            ...(input.botMeta.whatsappRawJid !== undefined
              ? { whatsappRawJid: input.botMeta.whatsappRawJid }
              : {}),
            ...(input.botMeta.chatJid !== undefined
              ? { chatJid: input.botMeta.chatJid }
              : {}),
          }
        : {}),
      clienteContacto:
        input.botMeta?.customerPhoneNormalized ?? firstPhone ?? firstEmail ?? user.email ?? '',
      juego: rootSummary.gameName,
      paqueteNombre: rootSummary.productName,
      productIds,
      montoBs: totalBs,
      tasaBcv: effectiveRate,
      montoUsd: pricingData.totalUsd,
      costoProveedorUsd: pricingData.costUsd,
      gananciaNetaUsd: pricingData.profitUsd,
      tipoDespacho: hasAuto ? 'AUTOMATICO' : 'MANUAL',
      ...(split.paidWithWallet
        ? { estado: hasAuto ? 'PAGO_VALIDADO' : 'REVISION_MANUAL' }
        : {}),
      subOrdenes: [],
      user: {
        email: user.email,
        displayName: profile.displayName ?? user.displayName,
        photoURL: profile.photoURL ?? user.photoURL,
      },
      gameId: rootSummary.gameId,
      gameName: rootSummary.gameName,
      providerGameId: rootSummary.providerGameId,
      provider: rootSummary.provider,
      providerFamily: rootSummary.providerFamily,
      productId: rootSummary.productId,
      productName: rootSummary.productName,
      productSku: rootSummary.productSku,
      productAmount: rootSummary.productAmount,
      productBonus: rootSummary.productBonus,
      fulfillment: rootSummary.fulfillment,
      playerId: rootSummary.playerId,
      playerId2: rootSummary.playerId2,
      playerNickname: rootSummary.playerNickname,
      playerFields: rootSummary.sameAccount ? (pricingData.items[0].playerFields ?? {}) : {},
      pricing: {
        unitUsd: pricingData.subtotalUsd,
        quantity: totalUnits,
        subtotalUsd: pricingData.subtotalUsd,
        discountUsd: pricingData.discountUsd,
        totalUsd: pricingData.totalUsd,
        walletAppliedUsd: split.walletAppliedUsd,
        amountDueUsd: split.amountDueUsd,
        rate: effectiveRate,
        totalBs,
        ...(input.botMeta?.botPricingBreakdown
          ? {
              webSubtotalUsd: input.botMeta.botPricingBreakdown.webSubtotalUsd,
              webSubtotalBs: input.botMeta.botPricingBreakdown.webSubtotalBs,
              botMarkupUsd: input.botMeta.botPricingBreakdown.botMarkupUsd,
              botMarkupBs: input.botMeta.botPricingBreakdown.botMarkupBs,
              webExchangeRateBs: input.botMeta.botPricingBreakdown.webExchangeRateBs,
            }
          : {}),
        couponCode: metaCoupon.code,
        ...(metaCoupon.reservationKeys.length > 0
          ? { couponReservationKeys: metaCoupon.reservationKeys }
          : {}),
        creatorCode: creatorRef?.code ?? null,
        costUsd: pricingData.costUsd,
        profitUsd: pricingData.profitUsd,
        tierDiscountUsd: pricingData.appliedLoyaltyUsd,
        tierDirectPercent: tierRates.directPercent,
        tierOtherPercent: tierRates.otherPercent,
      },
      creator: creatorRef,
      contactPhone: firstPhone,
      deliveryEmail: firstEmail,
      emailsSent: [],
      payment: {
        method: paymentMethod,
        reference: null,
        reportedAmountBs: null,
        partials: [],
        paidBs: 0,
        verifiedAt: split.paidWithWallet ? timestamp : null,
        attempts: 0,
        providerResponse: null,
        bankSnapshot,
      },
      dispatch: {
        calls: plannedCalls,
        startedAt: null,
        completedAt: null,
        lastError: null,
      },
      whatsappUrl: null,
      status: split.paidWithWallet ? 'paid' : 'awaiting_payment',
      customerNote: input.customerNote?.slice(0, 300) ?? null,
      adminNote: null,
      meta: { ip: input.ip, userAgent: input.userAgent },
      createdAt: timestamp,
      updatedAt: timestamp,
      expiresAt,
    };

    return { order, totalBs };
  };

  const walletEnabled = config.checkout.walletEnabled !== false;
  let order: Omit<Order, 'id'>;
  let walletAppliedUsd = 0;
  let paidWithWallet = false;
  let totalBs = 0;
  let finalTotalUsd = 0;

  if ((input.useWallet && walletEnabled) || canReserveCouponInTx) {
    const movementId = `order_${orderRef.id}`;
    const txOutcome = await db.runTransaction(async (tx) => {
      const [walletState, couponPlan] = await Promise.all([
        input.useWallet && walletEnabled
          ? usersService.readWalletInTx(tx, user.uid, movementId)
          : Promise.resolve(null),
        canReserveCouponInTx && input.couponCode
          ? couponsService.prepareCouponReservationInTx(tx, {
              code: input.couponCode,
              uid: user.uid,
              subtotalUsd: rawSubtotalUsd,
              gameId: baseItems[0].gameId,
              productId: baseItems[0].productId,
              playerId: baseItems[0].playerId || null,
              clientPlatform: input.clientPlatform ?? 'web',
              orderId: orderRef.id,
              items: couponLineItems,
            })
          : Promise.resolve(null),
      ]);

      const pricingData = applyDiscountsToCartItems(baseItems, {
        globalDiscountUsd: baseDiscountUsd,
        couponDiscountUsd: couponPlan?.discountUsd ?? couponDiscountUsd,
        eligibleCouponItemIds: couponPlan?.eligibleItemIds ?? eligibleCouponItemIds,
        perItemLoyaltyCents,
      });

      const liveBalance = walletState
        ? walletState.userSnap.exists
          ? ((walletState.userSnap.data()?.walletBalanceUsd as number | undefined) ?? 0)
          : (profile.walletBalanceUsd ?? 0)
        : (profile.walletBalanceUsd ?? 0);

      const split = computeWalletSplit({
        useWallet: Boolean(input.useWallet && walletEnabled),
        walletEnabled,
        walletBalanceUsd: liveBalance,
        totalUsd: pricingData.totalUsd,
        walletAmountUsd: input.walletAmountUsd,
      });

      const nextCouponCode = couponPlan?.coupon.code ?? couponCode;
      const nextReservationKeys = couponPlan?.reservationKeys ?? [];
      const built = buildCartOrderPayload(pricingData, split, {
        code: nextCouponCode,
        reservationKeys: nextReservationKeys,
      });

      if (walletState && split.walletAppliedUsd > 0) {
        usersService.writeWalletInTx(tx, walletState, {
          uid: user.uid,
          deltaUsd: -split.walletAppliedUsd,
          reason: `Pago de la orden ${built.order.productName}`,
          orderId: orderRef.id,
          orderCode,
          movementId,
        });
      }

      if (couponPlan) {
        couponPlan.applyWrites(tx);
      }

      tx.set(orderRef, built.order);

      return {
        order: built.order,
        totalBs: built.totalBs,
        walletAppliedUsd: split.walletAppliedUsd,
        paidWithWallet: split.paidWithWallet,
        totalUsd: pricingData.totalUsd,
        couponCode: nextCouponCode,
        couponReservationKeys: nextReservationKeys,
      };
    });

    order = txOutcome.order;
    totalBs = txOutcome.totalBs;
    walletAppliedUsd = txOutcome.walletAppliedUsd;
    paidWithWallet = txOutcome.paidWithWallet;
    finalTotalUsd = txOutcome.totalUsd;
    couponCode = txOutcome.couponCode;
    couponReservationKeys = txOutcome.couponReservationKeys;
  } else {
    const pricingData = applyDiscountsToCartItems(baseItems, {
      globalDiscountUsd: baseDiscountUsd,
      couponDiscountUsd,
      eligibleCouponItemIds,
      perItemLoyaltyCents,
    });
    const split = computeWalletSplit({
      useWallet: false,
      walletEnabled,
      walletBalanceUsd: profile.walletBalanceUsd ?? 0,
      totalUsd: pricingData.totalUsd,
      walletAmountUsd: input.walletAmountUsd,
    });
    const built = buildCartOrderPayload(pricingData, split, {
      code: couponCode,
      reservationKeys: couponReservationKeys,
    });
    order = built.order;
    totalBs = built.totalBs;
    walletAppliedUsd = split.walletAppliedUsd;
    paidWithWallet = split.paidWithWallet;
    finalTotalUsd = pricingData.totalUsd;
    await orderRef.set(order);
  }

  const fullOrder: Order = { id: orderRef.id, ...order };
  await Promise.all([
    addEvent({
      orderId: orderRef.id,
      type: 'created',
      message: formatCreatedOrderEventMessage(order, {
        prefix:
          walletAppliedUsd > 0 && !paidWithWallet
            ? 'Orden de carrito creada'
            : `Orden de carrito creada (${order.items!.length} ítem(s))`,
        paidWithWallet,
        walletAppliedUsd,
        walletPaidLabel: 'pagada con saldo a favor',
      }),
      status: order.status,
      actor: 'customer',
      actorUid: user.uid,
    }),
    usersService.registerCreatedOrder(user.uid),
    stats.trackEvent({ type: 'order_created', order: fullOrder }),
    userCartsService.deleteUserCart(user.uid).catch(() => undefined),
    audit.record({
      action: audit.ACTIONS.ORDER_CREATED,
      actorUid: user.uid,
      actorEmail: user.email,
      targetType: 'order',
      targetId: orderRef.id,
      summary: `Orden carrito ${order.code}: ${describeOrder(fullOrder)} (${order.items!.length} ítem(s)).`,
      data: { totalUsd: finalTotalUsd, totalBs, rate, walletAppliedUsd, itemCount: order.items!.length },
      ip: input.ip,
    }),
  ]);

  if (paidWithWallet) {
    await Promise.all([
      decrementOrderStock(fullOrder),
      couponCode
        ? couponsService.consume(couponCode, {
            orderId: orderRef.id,
            reservationKeys: couponReservationKeys,
          })
        : Promise.resolve(),
      sendOrderEmail('payment_verified', orderRef.id),
    ]);

    if (hasAutoItems(fullOrder)) {
      await dispatchService.dispatchOrder(orderRef.id);
    } else {
      await dispatchService.prepareManualOrder(orderRef.id);
    }

    return getOrder(orderRef.id);
  }

  return fullOrder;
}

export async function createWalletTopupOrder(
  user: AuthUser,
  profile: UserProfile,
  input: {
    amountUsd: number;
    paymentMethod: PaymentMethod;
    ip: string | null;
    userAgent: string | null;
  }
): Promise<Order> {
  if (isBlockedEmailDomain(user.email ?? profile.email)) {
    throw invalidArgument('No se permiten correos de dominios de prueba o desechables.');
  }

  usersService.assertNotBanned(profile);
  await usersService.assertEmailVerified(user, profile);
  const config = await getConfig();
  assertStoreNotInMaintenance(config, user);

  await expireOwnStaleOrders(user.uid);

  const openOrders = await orders()
    .where('uid', '==', user.uid)
    .where('status', 'in', ['awaiting_payment', 'verifying', 'payment_rejected'])
    .count()
    .get();

  if (openOrders.data().count >= config.checkout.maxOpenOrdersPerUser) {
    throw failedPrecondition(
      `Tienes ${openOrders.data().count} órdenes sin pagar. Complétalas o cancélalas antes de recargar saldo.`,
      { code: 'too_many_open_orders', openOrders: openOrders.data().count }
    );
  }

  await assertNotInUnpaidCancelCooldown(user);

  const wantsTransfer = input.paymentMethod === 'transfer' && config.transfer.enabled;
  const wantsBinancePay = input.paymentMethod === 'binance_pay' && config.binancePay.enabled;
  if (input.paymentMethod === 'transfer' && !config.transfer.enabled) {
    throw failedPrecondition('La transferencia bancaria no está disponible ahora mismo.');
  }
  if (input.paymentMethod === 'binance_pay' && !config.binancePay.enabled) {
    throw failedPrecondition('Binance Pay no está disponible ahora mismo.');
  }

  const paymentMethod: PaymentMethod = wantsTransfer
    ? 'transfer'
    : wantsBinancePay
      ? 'binance_pay'
      : 'pagomovil_bdv';

  const bankSnapshot =
    paymentMethod === 'transfer'
      ? {
          code: config.transfer.code,
          name: config.transfer.name,
          idNumber: config.transfer.idNumber,
          phone: '',
          accountNumber: config.transfer.accountNumber,
          accountType: config.transfer.accountType,
        }
      : paymentMethod === 'binance_pay'
        ? { code: '', name: 'Binance Pay', idNumber: '', phone: '', binancePayId: config.binancePay.payId }
        : {
            code: config.bank.code,
            name: config.bank.name,
            idNumber: config.bank.idNumber,
            phone: config.bank.phone,
          };

  const rate = config.rate.value;
  const totalBs = usdToBs(input.amountUsd, rate, config.pricing.roundToBs);

  const orderRef = orders().doc();
  const timestamp = now();
  const code = generateOrderCode();


  const order: Omit<Order, 'id'> = {
    code,
    uid: user.uid,
    user: {
      email: user.email ?? null,
      displayName: user.displayName ?? null,
      photoURL: profile.photoURL ?? null,
    },
    gameId: 'wallet',
    gameName: 'Cartera Refill',
    providerGameId: null,
    productId: 'topup',
    productName: `Recarga de saldo ($${input.amountUsd.toFixed(2)})`,
    productSku: 'topup',
    productAmount: input.amountUsd,
    productBonus: 0,
    fulfillment: 'manual', // Prevent auto dispatch
    playerId: user.uid,
    playerId2: null,
    playerFields: { uid: user.uid },
    pricing: {
      unitUsd: input.amountUsd,
      quantity: 1,
      subtotalUsd: input.amountUsd,
      discountUsd: 0,
      totalUsd: input.amountUsd,
      walletAppliedUsd: 0,
      amountDueUsd: input.amountUsd,
      rate,
      totalBs,
      couponCode: null,
      creatorCode: null,
      costUsd: 0,
      profitUsd: 0,
    },
    creator: null,
    contactPhone: profile.phone ?? null,
    emailsSent: [],
    payment: {
      method: paymentMethod,
      reference: null,
      reportedAmountBs: null,
      partials: [],
      paidBs: 0,
      verifiedAt: null,
      attempts: 0,
      providerResponse: null,
      bankSnapshot,
    },
    dispatch: {
      calls: [],
      startedAt: null,
      completedAt: null,
      lastError: null,
    },
    whatsappUrl: null,
    status: 'awaiting_payment',
    customerNote: null,
    adminNote: null,
    meta: { ip: input.ip, userAgent: input.userAgent },
    createdAt: timestamp,
    updatedAt: timestamp,
    expiresAt: minutesFromNow(config.checkout.orderExpiryMinutes),
  };

  await orderRef.set(order);

  await Promise.all([
    addEvent({
      orderId: orderRef.id,
      type: 'created',
      message: formatCreatedOrderEventMessage(order, {
        prefix: 'Orden de recarga de saldo creada',
        paidWithWallet: false,
        walletAppliedUsd: 0,
      }),
      status: order.status,
      actor: 'customer',
      actorUid: user.uid,
    }),
    usersService.registerCreatedOrder(user.uid),
    stats.trackEvent({ type: 'order_created', order: { id: orderRef.id, ...order } }),
  ]);

  log.info('Orden de recarga creada', { orderId: orderRef.id, code: order.code, totalBs });

  return { id: orderRef.id, ...order };
}

export interface CreateSteamGiftOrderInput {
  appId: number;
  steamFriendCode: string;
  whatsapp: string;
  regionConfirmed: boolean;
  paymentMethod?: PaymentMethod;
  ip: string | null;
  userAgent: string | null;
}

/**
 * Crea una orden `steam_gift` reutilizando el flujo estándar de Pago Móvil.
 *
 * Protecciones clave:
 *  - Nunca confía en precios enviados por el cliente: vuelve a consultar
 *    `appdetails?appids={appId}&cc=VE` sin caché.
 *  - Valida `enabled`, rango de precio y cupo diario (`America/Caracas`) dentro
 *    de una transacción de Firestore antes de escribir la orden.
 *  - Fija vencimiento en 20 minutos para el Pago Móvil.
 */
export async function createSteamGiftOrder(
  user: AuthUser,
  profile: UserProfile,
  input: CreateSteamGiftOrderInput
): Promise<Order> {
  if (isBlockedEmailDomain(user.email ?? profile.email)) {
    throw invalidArgument('No se permiten correos de dominios de prueba o desechables.');
  }

  if (input.regionConfirmed !== true) {
    throw invalidArgument(
      'Debes confirmar que tu cuenta de Steam es región Venezuela (USD-LATAM).'
    );
  }

  const steamFriendCode = String(input.steamFriendCode ?? '').trim();
  if (!/^\d{4,15}$/.test(steamFriendCode)) {
    throw invalidArgument('El Código de Amigo de Steam debe tener solo dígitos (4 a 15).');
  }

  const contactPhone = String(input.whatsapp ?? '').trim();
  if (!/^[\d+\s()-]{7,20}$/.test(contactPhone)) {
    throw invalidArgument('Ingresa un número de WhatsApp válido.');
  }

  const config = await getConfig();
  assertStoreNotInMaintenance(config, user);
  usersService.assertNotBanned(profile);
  await usersService.assertEmailVerified(user, profile);

  await expireOwnStaleOrders(user.uid);

  const openOrders = await orders()
    .where('uid', '==', user.uid)
    .where('status', 'in', ['awaiting_payment', 'verifying', 'payment_rejected'])
    .count()
    .get();

  if (openOrders.data().count >= config.checkout.maxOpenOrdersPerUser) {
    throw failedPrecondition(
      `Tienes ${openOrders.data().count} órdenes sin pagar. Complétalas o cancélalas antes de crear otra.`,
      { code: 'too_many_open_orders', openOrders: openOrders.data().count }
    );
  }

  await assertNotInUnpaidCancelCooldown(user);

  // Re-consulta fresca a Steam (nunca usa caché ni valores del frontend).
  const details = await steamGifter.fetchSteamAppDetails(input.appId, { bypassCache: true });
  if (details.isFree) {
    throw failedPrecondition('Este juego es gratuito (Free-to-Play) en Steam.');
  }
  if (details.steamPriceUsd === null || details.steamPriceUsd <= 0) {
    throw failedPrecondition(
      'Este juego no tiene precio disponible para compra directa en Steam Venezuela.'
    );
  }

  const wantsTransfer = input.paymentMethod === 'transfer' && config.transfer.enabled;
  const wantsBinancePay = input.paymentMethod === 'binance_pay' && config.binancePay.enabled;
  if (input.paymentMethod === 'transfer' && !config.transfer.enabled) {
    throw failedPrecondition('La transferencia bancaria no está disponible ahora mismo.');
  }
  if (input.paymentMethod === 'binance_pay' && !config.binancePay.enabled) {
    throw failedPrecondition('Binance Pay no está disponible ahora mismo.');
  }

  const paymentMethod: PaymentMethod = wantsTransfer
    ? 'transfer'
    : wantsBinancePay
      ? 'binance_pay'
      : 'pagomovil_bdv';

  const bankSnapshot =
    paymentMethod === 'transfer'
      ? {
          code: config.transfer.code,
          name: config.transfer.name,
          idNumber: config.transfer.idNumber,
          phone: '',
          accountNumber: config.transfer.accountNumber,
          accountType: config.transfer.accountType,
        }
      : paymentMethod === 'binance_pay'
        ? { code: '', name: 'Binance Pay', idNumber: '', phone: '', binancePayId: config.binancePay.payId }
        : {
            code: config.bank.code,
            name: config.bank.name,
            idNumber: config.bank.idNumber,
            phone: config.bank.phone,
          };

  const quotaDate = todayCaracasKey();
  const rate = config.rate.value;
  const roundToBs = config.pricing.roundToBs;
  const orderRef = orders().doc();
  const code = generateOrderCode();
  const timestamp = now();
  const expiresAt = minutesFromNow(steamGifter.STEAM_GIFT_ORDER_EXPIRY_MINUTES);

  const createdOrder = await db.runTransaction(async (tx) => {
    const [cfgSnap, quotaSnap] = await Promise.all([
      tx.get(steamGifterConfigDoc()),
      tx.get(orders().where('quotaDate', '==', quotaDate)),
    ]);

    const steamCfg = await steamGifter.readSteamGifterConfigFromSnap(cfgSnap);
    if (!steamCfg.enabled) {
      throw failedPrecondition(
        'El servicio de Regalos Directos de Steam está pausado temporalmente. Puedes usar una Steam Wallet Gift Card.',
        { code: 'steam_gifter_disabled' }
      );
    }

    if (details.steamPriceUsd! < steamCfg.minGamePriceUsd) {
      throw failedPrecondition(
        `El precio mínimo para regalo directo es $${steamCfg.minGamePriceUsd.toFixed(2)} USD.`,
        { code: 'steam_price_out_of_range' }
      );
    }

    if (details.steamPriceUsd! > steamCfg.maxGamePriceUsd) {
      throw failedPrecondition(
        `Este juego supera el máximo de $${steamCfg.maxGamePriceUsd.toFixed(2)} USD para regalo directo. Puedes comprarlo con Steam Wallet Gift Card.`,
        { code: 'steam_price_out_of_range' }
      );
    }

    const { remainingQuota } = steamGifter.countSteamQuotaDocs(
      quotaSnap.docs,
      steamCfg.dailyQuota
    );
    if (remainingQuota <= 0) {
      throw failedPrecondition(
        'Ya se agotaron los cupos de regalos directos por hoy. Vuelve mañana a las 00:00 VET o compra una Steam Wallet Gift Card instantánea.',
        { code: 'steam_quota_exhausted' }
      );
    }

    const priceUsd = steamGifter.calculateSteamGiftPriceUsd(details.steamPriceUsd!, steamCfg);
    const totalBs = usdToBs(priceUsd, rate, roundToBs);
    const costUsd = details.steamPriceUsd!;
    const profitUsd = round(priceUsd - costUsd, 4);

    const order: Omit<Order, 'id'> = {
      code,
      uid: user.uid,
      userId: user.uid,
      canal: 'WEB',
      origen: 'WEB',
      clienteContacto: contactPhone,
      juego: steamGifter.STEAM_GIFT_GAME_NAME,
      paqueteNombre: details.name,
      productIds: [details.appId],
      montoBs: totalBs,
      tasaBcv: rate,
      montoUsd: priceUsd,
      costoProveedorUsd: costUsd,
      gananciaNetaUsd: profitUsd,
      tipoDespacho: 'MANUAL',
      subOrdenes: [],
      user: {
        email: user.email,
        displayName: profile.displayName ?? user.displayName,
        photoURL: profile.photoURL ?? user.photoURL,
      },
      gameId: steamGifter.STEAM_GIFT_GAME_ID,
      gameName: steamGifter.STEAM_GIFT_GAME_NAME,
      providerGameId: details.appId,
      provider: 'manual',
      providerFamily: 'game_key',
      productId: `steam-app-${details.appId}`,
      productName: details.name,
      productSku: `STEAM-${details.appId}`,
      productAmount: 1,
      productBonus: 0,
      fulfillment: 'manual',
      playerId: steamFriendCode,
      playerId2: null,
      playerNickname: null,
      playerFields: {
        steamFriendCode,
        steamAppId: String(details.appId),
      },
      pricing: {
        unitUsd: priceUsd,
        quantity: 1,
        subtotalUsd: priceUsd,
        discountUsd: 0,
        totalUsd: priceUsd,
        walletAppliedUsd: 0,
        amountDueUsd: priceUsd,
        rate,
        totalBs,
        couponCode: null,
        creatorCode: null,
        costUsd,
        profitUsd,
      },
      creator: null,
      contactPhone,
      emailsSent: [],
      payment: {
        method: paymentMethod,
        reference: null,
        reportedAmountBs: null,
        partials: [],
        paidBs: 0,
        verifiedAt: null,
        attempts: 0,
        providerResponse: null,
        bankSnapshot,
      },
      dispatch: {
        calls: [],
        startedAt: null,
        completedAt: null,
        lastError: null,
      },
      whatsappUrl: null,
      status: 'awaiting_payment',
      customerNote: `Regalo Steam (AppID ${details.appId}) — Código de Amigo: ${steamFriendCode}`,
      adminNote: null,
      meta: { ip: input.ip, userAgent: input.userAgent },
      orderType: 'steam_gift',
      steamAppId: details.appId,
      steamGameName: details.name,
      steamPriceUsd: details.steamPriceUsd!,
      steamFriendCode,
      steamHeaderImage: details.image,
      steamRegionConfirmed: true,
      quotaDate,
      createdAt: timestamp,
      updatedAt: timestamp,
      expiresAt,
    };

    tx.set(orderRef, order);
    return { id: orderRef.id, ...order } as Order;
  });

  await Promise.all([
    addEvent({
      orderId: createdOrder.id,
      type: 'created',
      message: formatCreatedOrderEventMessage(createdOrder, {
        prefix: `Orden de regalo Steam creada (${details.name})`,
        paidWithWallet: false,
        walletAppliedUsd: 0,
      }),
      status: createdOrder.status,
      actor: 'customer',
      actorUid: user.uid,
    }),
    usersService.registerCreatedOrder(user.uid),
    stats.trackEvent({ type: 'order_created', order: createdOrder }),
  ]);

  log.info('Orden steam_gift creada', {
    orderId: createdOrder.id,
    code: createdOrder.code,
    appId: details.appId,
    steamPriceUsd: details.steamPriceUsd,
    priceUsd: createdOrder.pricing.totalUsd,
    totalBs: createdOrder.pricing.totalBs,
    quotaDate,
  });

  return createdOrder;
}

// ---------------------------------------------------------------------------
// Verificación de pago
// ---------------------------------------------------------------------------

type VerificationClaim =
  | { kind: 'claimed' }
  | { kind: 'in_progress' | 'already_paid'; order: Order }
  | { kind: 'conflict'; conflictOrderCode: string; sameOrder: boolean };

/**
 * Reserva la orden y la referencia en una sola transacción. Dos peticiones de
 * la misma orden nunca deben consultar a Pabilo a la vez: la segunda recibiría
 * is_new=false aunque la primera acabara de verificar el pago correctamente.
 */
async function claimPaymentVerification(
  reference: string,
  order: Order,
  expiresAt: Order['expiresAt'],
  maxAttempts: number
): Promise<VerificationClaim> {
  const orderRef = orders().doc(order.id);
  const variants = buildReferenceLookupVariants(
    reference,
    order.payment.method === 'binance_pay'
  );
  // La reserva canónica es siempre la variante sin ceros; las demás sólo se
  // consultan para no reutilizar una referencia escrita de otra forma.
  const cleanRef = variants[0] ?? reference;
  const lockRefs = variants.map((variant) => paymentRefs().doc(variant));

  return db.runTransaction(async (tx) => {
    const [orderSnap, ...lockSnaps] = await Promise.all([
      tx.get(orderRef),
      ...lockRefs.map((lockRef) => tx.get(lockRef)),
    ]);
    if (!orderSnap.exists) throw notFound('Orden no encontrada.');
    const current = { id: orderSnap.id, ...orderSnap.data() } as Order;
    if (current.uid !== order.uid) throw forbidden('Esa orden no es tuya.');

    if (PAID_STATES.includes(current.status)) return { kind: 'already_paid', order: current };
    if (current.status === 'verifying') return { kind: 'in_progress', order: current };
    if (!['awaiting_payment', 'payment_rejected'].includes(current.status)) {
      throw failedPrecondition('Esta orden ya no admite verificación de pago.');
    }
    if (current.pricing?.walletRefunded === true || current.refundedAt != null) {
      throw failedPrecondition('Esta orden ya fue reembolsada o cancelada.');
    }
    if (current.expiresAt.toMillis() < Date.now()) {
      throw failedPrecondition('Esta orden expiró. Crea una nueva con la tasa vigente.');
    }
    if ((current.payment.attempts ?? 0) >= maxAttempts) {
      throw failedPrecondition('Alcanzaste el máximo de intentos de verificación. Contacta al soporte.');
    }

    let ownLock: { orderCode?: string } | null = null;
    for (const snap of lockSnaps) {
      if (!snap.exists) continue;
      const data = snap.data() as { orderId?: string; orderCode?: string } | undefined;
      if (data?.orderId && data.orderId !== order.id) {
        return { kind: 'conflict', conflictOrderCode: data.orderCode ?? '', sameOrder: false };
      }
      if (data?.orderId === order.id) {
        ownLock = data;
        continue;
      }
      // Candado sin dueño identificable: fail-closed, nunca se reutiliza.
      return { kind: 'conflict', conflictOrderCode: '', sameOrder: false };
    }
    if (ownLock) {
      return {
        kind: 'conflict',
        conflictOrderCode: ownLock.orderCode ?? '',
        sameOrder: true,
      };
    }

    tx.create(paymentRefs().doc(cleanRef), {
      orderId: order.id,
      orderCode: order.code,
      uid: order.uid,
      reference: cleanRef,
      createdAt: now(),
    });
    tx.update(orderRef, {
      status: 'verifying',
      'payment.reference': cleanRef,
      'payment.attempts': FieldValue.increment(1),
      expiresAt: expiresAt.toMillis() > current.expiresAt.toMillis() ? expiresAt : current.expiresAt,
      updatedAt: now(),
    });
    return { kind: 'claimed' };
  });
}

/**
 * Libera únicamente un candado temporal que pertenezca a esta orden. Nunca
 * borra el candado de otra orden ni uno sin dueño identificable.
 */
async function releaseReferenceLock(reference: string, orderId: string): Promise<void> {
  try {
    const lockRef = paymentRefs().doc(reference);
    const snap = await lockRef.get();
    if (!snap.exists) return;
    const data = snap.data() as { orderId?: string } | undefined;
    if (data?.orderId !== orderId) return;
    await lockRef.delete();
  } catch (error) {
    log.warn('No se pudo liberar el candado de referencia', {
      reference: `***${reference.slice(-4)}`,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Candados canónicos que identifican el movimiento en Pabilo. Se devuelven
 * todos los que existan: `pabilo_id_<id>` (id del movimiento) y
 * `bank_ref_<referencia normalizada>` (referencia bancaria reportada).
 */
export function extractPabiloCanonicalLockIds(
  raw: Record<string, unknown> | null | undefined,
  allowLetters: boolean
): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const data = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<string, unknown>;
  const nested = (
    data.user_bank_payment && typeof data.user_bank_payment === 'object'
      ? data.user_bank_payment
      : data.userBankPayment && typeof data.userBankPayment === 'object'
        ? data.userBankPayment
        : null
  ) as Record<string, unknown> | null;

  const locks = new Set<string>();
  const rawMovementId = nested
    ? (nested.id ?? nested.payment_id ?? nested.movement_id)
    : (data.id ??
      data.pabilo_id ??
      data.user_bank_payment_id ??
      data.payment_id ??
      data.movement_id);
  if (typeof rawMovementId === 'number' && Number.isFinite(rawMovementId)) {
    locks.add(`pabilo_id_${String(rawMovementId)}`);
  } else if (typeof rawMovementId === 'string' && rawMovementId.trim().length > 0) {
    locks.add(`pabilo_id_${rawMovementId.trim().replace(/[^\w.-]/g, '_')}`);
  }

  const rawBankReferenceId =
    nested?.bank_reference_id ??
    nested?.bankReferenceId ??
    data.bank_reference_id ??
    data.bankReferenceId;
  if (typeof rawBankReferenceId === 'string' || typeof rawBankReferenceId === 'number') {
    const canonical = normalizeReference(String(rawBankReferenceId), allowLetters);
    if (canonical.length > 0) locks.add(`bank_ref_${canonical}`);
  }
  return [...locks];
}

type MovementLockClaim = { kind: 'claimed' } | { kind: 'conflict'; conflictOrderCode: string };

/**
 * Reserva en UNA transacción todos los candados canónicos del movimiento de
 * Pabilo (`pabilo_id_*` y `bank_ref_*`). Si cualquiera pertenece a otra orden,
 * no se crea ninguno y se informa el conflicto.
 */
async function claimPabiloMovementLocks(
  lockIds: string[],
  order: Order,
  reference: string
): Promise<MovementLockClaim> {
  if (lockIds.length === 0) return { kind: 'claimed' };
  return db.runTransaction(async (tx) => {
    const snaps = await Promise.all(lockIds.map((id) => tx.get(paymentRefs().doc(id))));
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const existing = snap.data() as { orderId?: string; orderCode?: string } | undefined;
      // Un candado sin dueño tampoco se reutiliza: fail-closed.
      if (existing?.orderId !== order.id) {
        return { kind: 'conflict', conflictOrderCode: existing?.orderCode ?? '' } as MovementLockClaim;
      }
    }
    lockIds.forEach((lockId, index) => {
      if (snaps[index].exists) return;
      tx.create(paymentRefs().doc(lockId), {
        orderId: order.id,
        orderCode: order.code,
        uid: order.uid,
        reference,
        kind: 'pabilo_canonical',
        createdAt: now(),
      });
    });
    return { kind: 'claimed' } as MovementLockClaim;
  });
}

/** Primer candado `paymentRefs` (cualquier variante) que pertenezca a OTRA orden. Fail-closed. */
async function findForeignLock(
  lockIds: string[],
  orderId: string
): Promise<{ id: string; code: string } | null> {
  try {
    const snaps = await Promise.all(lockIds.map((id) => paymentRefs().doc(id).get()));
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const data = snap.data() as { orderId?: string; orderCode?: string } | undefined;
      if (data?.orderId !== orderId) {
        return { id: data?.orderId ?? snap.id, code: data?.orderCode ?? '' };
      }
    }
    return null;
  } catch (error) {
    log.warn('No se pudo comprobar candados ajenos de paymentRefs (fail-closed)', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { id: 'unknown', code: '' };
  }
}

/**
 * Busca si OTRA orden de la tienda o un asiento de `bankLedger` ya usa alguna
 * variante de la referencia. `anyStatus=false` limita las órdenes a estados
 * pagados; con `true` (conciliación) cualquier estado cuenta. Fail-closed: si la
 * consulta falla se asume que sí hay uso previo.
 */
async function findReferenceUsedElsewhere(
  variants: string[],
  excludeOrderId: string,
  anyStatus: boolean
): Promise<{ id: string; code: string } | null> {
  if (variants.length === 0) return null;
  try {
    const [byReferencia, byPaymentRef, ledger] = await Promise.all([
      orders().where('referencia', 'in', variants).limit(10).get(),
      orders().where('payment.reference', 'in', variants).limit(10).get(),
      db.collection('bankLedger').where('reference', 'in', variants).limit(10).get(),
    ]);

    for (const doc of [...byReferencia.docs, ...byPaymentRef.docs]) {
      if (doc.id === excludeOrderId) continue;
      const data = doc.data() as Partial<Order>;
      if (anyStatus || (data.status && PAID_STATES.includes(data.status as OrderStatus))) {
        return { id: doc.id, code: data.code ?? doc.id };
      }
    }
    for (const doc of ledger.docs) {
      const data = doc.data() as { orderId?: string; orderCode?: string };
      // Cualquier asiento previo con esa referencia ya la consumió, incluso si
      // pertenece a esta misma orden: conciliar otra vez duplicaría la caja.
      return { id: data.orderId ?? doc.id, code: data.orderCode ?? '' };
    }
  } catch (error) {
    log.warn('Error al buscar usos previos de la referencia (fail-closed)', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { id: 'unknown', code: '' };
  }
  return null;
}

/** Compatibilidad: uso histórico limitado a órdenes ya pagadas. */
async function findPaidOrderWithReference(
  reference: string,
  excludeOrderId: string,
  allowLetters = false
): Promise<{ id: string; code: string } | null> {
  return findReferenceUsedElsewhere(
    buildReferenceLookupVariants(reference, allowLetters),
    excludeOrderId,
    false
  );
}

/**
 * Comprueba si una orden dejó `timeoutPendingRef` en el `catch` transitorio de
 * un intento reciente dentro de `maxAgeMs`.
 */
function isFreshTimeoutPendingOrder(
  order: Partial<Order> | undefined,
  reference: string,
  allowLetters: boolean,
  maxAgeMs: number
): boolean {
  const pending = order?.payment?.timeoutPendingRef;
  if (typeof pending !== 'string' || !pending.trim()) return false;
  if (normalizeReference(pending, allowLetters) !== reference) return false;

  const pendingAt = order?.payment?.timeoutPendingAt;
  if (!pendingAt || typeof pendingAt.toMillis !== 'function') return false;
  const ageMs = Date.now() - pendingAt.toMillis();
  return ageMs >= 0 && ageMs <= maxAgeMs;
}

/**
 * La única puerta legítima para conciliar un `is_new: false`: esta misma orden
 * dejó `timeoutPendingRef` en el `catch` transitorio de un intento reciente.
 */
function hasFreshTimeoutPendingRef(
  order: Order,
  reference: string,
  allowLetters: boolean
): boolean {
  return isFreshTimeoutPendingOrder(order, reference, allowLetters, TIMEOUT_RECONCILE_WINDOW_MS);
}

type SiblingTimeoutClaim =
  | { kind: 'none' }
  | { kind: 'conflict'; conflictOrderCode: string }
  | { kind: 'claimed'; siblingId: string; siblingCode: string };

function orderPendingInPaymentCurrency(order: Partial<Order>): number {
  const isBinance = order.payment?.method === 'binance_pay';
  if (isBinance) {
    return round(Number(order.pricing?.amountDueUsd ?? 0), 2);
  }
  const totalBs = Number(order.pricing?.totalBs ?? 0);
  const paidBs = Number(order.payment?.paidBs ?? 0);
  return round(totalBs - paidBs, 2);
}

function isSamePaymentRail(a: Order, b: Partial<Order>): boolean {
  const aBinance = a.payment?.method === 'binance_pay';
  const bMethod = b.payment?.method;
  if (!bMethod || bMethod === 'wallet') return false;
  return aBinance ? bMethod === 'binance_pay' : bMethod !== 'binance_pay';
}

/**
 * Si el cliente canceló o dejó expirar una orden suya tras un timeout transitorio
 * de Pabilo (últimos 30 min) y reintenta la misma referencia en una orden nueva
 * del mismo monto, concilia atómicamente:
 *   a) revalida dentro de la transacción que `paymentRefs` siga libre,
 *   b) escribe todos los candados en `paymentRefs` a nombre de la orden actual,
 *   c) limpia `timeoutPendingRef`/`timeoutPendingAt` en la orden hermana.
 */
async function claimSiblingTimeoutOrder(params: {
  order: Order;
  reference: string;
  variants: string[];
  canonicalLockIds: string[];
  allowLetters: boolean;
  pendingAmount: number;
}): Promise<SiblingTimeoutClaim> {
  const { order, reference, variants, canonicalLockIds, allowLetters, pendingAmount } = params;
  if (variants.length === 0 || !order.uid) return { kind: 'none' };

  const lockIds = [...new Set([reference, ...variants, ...canonicalLockIds])];

  try {
    const snap = await orders()
      .where('payment.timeoutPendingRef', 'in', variants)
      .limit(20)
      .get();

    const candidates = snap.docs
      .filter((doc) => doc.id !== order.id)
      .map((doc) => ({ id: doc.id, data: doc.data() as Partial<Order> }))
      .filter(({ data }) => {
        if (data.uid !== order.uid) return false;
        if (!data.status || !SIBLING_TIMEOUT_STATUSES.includes(data.status as OrderStatus)) {
          return false;
        }
        if (!isSamePaymentRail(order, data)) return false;
        if (
          !isFreshTimeoutPendingOrder(
            data,
            reference,
            allowLetters,
            SIBLING_TIMEOUT_RECONCILE_WINDOW_MS
          )
        ) {
          return false;
        }
        const siblingPending = orderPendingInPaymentCurrency(data);
        const tolerance = allowLetters ? 0.05 : 1;
        return siblingPending > 0 && Math.abs(siblingPending - pendingAmount) <= tolerance;
      })
      .sort((a, b) => {
        const aMs = a.data.payment?.timeoutPendingAt?.toMillis?.() ?? 0;
        const bMs = b.data.payment?.timeoutPendingAt?.toMillis?.() ?? 0;
        return bMs - aMs;
      });

    if (candidates.length === 0) return { kind: 'none' };

    const chosen = candidates[0];
    const siblingRef = orders().doc(chosen.id);

    return await db.runTransaction(async (tx) => {
      const [siblingSnap, ...lockSnaps] = await Promise.all([
        tx.get(siblingRef),
        ...lockIds.map((id) => tx.get(paymentRefs().doc(id))),
      ]);

      if (!siblingSnap.exists) return { kind: 'none' } as SiblingTimeoutClaim;
      const sib = siblingSnap.data() as Partial<Order> | undefined;
      if (
        !sib ||
        sib.uid !== order.uid ||
        !sib.status ||
        !SIBLING_TIMEOUT_STATUSES.includes(sib.status as OrderStatus) ||
        !isSamePaymentRail(order, sib) ||
        !isFreshTimeoutPendingOrder(
          sib,
          reference,
          allowLetters,
          SIBLING_TIMEOUT_RECONCILE_WINDOW_MS
        )
      ) {
        return { kind: 'none' } as SiblingTimeoutClaim;
      }

      const sibPending = orderPendingInPaymentCurrency(sib);
      const tolerance = allowLetters ? 0.05 : 1;
      if (sibPending <= 0 || Math.abs(sibPending - pendingAmount) > tolerance) {
        return { kind: 'none' } as SiblingTimeoutClaim;
      }

      for (const lockSnap of lockSnaps) {
        if (!lockSnap.exists) continue;
        const existing = lockSnap.data() as { orderId?: string; orderCode?: string } | undefined;
        // Fail-closed: cualquier candado ajeno o sin dueño aborta la conciliación.
        if (existing?.orderId !== order.id) {
          return {
            kind: 'conflict',
            conflictOrderCode: existing?.orderCode ?? '',
          } as SiblingTimeoutClaim;
        }
      }

      const ts = now();
      lockIds.forEach((lockId, index) => {
        if (lockSnaps[index].exists) return;
        const isCanonical = canonicalLockIds.includes(lockId);
        tx.create(paymentRefs().doc(lockId), {
          orderId: order.id,
          orderCode: order.code,
          uid: order.uid,
          reference,
          kind: isCanonical ? 'pabilo_canonical' : 'reference',
          reconciledFromOrderId: chosen.id,
          createdAt: ts,
        });
      });

      tx.set(
        siblingRef,
        {
          payment: {
            timeoutPendingRef: FieldValue.delete(),
            timeoutPendingAt: FieldValue.delete(),
          },
          updatedAt: ts,
        },
        { merge: true }
      );

      return {
        kind: 'claimed',
        siblingId: chosen.id,
        siblingCode: sib.code ?? chosen.id,
      } as SiblingTimeoutClaim;
    });
  } catch (error) {
    log.warn('No se pudo conciliar timeoutPendingRef en orden hermana (fail-closed)', {
      orderId: order.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: 'none' };
  }
}

/**
 * Sólo un timeout / error transitorio de red o 5xx del verificador habilita la
 * conciliación posterior de `is_new: false`. Errores de configuración o de
 * formato JAMÁS cuentan.
 */
function isTransientProviderError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { details?: Record<string, unknown>; message?: unknown };
  const details = e.details;
  if (details && typeof details === 'object') {
    if (details.reason === 'unknown_user_bank') return false;
    if ('transport' in details) return true;
    if (typeof details.httpStatus === 'number' && details.httpStatus >= 500) return true;
  }
  return /timeout|timed out|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|comunicarnos/i.test(
    String(e.message ?? '')
  );
}

/** Campos a borrar de la orden cuando un pago se rechaza: nada queda "pre-aprobado". */
function clearedPaymentRefFields() {
  return {
    reference: FieldValue.delete(),
    timeoutPendingRef: FieldValue.delete(),
    timeoutPendingAt: FieldValue.delete(),
  };
}

const TIMEOUT_RECONCILE_WINDOW_MS = 60 * 60_000;
const SIBLING_TIMEOUT_RECONCILE_WINDOW_MS = 30 * 60_000;
const SIBLING_TIMEOUT_STATUSES: OrderStatus[] = ['cancelled', 'expired'];


export interface VerifyPaymentResult {
  order: Order;
  verified: boolean;
  message: string;
  handoff?: ManualWhatsappHandoff | null;
}

/**
 * Estados en los que el dinero del cliente ya entró.
 *
 * Volver a verificar en cualquiera de ellos es inofensivo y debe responder
 * bien: el pago está hecho y lo único que falta —si falta algo— es la entrega.
 */
const PAID_STATES: OrderStatus[] = [
  'paid',
  'dispatching',
  'awaiting_manual',
  'in_review',
  'completed',
  'failed',
];

export async function verifyPayment(
  user: AuthUser,
  orderId: string,
  rawReference: string,
  ip: string | null
): Promise<VerifyPaymentResult> {
  const config = await getConfig();
  const order = await getOrderFor(orderId, user);

  if (order.uid !== user.uid) throw forbidden('Esa orden no es tuya.');

  if (order.status === 'verifying') {
    return {
      order,
      verified: false,
      message: 'Estamos consultando el banco. La orden se actualizará en unos segundos.',
    };
  }

  // Reintentar la verificación cuando el pago YA entró no es un error del
  // cliente: es lo que hace cualquiera cuando la petición anterior se le cortó
  // a medias. La entrega puede tardar más que el tope del proxy (26 s), así que
  // el navegador se queda sin respuesta mientras el servidor sigue trabajando;
  // el cliente vuelve a pulsar y, si esto lanzara, leería «esta orden ya no
  // admite verificación» justo cuando todo va bien.
  //
  // Se responde con el estado real y `verified: true`, para que la pantalla
  // siga esperando la entrega en vez de pintar un fallo.
  if (PAID_STATES.includes(order.status)) {
    const adminPhone =
      config.whatsapp?.adminNumber?.trim() ||
      config.whatsapp?.supportNumber?.trim() ||
      '584122686326';
    const handoff =
      hasManualItems(order) && !(order.status === 'completed' && order.deliveredAccount)
        ? buildManualHandoff(order, adminPhone, [], { paymentVerified: true })
        : null;
    return {
      order,
      verified: true,
      message:
        order.status === 'completed'
          ? 'Tu pago ya estaba verificado y la recarga fue entregada.'
          : order.status === 'in_review' || order.status === 'failed'
            ? 'Estamos procesando tu orden manualmente. Si no se completa en 1 hora, se te devuelve el saldo automáticamente.'
            : order.status === 'awaiting_manual'
              ? 'Tu pago ya estaba verificado. El equipo está preparando tu recarga.'
              : 'Tu pago ya estaba verificado. Estamos entregando tu recarga.',
      handoff,
    };
  }

  if (!['awaiting_payment', 'payment_rejected'].includes(order.status)) {
    throw failedPrecondition('Esta orden ya no admite verificación de pago.');
  }

  assertStoreNotInMaintenance(config, user);

  const profile = await usersService.getProfile(user.uid).catch(() => null);
  if (profile) {
    usersService.assertNotBanned(profile);
    await usersService.assertEmailVerified(user, profile);
  }

  if (order.expiresAt.toMillis() < Date.now()) {
    await expireOrder(order);
    throw failedPrecondition(
      'Esta orden expiró. Crea una nueva para que el monto se calcule con la tasa vigente.'
    );
  }

  if (order.payment.attempts >= config.checkout.maxVerifyAttempts) {
    throw failedPrecondition(
      'Alcanzaste el máximo de intentos de verificación. Escríbenos por WhatsApp y lo revisamos.'
    );
  }

  const allowLetters = order.payment.method === 'binance_pay';
  const cleanedReference = cleanReferenceInput(rawReference, allowLetters);
  if (
    cleanedReference.length < config.checkout.referenceMinLength ||
    cleanedReference.length > config.checkout.referenceMaxLength
  ) {
    throw invalidArgument(
      `El código de pago debe tener entre ${config.checkout.referenceMinLength} y ${config.checkout.referenceMaxLength} caracteres.`
    );
  }
  const reference = normalizeReference(cleanedReference, allowLetters);

  /**
   * Cada referencia nueva reinicia el reloj.
   *
   * Alguien que pagó de menos tiene que volver al banco, transferir la
   * diferencia y traer otra referencia: con el contador corriendo desde la
   * compra, se le acababa el tiempo a mitad del trámite y perdía la orden
   * (y con ella la tasa a la que compró). El tope sigue siendo el número de
   * intentos, así que esto no lo deja abierto para siempre.
   *
   * Sólo se empuja hacia adelante: si la orden ya tenía un margen mayor —una
   * creada cuando el plazo configurado era más largo—, se respeta.
   */
  const yaPagadoBs = round(order.payment.paidBs ?? 0, 2);
  const pendienteBs = round(order.pricing.totalBs - yaPagadoBs, 2);
  const esBinancePay = order.payment.method === 'binance_pay';
  // Pabilo reports Binance collections in USDT, while internal order
  // accounting stays in Bs. Compare in the payment currency and convert any
  // partial or surplus back to Bs at the order's frozen rate.
  const pendienteMoneda = esBinancePay
    ? round(Math.max(0, order.pricing.amountDueUsd - yaPagadoBs / order.pricing.rate), 2)
    : pendienteBs;

  const propuesto = minutesFromNow(config.checkout.orderExpiryMinutes);
  const nuevoVencimiento =
    propuesto.toMillis() > order.expiresAt.toMillis() ? propuesto : order.expiresAt;

  const claim = await claimPaymentVerification(
    reference,
    order,
    nuevoVencimiento,
    config.checkout.maxVerifyAttempts
  );
  if (claim.kind === 'in_progress') {
    return {
      order: claim.order,
      verified: false,
      message: 'Estamos consultando el banco. La orden se actualizará en unos segundos.',
    };
  }
  if (claim.kind === 'already_paid') {
    return {
      order: claim.order,
      verified: true,
      message: 'Tu pago ya estaba verificado. Estamos procesando la entrega.',
    };
  }
  if (claim.kind === 'conflict') {
    await orders().doc(orderId).set(
      {
        status: 'payment_rejected',
        payment: {
          ...clearedPaymentRefFields(),
          lastAttemptedReference: reference,
        },
        updatedAt: now(),
      },
      { merge: true }
    );
    const reason = claim.sameOrder
      ? 'Esta referencia ya se registró en tu orden. Si pagaste la diferencia, usa la referencia nueva.'
      : claim.conflictOrderCode
        ? `Esa referencia ya se usó en la orden ${claim.conflictOrderCode}.`
        : 'Esa referencia ya está asociada a otra orden.';
    await addEvent({
      orderId,
      type: 'payment_duplicate',
      message: reason,
      status: 'payment_rejected',
    });
    throw paymentRejected(reason, { canRetry: true, expiresAt: nuevoVencimiento.toMillis() });
  }

  let result: Awaited<ReturnType<typeof pabilo.verifyPayment>>;
  try {
    result = await pabilo.verifyPayment({
      bankReference: reference,
      account: order.payment.method === 'binance_pay' ? 'binance' : 'bdv',
      // Lo que falta, no el total: si ya hay parciales acreditados, el pago
      // bueno es el de la diferencia.
      amount: pendienteMoneda,
    });
  } catch (error) {
    // El proveedor está caído o tardó más de 45 s: se libera el candado local
    // y se devuelve la orden a "esperando pago" para que el cliente pueda
    // reintentar. Sólo un timeout / error transitorio de red o 5xx deja
    // `timeoutPendingRef`; es la única marca que luego permite conciliar un
    // `is_new: false` de ESTA misma orden.
    const transient = isTransientProviderError(error);
    await releaseReferenceLock(reference, orderId);
    await orders().doc(orderId).set(
      {
        status: 'awaiting_payment',
        payment: {
          lastAttemptedReference: reference,
          reference: FieldValue.delete(),
          ...(transient
            ? { timeoutPendingRef: reference, timeoutPendingAt: now() }
            : {
                timeoutPendingRef: FieldValue.delete(),
                timeoutPendingAt: FieldValue.delete(),
              }),
        },
        updatedAt: now(),
      },
      { merge: true }
    );
    await addEvent({
      orderId,
      type: 'payment_provider_error',
      message: transient
        ? 'No se pudo contactar al verificador de pagos por un fallo temporal. Se puede reintentar.'
        : 'No se pudo verificar el pago. Se puede reintentar.',
      status: 'awaiting_payment',
      data: { reference, transient },
    });
    throw error;
  }

  // --- Rechazo ---
  //
  // Quién comprueba el monto depende de cómo respondió Pabilo:
  //
  //  - `amountVerifiedByProvider`: la búsqueda filtrada por monto encontró el
  //    movimiento, así que el importe coincide exacto.
  //  - Si no, el movimiento se localizó SIN filtrar por monto y la comprobación
  //    la hace `checkAmount`: sólo pasa si lo transferido cubre el total. En ese
  //    caso el monto real es imprescindible; sin él no hay nada que comparar y
  //    se rechaza, porque aceptar a ciegas dejaría pasar cualquier importe.
  const amountCheck =
    result.reportedAmount === null
      ? null
      : checkAmount(
          pendienteMoneda,
          result.reportedAmount,
          config.checkout.amountTolerancePercent
        );

  const reportedAmountBs = result.reportedAmount === null
    ? null
    : esBinancePay
      ? round(result.reportedAmount * order.pricing.rate, 2)
      : result.reportedAmount;
  const shortfallBs = amountCheck
    ? round(amountCheck.shortfallBs * (esBinancePay ? order.pricing.rate : 1), 2)
    : null;

  const amountOk = result.amountVerifiedByProvider
    ? true
    : amountCheck !== null && amountCheck.ok;

  /**
   * Pago real, nuevo y con importe legible, pero que no cubre lo pendiente.
   *
   * Se acredita en vez de rechazarse: el cliente ya transfirió ese dinero y
   * obligarle a crear otra orden lo dejaría sin la plata y sin la tasa a la
   * que compró. La orden se queda esperando sólo la diferencia.
   */
  const esParcial =
    result.found &&
    result.isNew &&
    !amountOk &&
    amountCheck !== null &&
    amountCheck.shortfallBs > 0 &&
    (result.reportedAmount ?? 0) > 0;

  let canonicalLockIds = extractPabiloCanonicalLockIds(result.raw, esBinancePay);
  let canonicalLocksClaimed = false;

  if (esParcial) {
    const partialCanonicalClaim = await claimPabiloMovementLocks(canonicalLockIds, order, reference);
    if (partialCanonicalClaim.kind === 'conflict') {
      await releaseReferenceLock(reference, orderId);
      const reason = partialCanonicalClaim.conflictOrderCode
        ? `Ese pago ya fue utilizado en la orden ${partialCanonicalClaim.conflictOrderCode}.`
        : 'Ese pago ya está asociado a otra orden.';
      await orders().doc(orderId).set(
        {
          status: 'payment_rejected',
          payment: {
            ...clearedPaymentRefFields(),
            lastAttemptedReference: reference,
          },
          updatedAt: now(),
        },
        { merge: true }
      );
      await addEvent({
        orderId,
        type: 'payment_duplicate',
        message: reason,
        status: 'payment_rejected',
      });
      throw paymentRejected(reason, { canRetry: true, expiresAt: nuevoVencimiento.toMillis() });
    }
    canonicalLocksClaimed = true;

    // El candado NO se libera: esa referencia queda consumida por esta orden.
    const abonado = reportedAmountBs!;
    const totalPagado = round(yaPagadoBs + abonado, 2);
    const faltanBs = round(order.pricing.totalBs - totalPagado, 2);

    await orders().doc(orderId).set(
      {
        status: 'awaiting_payment',
        payment: {
          reference,
          reportedAmountBs,
          providerResponse: result.raw,
          paidBs: totalPagado,
          lastAttemptedReference: FieldValue.delete(),
          timeoutPendingRef: FieldValue.delete(),
          timeoutPendingAt: FieldValue.delete(),
          partials: FieldValue.arrayUnion({
            reference,
            amountBs: abonado,
            verifiedAt: now(),
          }),
        },
        updatedAt: now(),
      },
      { merge: true }
    );

    if (!esBinancePay && order.payment.method !== 'wallet') {
      try {
        await bankLedgerService.recordInflow({
          bankSnapshot: order.payment.bankSnapshot,
          fallbackBank: config.bank,
          paymentMethod: order.payment.method,
          amountBs: abonado,
          source: order.payment.method === 'transfer' ? 'manual_transfer' : 'web',
          orderId,
          orderCode: order.code,
          reference,
          note: 'Abono parcial verificado por Pabilo',
          createdBy: 'system:pabilo',
        });
      } catch (err) {
        log.warn('No se pudo registrar abono parcial en bankLedger', {
          orderId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const mensaje =
      `Recibimos ${esBinancePay ? `${result.reportedAmount!.toFixed(2)} USDT` : `${abonado.toFixed(2)} Bs`} de esa referencia. La orden es de ` +
      `${order.pricing.totalBs.toFixed(2)} Bs, así que faltan ${faltanBs.toFixed(2)} Bs. ` +
      'Paga esa diferencia y verifica con la nueva referencia: no crees otra orden.';

    await Promise.all([
      addEvent({
        orderId,
        type: 'payment_partial',
        message: mensaje,
        status: 'awaiting_payment',
        data: { reference, abonadoBs: abonado, pagadoBs: totalPagado, faltanBs },
      }),
      notifications.notify({
        uid: order.uid,
        title: 'Pago parcial recibido',
        body: `Van ${totalPagado.toFixed(2)} de ${order.pricing.totalBs.toFixed(2)} Bs. Faltan ${faltanBs.toFixed(2)} Bs.`,
        type: 'order',
        link: `/orden/${orderId}`,
      }),
    ]);

    throw paymentRejected(mensaje, {
      canRetry: true,
      partial: true,
      paidBs: totalPagado,
      pendingBs: faltanBs,
      expiresAt: nuevoVencimiento.toMillis(),
    });
  }

  // --- Conciliación fail-closed de `is_new: false` ---
  //
  // Un `is_new: false` NUNCA se aprueba por sí solo. Sólo puede conciliarse si
  // ESTA misma orden dejó `timeoutPendingRef` en el `catch` de un timeout /
  // error transitorio reciente, y además ninguna variante de la referencia ni
  // ningún candado canónico de Pabilo pertenece a otra orden. Cualquier otra
  // situación es un intento de reutilizar una referencia ajena.
  let reconciledDuplicate = false;
  let conflictPaidOrder: { id: string; code: string } | null = null;

  if (result.found && amountOk && !result.isNew) {
    const variants = buildReferenceLookupVariants(reference, esBinancePay);
    conflictPaidOrder = await findPaidOrderWithReference(reference, orderId, esBinancePay);
    if (!conflictPaidOrder) {
      conflictPaidOrder = await findReferenceUsedElsewhere(variants, orderId, true);
    }

    if (!conflictPaidOrder) {
      const canonicalLockIds = extractPabiloCanonicalLockIds(result.raw, esBinancePay);
      const foreignLock = await findForeignLock([...variants, ...canonicalLockIds], orderId);
      if (foreignLock) {
        conflictPaidOrder = foreignLock;
      } else if (hasFreshTimeoutPendingRef(order, reference, esBinancePay)) {
        log.info('Pago conciliado automáticamente tras timeout transitorio de esta misma orden', {
          orderId,
          orderCode: order.code,
          reference: `***${reference.slice(-4)}`,
          reportedAmount: result.reportedAmount,
        });
        reconciledDuplicate = true;
      } else {
        const siblingClaim = await claimSiblingTimeoutOrder({
          order,
          reference,
          variants,
          canonicalLockIds,
          allowLetters: esBinancePay,
          pendingAmount: pendienteMoneda,
        });
        if (siblingClaim.kind === 'conflict') {
          conflictPaidOrder = { id: 'conflict', code: siblingClaim.conflictOrderCode };
        } else if (siblingClaim.kind === 'claimed') {
          log.info(
            'Pago conciliado automáticamente desde orden hermana cancelada/expirada tras timeout',
            {
              orderId,
              orderCode: order.code,
              siblingOrderId: siblingClaim.siblingId,
              siblingOrderCode: siblingClaim.siblingCode,
              reference: `***${reference.slice(-4)}`,
              reportedAmount: result.reportedAmount,
            }
          );
          reconciledDuplicate = true;
        }
      }
    }
  }

  const paymentApproved = (result.isNew || reconciledDuplicate) && amountOk;

  if (!paymentApproved) {
    await releaseReferenceLock(reference, orderId);

    const reason = !result.found
      ? 'No encontramos ningún pago con esa referencia. Revisa que la hayas copiado completa.'
      : conflictPaidOrder?.code
        ? `Esa referencia ya fue utilizada en la orden ${conflictPaidOrder.code}.`
        : !result.isNew
          ? 'Esa referencia ya fue utilizada en otra operación. Si pagaste recientemente, contacta al soporte.'
          : amountCheck === null
            ? 'No pudimos leer el monto de ese pago. Escríbenos por WhatsApp y lo revisamos.'
            : `Ese pago es de ${esBinancePay ? `${result.reportedAmount!.toFixed(2)} USDT` : `${result.reportedAmount!.toFixed(2)} Bs`} y la orden es de ` +
              `${esBinancePay ? `${order.pricing.amountDueUsd.toFixed(2)} USDT` : `${order.pricing.totalBs.toFixed(2)} Bs`}: faltan ` +
              `${esBinancePay ? `${amountCheck.shortfallBs.toFixed(2)} USDT` : `${shortfallBs!.toFixed(2)} Bs`}. Paga el monto exacto y ` +
              'verifica con esa nueva referencia.';

    await orders().doc(orderId).set(
      {
        status: 'payment_rejected',
        // Sólo los campos que cambian: `merge: true` fusiona los mapas campo a
        // campo. Volver a escribir `...order.payment` pisaría `attempts` con el
        // valor que tenía ANTES del incremento de más arriba, dejando el
        // contador siempre en cero y anulando el tope de intentos.
        payment: {
          ...clearedPaymentRefFields(),
          lastAttemptedReference: reference,
          providerResponse: result.raw,
        },
        updatedAt: now(),
      },
      { merge: true }
    );

    await Promise.all([
      addEvent({
        orderId,
        type: 'payment_rejected',
        message: reason,
        status: 'payment_rejected',
        data: { reportedAmountBs },
      }),
      stats.trackEvent({ type: 'payment_rejected', order }),
      audit.record({
        action: audit.ACTIONS.ORDER_PAYMENT_REJECTED,
        actorUid: user.uid,
        actorEmail: user.email,
        targetType: 'order',
        targetId: orderId,
        summary: `Pago rechazado en la orden ${order.code}: ${reason}`,
        ip,
      }),
      adminAlerts.alert({
        kind: result.found && !result.isNew ? 'payment_review' : 'payment_rejected',
        severity: result.found && !result.isNew ? 'warning' : 'info',
        title: result.found && !result.isNew
          ? `Revisar pago registrado en Pabilo · ${order.code}`
          : `Pago rechazado · ${order.code}`,
        body: `${order.user.email ?? 'Un cliente'} intentó pagar ${describeOrder(order)}. ${reason}`,
        link: `/admin/ordenes/${orderId}`,
        data: { code: order.code, reference: `***${reference.slice(-4)}` },
      }),
    ]);

    throw paymentRejected(reason, {
      canRetry: true,
      expiresAt: nuevoVencimiento.toMillis(),
    });
  }

  // Candados secundarios sobre el movimiento/referencia canónica devuelta por
  // Pabilo (`pabilo_id_*` y `bank_ref_*`) antes de acreditar excedente o marcar
  // pagada la orden. Se reservan juntos o no se reserva ninguno.
  canonicalLockIds = extractPabiloCanonicalLockIds(result.raw, esBinancePay);
  if (!canonicalLocksClaimed) {
    const canonicalClaim = await claimPabiloMovementLocks(canonicalLockIds, order, reference);
    if (canonicalClaim.kind === 'conflict') {
      await releaseReferenceLock(reference, orderId);
      const reason = canonicalClaim.conflictOrderCode
        ? `Ese pago ya fue utilizado en la orden ${canonicalClaim.conflictOrderCode}.`
        : 'Ese pago ya está asociado a otra orden.';
      await orders().doc(orderId).set(
        {
          status: 'payment_rejected',
          payment: {
            ...clearedPaymentRefFields(),
            lastAttemptedReference: reference,
          },
          updatedAt: now(),
        },
        { merge: true }
      );
      await addEvent({
        orderId,
        type: 'payment_duplicate',
        message: reason,
        status: 'payment_rejected',
      });
      throw paymentRejected(reason, { canRetry: true, expiresAt: nuevoVencimiento.toMillis() });
    }
  }

    // --- Cálculo del excedente de pago (Sobran bolívares / USDT) ---
    const surplusBs = round((amountCheck?.surplusBs ?? 0) * (esBinancePay ? order.pricing.rate : 1), 2);
    const surplusThresholdBs = (amountCheck?.alertAboveBs ?? 0) * (esBinancePay ? order.pricing.rate : 1);
    const surplusIsRelevant = surplusBs > surplusThresholdBs;

    // Regla de seguridad financiera: truncado hacia abajo a 2 decimales (Math.floor)
    // para nunca acreditar fracciones de centavo por encima del dinero real recibido.
    const rawSurplusUsd = esBinancePay
      ? (amountCheck?.surplusBs ?? 0)
      : (order.pricing.rate > 0 ? surplusBs / order.pricing.rate : 0);
    const surplusUsd = Math.floor(Math.max(0, rawSurplusUsd) * 100) / 100;

    let surplusCredited = false;
    let surplusTargetUid: string | null = null;

    // Regla P0: el excedente sólo se acredita en un pago estrictamente nuevo.
    // Un `is_new: false` conciliado (o no) jamás mueve saldo a favor.
    if (surplusUsd >= 0.01 && result.isNew === true && !reconciledDuplicate) {
      let targetUid: string | null = null;

      if (!isGuestWhatsappOrder(order) && !order.uid.startsWith('whatsapp:')) {
        targetUid = order.uid;
      } else {
        // Resolución de compradores de WhatsApp que ya tengan cuenta Web vinculada:
        try {
          const matched = await resolveWebUserForWhatsappOrder({
            explicitUserId: null,
            phoneRaw: order.contactPhone ?? order.uid.replace(/^whatsapp:/, ''),
            playerId: order.playerId,
          });
          if (matched?.uid) {
            targetUid = matched.uid;
          }
        } catch (err) {
          log.warn('No se pudo resolver usuario web para orden WhatsApp con excedente', {
            orderId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (targetUid) {
        try {
          const walletResult = await usersService.moveWallet({
            uid: targetUid,
            deltaUsd: surplusUsd,
            reason: `Excedente de pago en orden ${order.code} (${surplusBs.toFixed(2)} Bs)`,
            orderId,
            orderCode: order.code,
            movementId: `surplus_${orderId}`,
          });

          surplusCredited = true;
          surplusTargetUid = targetUid;

          log.info('Excedente acreditado automáticamente a RefillCoins', {
            orderId,
            code: order.code,
            surplusBs,
            surplusUsd,
            targetUid,
            newBalance: walletResult.balanceUsd,
          });

          try {
            await notifications.notify({
              uid: targetUid,
              title: '¡RefillCoins acreditadas por pago excedente! 🪙',
              body: `Transferiste ${surplusBs.toFixed(2)} Bs de más en la orden ${order.code}. Acreditamos $${surplusUsd.toFixed(2)} RefillCoins a tu cuenta.`,
              type: 'order',
              link: `/orden/${orderId}`,
            });
          } catch (notifyErr) {
            log.warn('No se pudo crear la notificación de excedente', {
              orderId,
              targetUid,
              error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
            });
          }
        } catch (err) {
          log.error('Error al acreditar excedente a RefillCoins', {
            orderId,
            code: order.code,
            targetUid,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // --- Pago confirmado (Tarea B: registro unificado de venta y finanzas) ---
    await orders().doc(orderId).set(
      {
        status: 'paid',
        referencia: reference,
        canal: order.canal ?? 'WEB',
        origen: order.origen ?? 'WEB',
        clienteContacto: order.contactPhone ?? order.user.email ?? order.uid,
        juego: order.gameName,
        paqueteNombre: order.productName,
        productIds: (order.dispatch?.calls ?? []).map((c) => c.packageId),
        montoBs: reportedAmountBs ?? order.pricing.totalBs,
        tasaBcv: order.pricing.rate,
        montoUsd: order.pricing.totalUsd,
        costoProveedorUsd: order.pricing.costUsd,
        gananciaNetaUsd: order.pricing.profitUsd,
        tipoDespacho: order.fulfillment === 'auto' ? 'AUTOMATICO' : 'MANUAL',
        estado: order.fulfillment === 'auto' ? 'PAGO_VALIDADO' : 'REVISION_MANUAL',
        subOrdenes: order.subOrdenes ?? [],
        payment: {
          reference,
          reportedAmountBs,
          verifiedAt: now(),
          providerResponse: result.raw,
          lastAttemptedReference: FieldValue.delete(),
          timeoutPendingRef: FieldValue.delete(),
          timeoutPendingAt: FieldValue.delete(),
          ...(surplusBs > 0
            ? {
                surplusBs,
                surplusUsd,
                surplusCredited,
                surplusCreditedToUid: surplusTargetUid,
              }
            : {}),
        },
        updatedAt: now(),
      },
      { merge: true }
    );

    if (!esBinancePay && order.payment.method !== 'wallet') {
      const verifiedBsThisRef = reportedAmountBs !== null ? reportedAmountBs : pendienteBs;
      try {
        await bankLedgerService.recordInflow({
          bankSnapshot: order.payment.bankSnapshot,
          fallbackBank: config.bank,
          paymentMethod: order.payment.method,
          amountBs: verifiedBsThisRef,
          source: order.payment.method === 'transfer' ? 'manual_transfer' : 'web',
          orderId,
          orderCode: order.code,
          reference,
          note: surplusBs > 0 ? `Incluye sobrepago de ${surplusBs.toFixed(2)} Bs` : null,
          createdBy: 'system:pabilo',
        });
      } catch (err) {
        log.warn('No se pudo registrar ingreso verificado en bankLedger', {
          orderId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const paymentVerifiedMessage = reconciledDuplicate
      ? 'Pago verificado exitosamente mediante conciliación automática de reintento.'
      : surplusCredited
        ? `Pago verificado. Transferiste ${surplusBs.toFixed(2)} Bs de más; acreditamos automáticamente $${surplusUsd.toFixed(2)} RefillCoins a tu saldo.`
        : surplusIsRelevant
          ? `Pago verificado. Transferiste ${surplusBs.toFixed(2)} Bs de más; ya lo estamos revisando.`
          : 'Pago verificado correctamente.';

    await Promise.all([
      addEvent({
        orderId,
        type: 'payment_verified',
        message: paymentVerifiedMessage,
        status: 'paid',
        data: {
          reportedAmountBs,
          surplusBs,
          surplusUsd: surplusCredited ? surplusUsd : undefined,
          surplusCredited: surplusCredited || undefined,
          reconciledDuplicate: reconciledDuplicate || undefined,
        },
      }),
      audit.record({
        action: audit.ACTIONS.ORDER_PAYMENT_VERIFIED,
        actorUid: user.uid,
        actorEmail: user.email,
        targetType: 'order',
        targetId: orderId,
        summary: `Pago verificado en la orden ${order.code} (${order.pricing.totalBs} Bs).`,
        data: { reportedAmountBs, surplusBs, surplusUsd, surplusCredited },
        ip,
      }),
      order.gameId !== 'wallet'
        ? decrementOrderStock(order)
        : Promise.resolve(),
      order.pricing.couponCode
        ? couponsService.consume(order.pricing.couponCode, {
            orderId,
            reservationKeys: order.pricing.couponReservationKeys,
          })
        : Promise.resolve(),
      surplusIsRelevant
        ? adminAlerts.alert({
            kind: 'payment_review',
            severity: 'info',
            title: surplusCredited
              ? `Sobrepago acreditado automáticamente · ${order.code}`
              : `Pagaron de más · ${order.code}`,
            body: surplusCredited
              ? `${order.user.email ?? 'Cliente'} pagó ${reportedAmountBs?.toFixed(2)} ${esBinancePay ? 'USDT' : 'Bs'} (sobraron ${surplusBs.toFixed(2)} Bs). Se le acreditaron automáticamente $${surplusUsd.toFixed(2)} RefillCoins a su cuenta.`
              : [
                  `${order.user.email ?? 'Un cliente'} pagó ${reportedAmountBs?.toFixed(2)} ${esBinancePay ? 'USDT' : 'Bs'}`,
                  `para una orden de ${order.pricing.totalBs.toFixed(2)} Bs.`,
                  `Sobran ${surplusBs.toFixed(2)} Bs: ${isGuestWhatsappOrder(order) ? 'cliente de WhatsApp sin cuenta web vinculada.' : 'puedes abonárselos al saldo desde su ficha.'}`,
                ].join(' '),
            link: `/admin/ordenes/${orderId}`,
            data: { code: order.code, surplusBs, surplusUsd, surplusCredited, reportedAmountBs },
          })
        : Promise.resolve(),
    ]);


  await sendOrderEmail('payment_verified', orderId);

  // --- Entrega ---
  if (order.gameId === 'wallet') {
    await usersService.moveWallet({
      uid: order.uid,
      deltaUsd: order.pricing.totalUsd,
      reason: `Recarga de saldo (Orden ${order.code})`,
      orderId: orderId,
      orderCode: order.code,
    });
    await orders().doc(orderId).update({
      status: 'completed',
      completedAt: FieldValue.serverTimestamp(),
    });

    await sendOrderEmail('delivered', orderId);

    await addEvent({
      orderId,
      type: 'completed',
      message: '¡Recarga de saldo acreditada en tu billetera!',
      status: 'completed',
    });

    if (!isGuestWhatsappOrder(order)) {
      await pushNotifications.sendOrderPush(order, 'completed', {
        title: '✅ ¡Recarga completada!',
        body: `Tu orden ${order.code} (RefillCoins) ya fue acreditada en tu saldo.`,
        type: 'order_completed',
        orderId,
        orderCode: order.code,
        route: `/orden/${orderId}`,
      });
    }
  } else if (hasAutoItems(order)) {
    await dispatchService.dispatchOrder(orderId);
  } else {
    await dispatchService.prepareManualOrder(orderId);
  }

  const updated = await getOrder(orderId);
  const adminPhone =
    config.whatsapp?.adminNumber?.trim() ||
    config.whatsapp?.supportNumber?.trim() ||
    '584122686326';
  const handoff =
    hasManualItems(updated) && !updated.deliveredAccount
      ? buildManualHandoff(updated, adminPhone, [], { paymentVerified: true })
      : null;
  return {
    order: updated,
    verified: true,
    message:
      updated.status === 'completed'
        ? updated.deliveredAccount
          ? '¡Pago verificado! Tu cuenta de Muse IA está lista.'
          : '¡Pago verificado y recarga entregada!'
        : updated.status === 'in_review'
          ? 'Estamos procesando tu orden manualmente. Si no se completa en 1 hora, se te devuelve el saldo automáticamente.'
          : updated.status === 'awaiting_manual'
            ? 'Pago verificado. Continúa por WhatsApp para recibir tu producto.'
            : 'Pago verificado. Estamos procesando tu entrega.',
    handoff,
  };
}

// ---------------------------------------------------------------------------
// Acciones sobre la orden
// ---------------------------------------------------------------------------

interface TransactionalRefundOptions {
  orderId: string;
  allowedStatuses: OrderStatus[];
  targetStatus?: OrderStatus;
  motivo?: string | null;
  actorUid?: string | null;
  toWallet?: boolean;
  amountMode: 'full_order' | 'applied_and_partial';
}

interface TransactionalRefundOutcome {
  order: Order;
  refundedAmountUsd: number;
  statusChanged: boolean;
  alreadyRefunded: boolean;
}

/**
 * Único helper transaccional de reembolso.
 *
 * Todos los caminos que devuelven saldo (`refundOrder` del admin, el barrido
 * programado de 1 h y `refundWalletIfApplied` por expiración o cancelación)
 * pasan por aquí:
 *  - Todas las lecturas (`order` y `users/{uid}/wallet/refund_${orderId}`) se
 *    hacen antes de las escrituras en la misma transacción de Firestore.
 *  - Idempotente por tres vías: `order.refundedAt`, flag legacy
 *    `order.pricing.walletRefunded === true` y documento determinístico
 *    `refund_${orderId}`.
 *  - Descripción fija: `"Reembolso de la orden RF-XXXXXX"`.
 */
async function executeOrderRefundTx(
  options: TransactionalRefundOptions
): Promise<TransactionalRefundOutcome> {
  const orderRef = orders().doc(options.orderId);
  const movementId = `refund_${options.orderId}`;

  return db.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) throw notFound('Orden no encontrada.');

    const current = { id: orderSnap.id, ...orderSnap.data() } as Order;
    const isWhatsappGuest = isGuestWhatsappOrder(current);
    const walletState = isWhatsappGuest
      ? null
      : await usersService.readWalletInTx(tx, current.uid, movementId);

    const alreadyRefunded = Boolean(
      current.refundedAt != null ||
        current.pricing?.walletRefunded === true ||
        walletState?.movementSnap?.exists
    );

    if (
      current.status === 'completed' ||
      current.status === 'cancelled' ||
      current.status === 'refunded' ||
      !options.allowedStatuses.includes(current.status)
    ) {
      return {
        order: current,
        refundedAmountUsd: 0,
        statusChanged: false,
        alreadyRefunded,
      };
    }

    let amountToCredit = 0;
    if (
      !alreadyRefunded &&
      options.toWallet !== false &&
      !isWhatsappGuest &&
      Boolean(walletState?.userSnap.exists)
    ) {
      if (options.amountMode === 'full_order') {
        amountToCredit = round(current.pricing?.totalUsd ?? 0, 2);
      } else {
        const applied = current.pricing?.walletAppliedUsd ?? 0;
        const partialUsd =
          (current.pricing?.rate ?? 0) > 0
            ? round((current.payment?.paidBs ?? 0) / current.pricing.rate, 2)
            : 0;
        amountToCredit = round(applied + partialUsd, 2);
      }
    }

    const timestamp = now();
    const fixedReason = `Reembolso de la orden ${current.code}`;

    if (amountToCredit > 0 && walletState) {
      usersService.writeWalletInTx(tx, walletState, {
        uid: current.uid,
        deltaUsd: amountToCredit,
        reason: fixedReason,
        orderId: current.id,
        orderCode: current.code,
        actorUid: options.actorUid ?? null,
        movementId,
      });
    }

    const statusChanged = Boolean(options.targetStatus && options.targetStatus !== current.status);
    if (amountToCredit > 0 || statusChanged) {
      const updateData: Record<string, unknown> = {
        updatedAt: timestamp,
      };

      if (amountToCredit > 0 || options.targetStatus === 'cancelled') {
        updateData.refundedAt = current.refundedAt ?? timestamp;
        updateData.pricing = { walletRefunded: true };
      }

      if (options.targetStatus) {
        updateData.status = options.targetStatus;
        updateData.reviewDeadline = null;
        if (options.motivo !== undefined) {
          updateData.refundReason = options.motivo ?? current.refundReason ?? null;
          if (options.targetStatus === 'cancelled' && options.amountMode === 'full_order') {
            updateData.adminNote = options.motivo ?? current.adminNote ?? null;
          }
        }
      }

      tx.set(orderRef, updateData, { merge: true });
    }

    const updatedOrder: Order = {
      ...current,
      status: options.targetStatus ?? current.status,
      refundedAt:
        amountToCredit > 0 || options.targetStatus === 'cancelled'
          ? (current.refundedAt ?? timestamp)
          : current.refundedAt,
      refundReason:
        options.motivo !== undefined ? (options.motivo ?? current.refundReason ?? null) : current.refundReason,
      reviewDeadline: options.targetStatus ? null : current.reviewDeadline,
      pricing: {
        ...current.pricing,
        walletRefunded:
          amountToCredit > 0 || options.targetStatus === 'cancelled'
            ? true
            : current.pricing?.walletRefunded,
      },
      updatedAt: timestamp,
    };

    return {
      order: updatedOrder,
      refundedAmountUsd: amountToCredit,
      statusChanged,
      alreadyRefunded,
    };
  });
}

/**
 * Devuelve a la cartera el saldo que se descontó al crear la orden (y pagos
 * parciales si los hubo).
 *
 * Se llama al cancelar y al caducar órdenes impagas. Delega en el helper
 * transaccional único con ID determinístico `refund_${orderId}`.
 */
export async function refundWalletIfApplied(order: Order, reason?: string): Promise<number> {
  const outcome = await executeOrderRefundTx({
    orderId: order.id,
    allowedStatuses: ['awaiting_payment', 'payment_rejected'],
    motivo: reason ?? null,
    toWallet: true,
    amountMode: 'applied_and_partial',
  });
  return outcome.refundedAmountUsd;
}

/** Cierra una orden impaga y devuelve el saldo que hubiera consumido de forma atómica. */
async function expireOrder(order: Order): Promise<void> {
  const outcome = await executeOrderRefundTx({
    orderId: order.id,
    allowedStatuses: ['awaiting_payment', 'payment_rejected'],
    targetStatus: 'expired',
    motivo: `Orden ${order.code} caducada`,
    toWallet: true,
    amountMode: 'applied_and_partial',
  });
  if (!outcome.statusChanged) return;

  const refunded = outcome.refundedAmountUsd;
  if (outcome.order.pricing?.couponCode && typeof couponsService.releaseReservation === 'function') {
    await couponsService
      .releaseReservation(outcome.order.pricing.couponCode, {
        orderId: order.id,
        reservationKeys: outcome.order.pricing.couponReservationKeys,
      })
      .catch(() => undefined);
  }

  await addEvent({
    orderId: order.id,
    type: 'expired',
    message: refunded > 0
      ? `Orden caducada por falta de pago. Se devolvieron $${refunded.toFixed(2)} a tu saldo.`
      : 'Orden caducada: no se recibió el pago dentro del tiempo límite.',
    status: 'expired',
  });
}

/**
 * Cambia el método de pago de una orden que todavía no se ha pagado.
 *
 * Los datos bancarios se congelan al crear la orden, pero mientras nadie haya
 * transferido nada cambiarlos es inofensivo: el monto es el mismo por los dos
 * caminos y la verificación no distingue. Existe porque el cliente elige cómo
 * pagar en la misma pantalla donde ve los datos, que es donde lo busca; sin
 * esto tendría que cancelar y volver a empezar sólo para cambiar de idea.
 */
export async function setPaymentMethod(
  user: AuthUser,
  orderId: string,
  method: 'pagomovil_bdv' | 'transfer' | 'binance_pay'
): Promise<Order> {
  const order = await getOrderFor(orderId, user);
  const config = await getConfig();
  assertStoreNotInMaintenance(config, user);

  if (!['awaiting_payment', 'payment_rejected'].includes(order.status)) {
    throw failedPrecondition('Esta orden ya no admite cambiar el método de pago.');
  }
  if (order.payment.method === 'wallet') {
    throw failedPrecondition('Esta orden se pagó con saldo.');
  }
  if ((order.payment.paidBs ?? 0) > 0 && method !== order.payment.method) {
    throw failedPrecondition(
      'Esta orden ya tiene un pago parcial. Continúa con el mismo método para no separar los movimientos entre cuentas.'
    );
  }
  if (method === 'transfer' && !config.transfer.enabled) {
    throw failedPrecondition('La transferencia bancaria no está disponible ahora mismo.');
  }
  if (method === 'binance_pay' && !config.binancePay.enabled) {
    throw failedPrecondition('Binance Pay no está disponible ahora mismo.');
  }

  const bankSnapshot =
    method === 'transfer'
      ? {
          code: config.transfer.code,
          name: config.transfer.name,
          idNumber: config.transfer.idNumber,
          phone: '',
          accountNumber: config.transfer.accountNumber,
          accountType: config.transfer.accountType,
        }
      : method === 'binance_pay'
        ? { code: '', name: 'Binance Pay', idNumber: '', phone: '', binancePayId: config.binancePay.payId }
        : {
          code: config.bank.code,
          name: config.bank.name,
          idNumber: config.bank.idNumber,
          phone: config.bank.phone,
        };

  // `update` con ruta con puntos REEMPLAZA el mapa entero; `set` con `merge` lo
  // fusionaría y dejaría el `accountNumber` de la transferencia pegado al
  // volver a Pago Móvil. Es la misma trampa que ya mordió en las estadísticas.
  await orders().doc(orderId).update({
    'payment.method': method,
    'payment.bankSnapshot': bankSnapshot,
    updatedAt: now(),
  });

  return getOrder(orderId);
}

/**
 * Paga una orden pendiente con el saldo interno (RefillCoins).
 *
 * Se descuenta con `moveWallet`, que corre en transacción y lanza si el saldo
 * ya no alcanza: así dos pagos simultáneos no gastan el mismo dinero. Una vez
 * debitado, la orden sigue el mismo camino que un pago verificado: entra en
 * `paid` y se entrega por el proveedor (o queda lista para WhatsApp si es
 * manual), sin pedir referencia ni consultar al banco.
 */
export async function payWithWallet(user: AuthUser, orderId: string): Promise<Order> {
  const preOrder = await getOrderFor(orderId, user);
  const config = await getConfig();
  assertStoreNotInMaintenance(config, user);

  if (config.checkout.walletEnabled === false) {
    throw failedPrecondition('El pago con RefillCoins no está disponible ahora mismo.');
  }

  const profile = await usersService.ensureProfile(user);
  usersService.assertNotBanned(profile);
  await usersService.assertEmailVerified(user, profile);

  const orderRef = orders().doc(orderId);
  const movementId = `pay_wallet_${orderId}`;

  // Validación de estado + débito con movementId determinístico + transición a `paid`
  // ocurren en una ÚNICA transacción atómica (evita TOCTOU con cancelOrder y doble débito).
  const txOutcome = await db.runTransaction(async (tx) => {
    const [orderSnap, walletState] = await Promise.all([
      tx.get(orderRef),
      usersService.readWalletInTx(tx, preOrder.uid, movementId),
    ]);
    if (!orderSnap.exists) throw notFound('Orden no encontrada.');

    const current = { id: orderSnap.id, ...orderSnap.data() } as Order;
    if (current.uid !== preOrder.uid) throw forbidden('Esa orden no es tuya.');

    // Si este mismo paymentId determinístico ya se aplicó en una llamada concurrente,
    // devolvemos la orden sin volver a debitar ni re-despachar.
    if (walletState.movementSnap?.exists) {
      return { order: current, dueUsd: 0, alreadyPaid: true };
    }

    if (!['awaiting_payment', 'payment_rejected'].includes(current.status)) {
      throw failedPrecondition('Esta orden ya no admite pago.');
    }
    if (current.pricing?.walletRefunded === true || current.refundedAt != null) {
      throw failedPrecondition('Esta orden ya fue reembolsada o cancelada.');
    }
    if (current.gameId === 'wallet') {
      throw failedPrecondition('Una recarga de saldo no se puede pagar con el propio saldo.');
    }
    if ((current.payment?.paidBs ?? 0) > 0) {
      throw failedPrecondition(
        'Esta orden ya tiene un pago parcial. Completa la diferencia con el mismo método.'
      );
    }
    if (current.expiresAt.toMillis() < Date.now()) {
      throw failedPrecondition('La orden expiró. Crea una nueva.');
    }

    const dueUsd = round(current.pricing.amountDueUsd ?? current.pricing.totalUsd, 2);
    if (dueUsd <= 0) {
      throw failedPrecondition('Esta orden no tiene nada pendiente de pago.');
    }

    const liveBalance = round(
      (walletState.userSnap.data()?.walletBalanceUsd as number | undefined) ?? 0,
      2
    );
    if (liveBalance < dueUsd) {
      throw failedPrecondition(
        `Saldo insuficiente: necesitas $${dueUsd.toFixed(2)} RefillCoins y tienes $${liveBalance.toFixed(2)}.`,
        { code: 'insufficient_wallet' }
      );
    }

    usersService.writeWalletInTx(tx, walletState, {
      uid: current.uid,
      deltaUsd: -dueUsd,
      reason: `Pago de la orden ${current.productName}`,
      orderId,
      orderCode: current.code,
      movementId,
    });

    const timestamp = now();
    tx.update(orderRef, {
      status: 'paid',
      estado: current.fulfillment === 'auto' ? 'PAGO_VALIDADO' : 'REVISION_MANUAL',
      'payment.method': 'wallet',
      'payment.verifiedAt': timestamp,
      'pricing.walletAppliedUsd': round((current.pricing.walletAppliedUsd ?? 0) + dueUsd, 2),
      'pricing.amountDueUsd': 0,
      updatedAt: timestamp,
    });

    return { order: current, dueUsd, alreadyPaid: false };
  });

  if (txOutcome.alreadyPaid) {
    return getOrder(orderId);
  }

  const order = txOutcome.order;
  const dueUsd = txOutcome.dueUsd;

  await Promise.all([
    addEvent({
      orderId,
      type: 'payment_verified',
      message: `Pagada con RefillCoins ($${dueUsd.toFixed(2)}).`,
      status: 'paid',
      actor: 'customer',
      actorUid: user.uid,
    }),
    audit.record({
      action: audit.ACTIONS.ORDER_PAYMENT_VERIFIED,
      actorUid: user.uid,
      actorEmail: user.email,
      targetType: 'order',
      targetId: orderId,
      summary: `Orden ${order.code} pagada con RefillCoins ($${dueUsd.toFixed(2)}).`,
      data: { dueUsd },
    }),
    decrementOrderStock(order),
    order.pricing.couponCode
      ? couponsService.consume(order.pricing.couponCode, {
          orderId,
          reservationKeys: order.pricing.couponReservationKeys,
        })
      : Promise.resolve(),
    sendOrderEmail('payment_verified', orderId),
  ]);

  if (hasAutoItems(order)) {
    await dispatchService.dispatchOrder(orderId);
  } else {
    await dispatchService.prepareManualOrder(orderId);
  }

  return getOrder(orderId);
}


export async function cancelOrder(user: AuthUser, orderId: string): Promise<Order> {
  const order = await getOrderFor(orderId, user);

  const outcome = await executeOrderRefundTx({
    orderId,
    allowedStatuses: ['awaiting_payment', 'payment_rejected'],
    targetStatus: 'cancelled',
    motivo: `Orden ${order.code} cancelada`,
    actorUid: user.uid,
    toWallet: true,
    amountMode: 'applied_and_partial',
  });

  if (!outcome.statusChanged) {
    throw failedPrecondition('Esta orden ya no se puede cancelar.');
  }

  const refunded = outcome.refundedAmountUsd;
  if (outcome.order.pricing?.couponCode && typeof couponsService.releaseReservation === 'function') {
    await couponsService
      .releaseReservation(outcome.order.pricing.couponCode, {
        orderId,
        reservationKeys: outcome.order.pricing.couponReservationKeys,
      })
      .catch(() => undefined);
  }

  await addEvent({
    orderId,
    type: 'cancelled',
    message: refunded > 0
      ? `Orden cancelada. Se devolvieron $${refunded.toFixed(2)} a tu saldo.`
      : 'Orden cancelada por el cliente.',
    status: 'cancelled',
    actor: order.uid === user.uid ? 'customer' : 'admin',
    actorUid: user.uid,
  });

  return getOrder(orderId);
}

/** Reintento de despacho lanzado desde el panel. */
export async function retryDispatch(actor: AuthUser, orderId: string): Promise<Order> {
  const order = await getOrder(orderId);

  if (!hasAutoItems(order)) {
    throw failedPrecondition('Sólo las órdenes automáticas se pueden reintentar.');
  }
  if (!['in_review', 'failed', 'paid', 'dispatching'].includes(order.status)) {
    throw failedPrecondition('Esta orden no está en un estado que permita reintentar.');
  }

  const pendingCalls = (order.dispatch?.calls ?? []).filter(
    (c) => c.status !== 'success' && c.status !== 'processing'
  );
  for (const call of pendingCalls) {
    const resolved = dispatchService.resolveCallTargetIds(order, call);
    if (resolved.playerId.includes(',')) {
      throw invalidArgument(
        `Llamada #${call.index + 1}: ${dispatchService.MULTIPLE_PLAYER_IDS_ERROR_MESSAGE}`
      );
    }
  }

  await audit.record({
    action: audit.ACTIONS.ORDER_RETRIED,
    actorUid: actor.uid,
    actorEmail: actor.email,
    targetType: 'order',
    targetId: orderId,
    summary: `Reintento manual del despacho de la orden ${order.code}.`,
  });

  await dispatchService.dispatchOrder(orderId, { actorUid: actor.uid, isRetry: true });
  return getOrder(orderId);
}

/** Reintento individual de una única llamada de un combo desde el panel. */
export async function retryDispatchCall(
  actor: AuthUser,
  orderId: string,
  callIndex: number
): Promise<{ order: Order; call: DispatchCallResult | null; message: string }> {
  if (!Number.isInteger(callIndex) || callIndex < 0) {
    throw invalidArgument('Índice de llamada inválido.');
  }

  const order = await getOrder(orderId);

  if (!hasAutoItems(order)) {
    throw failedPrecondition('Sólo las órdenes automáticas se pueden reintentar.');
  }
  if (
    order.status === 'cancelled' ||
    order.status === 'refunded' ||
    order.status === 'completed' ||
    Boolean(order.refundedAt) ||
    order.pricing?.walletRefunded === true ||
    !['in_review', 'failed', 'paid', 'dispatching'].includes(order.status)
  ) {
    throw failedPrecondition('Esta orden no está en un estado que permita reintentar.');
  }

  const targetCall = order.dispatch?.calls?.find((c) => c.index === callIndex);
  if (targetCall) {
    const resolved = dispatchService.resolveCallTargetIds(order, targetCall);
    if (resolved.playerId.includes(',')) {
      throw invalidArgument(
        `Llamada #${callIndex + 1}: ${dispatchService.MULTIPLE_PLAYER_IDS_ERROR_MESSAGE}`
      );
    }
  }

  const outcome = await dispatchService.dispatchOrder(orderId, {
    actorUid: actor.uid,
    isRetry: true,
    callIndex,
  });

  await audit.record({
    action: audit.ACTIONS.ORDER_RETRIED,
    actorUid: actor.uid,
    actorEmail: actor.email,
    targetType: 'order',
    targetId: orderId,
    summary: `Reintento individual de llamada #${callIndex + 1} de la orden ${order.code}.`,
    data: { callIndex, status: outcome.status },
  });

  const updated = await getOrder(orderId);
  return {
    order: updated,
    call: updated.dispatch.calls.find((c) => c.index === callIndex) ?? null,
    message: outcome.message,
  };
}

/** Cierre manual: el admin entregó el producto por fuera del API. */
export async function markCompleted(
  actor: AuthUser,
  orderId: string,
  note: string | null
): Promise<Order> {
  const orderRef = orders().doc(orderId);

  const txResult = await db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) throw notFound('Orden no encontrada.');

    const current = { id: snap.id, ...snap.data() } as Order;
    if (current.status === 'completed') {
      return { order: current, changed: false, alreadyAccounted: true };
    }
    if (!['in_review', 'awaiting_manual', 'failed', 'dispatching'].includes(current.status)) {
      throw failedPrecondition(
        'Sólo se pueden completar manualmente órdenes en revisión o pendientes de entrega manual.'
      );
    }

    const alreadyAccounted = current.metricsAccounted === true;
    const timestamp = now();
    const updatedItems = isCartOrder(current)
      ? current.items!.map((item) =>
          item.status === 'refunded'
            ? item
            : { ...item, status: 'completed' as const, completedAt: item.completedAt ?? timestamp }
        )
      : undefined;
    tx.set(
      orderRef,
      {
        status: 'completed',
        estado: 'COMPLETADO',
        ...(updatedItems ? { items: updatedItems } : {}),
        metricsAccounted: true,
        reviewDeadline: null,
        providerError: null,
        adminNote: note ?? current.adminNote,
        dispatch: { ...current.dispatch, completedAt: timestamp, lastError: null },
        updatedAt: timestamp,
      },
      { merge: true }
    );

    return {
      order: {
        ...current,
        ...(updatedItems ? { items: updatedItems } : {}),
        status: 'completed' as OrderStatus,
        estado: 'COMPLETADO' as const,
        metricsAccounted: true,
        reviewDeadline: null,
        providerError: null,
        adminNote: note ?? current.adminNote,
        dispatch: { ...current.dispatch, completedAt: timestamp, lastError: null },
        updatedAt: timestamp,
      },
      changed: true,
      alreadyAccounted,
    };
  });

  if (!txResult.changed) {
    return txResult.order;
  }

  const order = txResult.order;
  const isWhatsappGuest = isGuestWhatsappOrder(order);

  // El cliente recibe el mismo comprobante de entrega tanto si la despachó el
  // proveedor como si la completó el equipo a mano.
  await sendOrderEmail('delivered', orderId);

  await Promise.all([
    addEvent({
      orderId,
      type: 'completed_manually',
      message: note ? `Entregado manualmente: ${note}` : 'Entregado manualmente por el equipo.',
      status: 'completed',
      actor: 'admin',
      actorUid: actor.uid,
    }),
    !isWhatsappGuest
      ? notifications.notify({
          uid: order.uid,
          title: order.orderType === 'steam_gift' ? '¡Tu regalo de Steam fue enviado! 🎮' : '¡Tu recarga fue entregada! 🎮',
          body:
            order.orderType === 'steam_gift'
              ? `${order.steamGameName ?? order.productName} ya fue enviado a tu cuenta de Steam (Código ${order.steamFriendCode ?? order.playerId}).`
              : `${describeOrder(order)} ya está acreditado en ${order.playerId}.`,
          type: 'order',
          link: `/orden/${orderId}`,
        })
      : Promise.resolve(),
    !isWhatsappGuest
      ? pushNotifications.sendOrderPush(order, 'completed', {
          title: '✅ ¡Recarga completada!',
          body: `Tu orden ${order.code} (${describeOrder(order)}) ya fue entregada.`,
          type: 'order_completed',
          orderId,
          orderCode: order.code,
          route: `/orden/${orderId}`,
        })
      : Promise.resolve(),
    !txResult.alreadyAccounted && !isWhatsappGuest
      ? usersService.registerCompletedPurchase(order.uid, order.pricing.totalUsd)
      : Promise.resolve(),
    !txResult.alreadyAccounted
      ? incrementOrderGameSales(order)
      : Promise.resolve(),
    // Idempotente: si el despacho automático ya la devengó, ésta no hace nada.
    creatorsService.accrueCommission(order),
    !txResult.alreadyAccounted
      ? stats.trackEvent({ type: 'order_completed', order: { ...order, status: 'completed' } })
      : Promise.resolve(),
    audit.record({
      action: audit.ACTIONS.ORDER_COMPLETED_MANUALLY,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'order',
      targetId: orderId,
      summary: `Orden ${order.code} completada manualmente.`,
      data: { note },
    }),
  ]);

  return getOrder(orderId);
}

/** Completa una línea individual de una orden de carrito y cierra la orden si no quedan pendientes. */
export async function completeCartItem(
  actor: AuthUser,
  orderId: string,
  itemId: string,
  note: string | null
): Promise<Order> {
  const orderRef = orders().doc(orderId);

  const txResult = await db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) throw notFound('Orden no encontrada.');

    const current = { id: snap.id, ...snap.data() } as Order;
    if (!isCartOrder(current)) {
      throw failedPrecondition('Esta orden no es un carrito con múltiples líneas.');
    }
    if (!['awaiting_manual', 'in_review', 'failed', 'dispatching', 'paid'].includes(current.status)) {
      throw failedPrecondition(
        'Sólo se pueden completar ítems en órdenes pagadas pendientes de entrega o revisión.'
      );
    }

    const idx = current.items!.findIndex((item) => item.itemId === itemId);
    if (idx === -1) {
      throw notFound(`No existe la línea «${itemId}» en esta orden.`);
    }
    const targetItem = current.items![idx];
    if (targetItem.status === 'refunded') {
      throw failedPrecondition('Esta línea ya fue reembolsada.');
    }
    if (targetItem.status === 'completed') {
      return { order: current, changed: false, closedOrder: false, alreadyAccounted: current.metricsAccounted === true, itemName: targetItem.productName };
    }

    const timestamp = now();
    const updatedItems = current.items!.map((item) =>
      item.itemId === itemId
        ? { ...item, status: 'completed' as const, completedAt: timestamp }
        : item
    );

    const hasPendingManual = updatedItems.some(
      (i) => i.fulfillmentType === 'manual' && i.status === 'manual_pending'
    );
    const hasFailedCalls = (current.dispatch?.calls ?? []).some((c) => c.status === 'error');
    const hasProcessingCalls = (current.dispatch?.calls ?? []).some((c) => c.status === 'processing');
    const hasUnfinishedAuto = updatedItems.some(
      (i) => i.fulfillmentType === 'auto' && i.status !== 'completed' && i.status !== 'refunded'
    );

    const closedOrder =
      !hasPendingManual && !hasFailedCalls && !hasProcessingCalls && !hasUnfinishedAuto;
    const nextStatus: OrderStatus = closedOrder
      ? 'completed'
      : hasFailedCalls
        ? 'in_review'
        : hasProcessingCalls
          ? 'dispatching'
          : 'awaiting_manual';
    const nextEstado: OrderBusinessEstado = closedOrder ? 'COMPLETADO' : 'REVISION_MANUAL';
    const alreadyAccounted = current.metricsAccounted === true;

    const patch: Record<string, unknown> = {
      items: updatedItems,
      status: nextStatus,
      estado: nextEstado,
      adminNote: note ?? current.adminNote,
      updatedAt: timestamp,
    };
    if (closedOrder) {
      patch.metricsAccounted = true;
      patch.reviewDeadline = null;
      patch.providerError = null;
      patch.dispatch = { ...current.dispatch, completedAt: timestamp, lastError: null };
    }
    tx.set(orderRef, patch, { merge: true });

    return {
      order: {
        ...current,
        items: updatedItems,
        status: nextStatus,
        estado: nextEstado,
        ...(closedOrder
          ? {
              metricsAccounted: true,
              reviewDeadline: null,
              providerError: null,
              dispatch: { ...current.dispatch, completedAt: timestamp, lastError: null },
            }
          : {}),
        adminNote: note ?? current.adminNote,
        updatedAt: timestamp,
      },
      changed: true,
      closedOrder,
      alreadyAccounted,
      itemName: targetItem.productName,
    };
  });

  if (!txResult.changed) return txResult.order;

  const order = txResult.order;
  const isWhatsappGuest = isGuestWhatsappOrder(order);

  if (txResult.closedOrder) {
    await sendOrderEmail('delivered', orderId);
  }

  await Promise.all([
    addEvent({
      orderId,
      type: 'completed_manually',
      message: note
        ? `Línea «${txResult.itemName}» entregada manualmente: ${note}`
        : `Línea «${txResult.itemName}» entregada manualmente por el equipo.`,
      status: order.status,
      actor: 'admin',
      actorUid: actor.uid,
    }),
    txResult.closedOrder && !isWhatsappGuest
      ? notifications.notify({
          uid: order.uid,
          title: '¡Tu orden fue completada! 🎮',
          body: `${describeOrder(order)} ya fue entregada por completo.`,
          type: 'order',
          link: `/orden/${orderId}`,
        })
      : Promise.resolve(),
    txResult.closedOrder && !isWhatsappGuest
      ? pushNotifications.sendOrderPush(order, 'completed', {
          title: '✅ ¡Orden completada!',
          body: `Tu orden ${order.code} (${describeOrder(order)}) ya fue entregada.`,
          type: 'order_completed',
          orderId,
          orderCode: order.code,
          route: `/orden/${orderId}`,
        })
      : Promise.resolve(),
    txResult.closedOrder && !txResult.alreadyAccounted && !isWhatsappGuest
      ? usersService.registerCompletedPurchase(order.uid, order.pricing.totalUsd)
      : Promise.resolve(),
    txResult.closedOrder && !txResult.alreadyAccounted
      ? incrementOrderGameSales(order)
      : Promise.resolve(),
    txResult.closedOrder ? creatorsService.accrueCommission(order) : Promise.resolve(),
    txResult.closedOrder && !txResult.alreadyAccounted
      ? stats.trackEvent({ type: 'order_completed', order: { ...order, status: 'completed' } })
      : Promise.resolve(),
    audit.record({
      action: audit.ACTIONS.ORDER_COMPLETED_MANUALLY,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'order',
      targetId: orderId,
      summary: `Ítem ${itemId} de la orden ${order.code} completado manualmente${
        txResult.closedOrder ? ' (orden cerrada).' : '.'
      }`,
      data: { itemId, closedOrder: txResult.closedOrder, note },
    }),
  ]);

  return getOrder(orderId);
}

export interface RefundOrderOptions {
  actor?: AuthUser | null;
  toWallet?: boolean;
  note?: string | null;
}

/**
 * Única función para cancelar y reembolsar una orden pagada (usada por el
 * admin y por la tarea programada de 1 hora).
 *
 * - Corre en una transacción de Firestore leyendo el estado actual.
 * - Idempotente por `refund_${orderId}`, `order.refundedAt` y flag legacy
 *   `pricing.walletRefunded === true`.
 * - Sólo reembolsa si el estado está en `in_review` (o pagada sin entregar:
 *   `paid`, `dispatching`, `awaiting_manual`, `failed`). Si ya está
 *   `completed` o `cancelled`, no hace nada.
 * - Descripción fija en el movimiento: `"Reembolso de la orden RF-XXXXXX"`.
 */
export async function refundOrder(
  orderIdOrActor: string | AuthUser,
  motivoOrOrderId?: string | null,
  optionsArg?: RefundOrderOptions
): Promise<Order> {
  let orderId: string;
  let motivo: string | null;
  let actor: AuthUser | null = null;
  let toWallet = true;

  if (typeof orderIdOrActor === 'object' && orderIdOrActor !== null && 'uid' in orderIdOrActor) {
    actor = orderIdOrActor;
    orderId = String(motivoOrOrderId ?? '');
    motivo = optionsArg?.note ?? null;
    toWallet = optionsArg?.toWallet ?? true;
  } else {
    orderId = orderIdOrActor;
    motivo = motivoOrOrderId ?? optionsArg?.note ?? null;
    actor = optionsArg?.actor ?? null;
    toWallet = optionsArg?.toWallet ?? true;
  }

  const outcome = await executeOrderRefundTx({
    orderId,
    allowedStatuses: ['in_review', 'paid', 'dispatching', 'awaiting_manual', 'failed'],
    targetStatus: 'cancelled',
    motivo,
    actorUid: actor?.uid ?? null,
    toWallet,
    amountMode: 'full_order',
  });

  if (!outcome.statusChanged && outcome.refundedAmountUsd === 0) {
    return outcome.order;
  }

  const order = outcome.order;
  const creditedUsd = outcome.refundedAmountUsd;

  // La venta deja de existir: la comisión del creador también.
  await creatorsService.revertCommission(order);

  await Promise.all([
    addEvent({
      orderId,
      type: 'refunded',
      message:
        creditedUsd > 0
          ? `Orden cancelada. Reembolsado $${creditedUsd.toFixed(2)} al saldo del usuario${
              motivo ? ` (${motivo})` : ''
            }.`
          : `Orden cancelada${motivo ? `: ${motivo}` : '.'}`,
      status: 'cancelled',
      actor: actor ? 'admin' : 'system',
      actorUid: actor?.uid ?? null,
    }),
    !isGuestWhatsappOrder(order)
      ? notifications.notify({
          uid: order.uid,
          title: 'Orden cancelada y reembolsada',
          body:
            creditedUsd > 0
              ? `Acreditamos $${creditedUsd.toFixed(2)} a tu saldo por la orden ${order.code}.`
              : `Tu orden ${order.code} fue cancelada.`,
          type: 'order',
          link: `/orden/${orderId}`,
        })
      : Promise.resolve(),
    !isGuestWhatsappOrder(order)
      ? pushNotifications.sendOrderPush(order, 'cancelled', {
          title: `❌ Actualización en tu orden ${order.code}`,
          body:
            creditedUsd > 0
              ? `Tu orden ${order.code} fue cancelada y acreditamos $${creditedUsd.toFixed(2)} a tu saldo.`
              : `Tu orden ${order.code} fue cancelada.`,
          type: 'order_cancelled',
          orderId,
          orderCode: order.code,
          route: `/orden/${orderId}`,
        })
      : Promise.resolve(),
    stats.trackEvent({ type: 'order_refunded', order }),
    audit.record({
      action: audit.ACTIONS.ORDER_REFUNDED,
      actorUid: actor?.uid ?? null,
      actorEmail: actor?.email ?? null,
      targetType: 'order',
      targetId: orderId,
      summary: `Orden ${order.code} cancelada${
        creditedUsd > 0 ? ` y reembolsada ($${creditedUsd.toFixed(2)})` : ''
      }.`,
      data: { amountUsd: creditedUsd, note: motivo },
    }),
  ]);

  return getOrder(orderId);
}

/**
 * Cancela y reembolsa automáticamente las órdenes `in_review` cuyo plazo de
 * revisión (`reviewDeadline`) ya venció (1 hora).
 *
 * Procesa por lotes con `try/catch` individual para que un fallo puntual no
 * frene el resto del lote.
 */
export async function refundStaleReviewOrders(limit = 50): Promise<number> {
  const snap = await orders()
    .where('status', '==', 'in_review')
    .where('reviewDeadline', '<=', now())
    .limit(limit)
    .get();

  if (snap.empty) return 0;

  let processed = 0;
  for (const doc of snap.docs) {
    try {
      const order = { id: doc.id, ...doc.data() } as Order;

      // Si es una orden automática con llamadas al proveedor, consultamos en vivo con el proveedor
      // antes de tomar cualquier decisión de reembolso.
      if (order.fulfillment === 'auto' && (order.dispatch?.calls?.length ?? 0) > 0) {
        const checkResult = await dispatchService.checkOrderProviderStatus(doc.id, 'system');

        // a) Si el proveedor reporta que ya se completó:
        if (checkResult.orderStatus === 'completed' || checkResult.calls.every((c) => c.status === 'completed')) {
          log.info('Orden en revisión vencida completada por proveedor en vivo (no reembolsada)', {
            orderId: doc.id,
            code: order.code,
          });
          continue;
        }

        // b) Si el proveedor reporta que SIGUE procesando (en cola activa):
        const isStillProcessing = checkResult.calls.some((c) => c.status === 'processing');
        if (isStillProcessing) {
          log.warn('Orden en revisión vencida SIGUE en proceso en proveedor: NO se auto-reembolsa', {
            orderId: doc.id,
            code: order.code,
          });
          const isCentralOne =
            isCentralOneProvider(order.provider) ||
            checkResult.calls.some((c) => isCentralOneProvider(c.provider));
          const nextEstado = isCentralOne
            ? 'DESPACHANDO_CENTRAL_ONE'
            : 'DESPACHANDO_MANUAL';

          await orders().doc(doc.id).update({
            status: 'dispatching',
            estado: nextEstado,
            reviewDeadline: minutesFromNow(60),
            updatedAt: now(),
          });
          await addEvent({
            orderId: doc.id,
            type: 'in_review',
            message: 'Tiempo de 1h alcanzado pero la recarga sigue en cola en el proveedor. Permanece en seguimiento.',
            status: 'dispatching',
            actor: 'system',
          });
          continue;
        }

        // c) SOLO si todas las llamadas están confirmadas como fallida o not_found.
        //    Un proveedor que no se pudo consultar (sin llave, red caída) o un
        //    POST de Central One que pudo haber entrado vuelven como `unknown`,
        //    nunca como `not_found`: no se reembolsa a ciegas.
        const allFailedOrNotFound = checkResult.calls.every(
          (c) => c.status === 'failed' || c.status === 'not_found'
        );

        if (!allFailedOrNotFound) {
          log.warn('Orden en revisión con estado ambiguo en proveedor; manteniendo en revisión manual sin reembolsar', {
            orderId: doc.id,
            code: order.code,
          });
          await orders().doc(doc.id).update({
            reviewDeadline: minutesFromNow(30),
            updatedAt: now(),
          });
          continue;
        }
      }

      await refundOrder(doc.id, 'Tiempo de revisión manual agotado (1 hora)');
      processed += 1;
    } catch (error) {
      log.warn('No se pudo reembolsar una orden en revisión vencida', {
        orderId: doc.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  log.info('Órdenes en revisión vencidas procesadas', { count: processed });
  return processed;
}

export async function setAdminNote(
  actor: AuthUser,
  orderId: string,
  note: string
): Promise<Order> {
  await orders().doc(orderId).set({ adminNote: note, updatedAt: now() }, { merge: true });
  await audit.record({
    action: audit.ACTIONS.ORDER_NOTE_UPDATED,
    actorUid: actor.uid,
    actorEmail: actor.email,
    targetType: 'order',
    targetId: orderId,
    summary: 'Nota interna actualizada.',
  });
  return getOrder(orderId);
}

/**
 * Marca como expiradas las órdenes que nunca se pagaron.
 *
 * La ejecuta la tarea programada. Incluye `payment_rejected` a propósito: una
 * orden con la referencia rechazada seguía viva para siempre y ocupaba cupo del
 * tope de órdenes abiertas, que es justo lo que dejaba al cliente bloqueado.
 *
 * No se hace en lote porque cada orden puede tener saldo que devolver, y eso
 * exige una transacción por usuario.
 */
export async function expireStaleOrders(limit = 200): Promise<number> {
  const snap = await orders()
    .where('status', 'in', ['awaiting_payment', 'payment_rejected'])
    .where('expiresAt', '<', now())
    .limit(limit)
    .get();

  if (snap.empty) return 0;

  for (const doc of snap.docs) {
    try {
      await expireOrder({ id: doc.id, ...doc.data() } as Order);
    } catch (error) {
      log.warn('No se pudo caducar una orden', {
        orderId: doc.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  log.info('Órdenes expiradas', { count: snap.size });
  return snap.size;
}
