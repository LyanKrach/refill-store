/**
 * Modelos de dominio (espejo de `functions/src/types/models.ts`).
 *
 * Diferencia importante: aquí las fechas pueden llegar en tres formas distintas
 * según por dónde vengan los datos:
 *   - `{ _seconds, _nanoseconds }`  → JSON serializado por el Admin SDK (la API).
 *   - `Timestamp` del SDK web       → suscripciones en tiempo real a Firestore.
 *   - `number`                      → milisegundos, en algunos campos calculados.
 * Por eso `TimestampLike` es una unión y siempre se lee con `toMillis()` de
 * `lib/format.ts`, nunca accediendo a los campos directamente.
 */

export type TimestampLike =
  | { _seconds: number; _nanoseconds: number }
  | { seconds: number; nanoseconds: number }
  | { toMillis: () => number; toDate: () => Date }
  | number
  | string
  | null;

// ---------------------------------------------------------------------------
// Juegos y productos
// ---------------------------------------------------------------------------

/** Un dato que el juego le pide al comprador (ID, Zone ID, correo, clave…). */
export interface PlayerField {
  key: string;
  label: string;
  /** Regex como cadena. */
  pattern: string;
  help: string;
  placeholder: string;
  /** `select` = lista cerrada (`options`) que declara Central One en `target_schema`. */
  type: 'text' | 'number' | 'email' | 'password' | 'select';
  /** Valores permitidos cuando `type` es `select`. */
  options?: PlayerFieldOption[];
  /** Campo del proveedor al que se copia. `null` = sólo para entrega manual. */
  providerField: 'player_id' | 'player_id2' | null;
  required: boolean;
  /** Contraseñas: no se guardan como acceso rápido ni se muestran en listas. */
  sensitive: boolean;
}

/** Una opción de un campo `select`: `value` viaja al proveedor, `label` se muestra. */
export interface PlayerFieldOption {
  value: string;
  label: string;
}

export const DEFAULT_PLAYER_FIELD: PlayerField = {
  key: 'playerId',
  label: 'ID de Jugador',
  pattern: '^\\d{8,12}$',
  help: 'El ID tiene entre 8 y 12 dígitos, sólo números.',
  placeholder: 'Ej: 3363122817',
  type: 'number',
  providerField: 'player_id',
  required: true,
  sensitive: false,
};

export interface GameCurrencyVariant {
  key: string;
  label: string;
  imageUrl?: string | null;
  emoji?: string | null;
  keywords?: string[];
}

export interface Game {
  id: string;
  name: string;
  shortName: string;
  apiGameId: number | string;
  apiGameType: string;
  provider?: string;
  providerFamily?: 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia';
  requiresPlayerData?: boolean;
  /** Creado a mano desde el panel; la sincronización no lo toca. */
  manual?: boolean;
  region?: string | null;
  regionCode?: string | null;
  regionLabel?: string | null;
  regionBadge?: string | null;
  isRegionRestricted?: boolean | null;
  regionWarning?: string | null;
  platform?: string | null;
  productCount?: number;
  minPriceUsd?: number | null;
  currencyLabel: string;
  currencyIcon: string;
  currencyIconUrl: string;
  extraCurrencies?: GameCurrencyVariant[];
  /** La API siempre lo devuelve resuelto; puede faltar en datos muy antiguos. */
  playerFields: PlayerField[];
  /** `false` = el proveedor acepta cualquier ID y cobra igual. */
  validatesPlayerId: boolean;
  playerIdLabel: string;
  playerIdPattern: string;
  playerIdHelp: string;
  howToFindId: string[];
  logoUrl: string;
  coverUrl: string;
  accentColor: string;
  accentColorSecondary: string;
  active: boolean;
  sortOrder: number;
  /** Total de compras completadas históricas asociadas a este juego/gift card. */
  salesCount?: number;
  providerSyncedAt?: TimestampLike;
  /** El proveedor ya no lo ofrece; oculto, no borrado. */
  providerRemoved?: boolean;
  /** Por qué lo ocultó la sincronización. `null` = no lo ocultó ella. */
  hiddenReason?: GameHiddenReason | null;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

/** `provider_removed` = Central One dejó de ofrecerlo; `provider_migrated` = migrado de proveedor; `out_of_stock` = sin paquetes disponibles. */
export type GameHiddenReason = 'provider_removed' | 'provider_migrated' | 'out_of_stock';

export type PaymentMethod = 'pagomovil_bdv' | 'transfer' | 'binance_pay' | 'wallet';

export type FulfillmentType = 'auto' | 'manual' | 'instant_inventory';

export type AccountInventoryStatus = 'available' | 'in_use' | 'disabled' | 'delivered';

export interface AccountInventoryItem {
  id: string;
  productId?: string | null;
  serviceName: string;
  email: string;
  password: string;
  emailPassword: string | null;
  assignedTo: string | null;
  notes: string | null;
  status: AccountInventoryStatus;
  wasDelivered?: boolean;
  orderId: string | null;
  orderCode: string | null;
  deliveredAt: TimestampLike | null;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
  createdBy: string | null;
}

export interface DeliveredAccount {
  email: string;
  password: string;
  emailPassword: string | null;
  notes: string | null;
  deliveredAt: TimestampLike | null;
}

/**
 * Qué pasa con una entrega manual después de que el cliente paga.
 *
 * Antes todas empujaban al cliente a WhatsApp, porque no había otra forma de
 * enterarse de que alguien había pagado algo manual. Con los avisos de Telegram
 * ya no hace falta: el cliente se queda tranquilo en la tienda y el equipo se
 * entera igual.
 *
 *  - `notify`   Nada que hacer para el cliente: se le avisa por notificación y
 *               por correo cuando quede lista. Es el comportamiento por defecto.
 *  - `whatsapp` Se le ofrece el botón para abrir el chat, como antes. Para
 *               productos donde hace falta coordinar algo con él.
 *  - `phone`    Se le pide el teléfono al comprar y llega en el aviso al equipo,
 *               para que sea la tienda quien escriba. Mejor que `whatsapp`
 *               cuando el cliente no tiene por qué dar el primer paso.
 */
export type ManualFlow = 'notify' | 'whatsapp' | 'phone';

export type ProductKind = 'package' | 'combo' | 'special' | 'level_up';

export interface DispatchCall {
  /** ID de oferta del proveedor (numérico o string). */
  packageId: number | string;
  quantity: number;
  /**
   * Juego del proveedor para ESTA llamada. `null` = el del juego.
   *
   * El proveedor vende el mismo diamante desde varias «tiendas» a precios
   * distintos, y no siempre gana la misma: hoy «Free fire» es la más barata en
   * todo menos en el 520, donde gana «Free fire 20%». Sin esto habría que
   * elegir una sola para todo el juego y pagar de más en algún paquete.
   */
  providerGameId?: number | string | null;
  provider?: string;
  /** Claves de `target_payload` de Central One. `[]` = gift card, sin datos del jugador. */
  targetFields?: string[];
}

export interface Product {
  id: string;
  gameId: string;
  sku: string;
  name: string;
  description: string;
  fulfillment: FulfillmentType;
  manualFlow: ManualFlow;
  kind: ProductKind;
  subcategory?: 'uc' | 'wow' | 'special' | null;
  amount: number;
  bonus: number;
  costUsd: number;
  priceUsd: number;
  pricingMode?: ProductPricingMode | null;
  fixedProfitUsd?: number | null;
  compareAtUsd: number | null;
  calls: DispatchCall[];
  imageUrl: string;
  badge: string | null;
  active: boolean;
  featured: boolean;
  sortOrder: number;
  stock: number | null;
  inStock?: boolean;
  availability?: 'in_stock' | 'out_of_stock';
  deliveryEtaMinutes: number;
  provider?: string;
  providerOfferId?: string | null;
  region?: string;
  regionCode?: string;
  regionLabel?: string;
  regionBadge?: string;
  isRegionRestricted?: boolean;
  regionWarning?: string;
  regionNotice?: string;
  isRegionLocked?: boolean;
  /** Copia de `calls[].targetFields`; sobrevive a que el panel reemplace `calls`. */
  targetFields?: string[];
  /** Apagado a mano por el admin: la sincronización no lo vuelve a encender. */
  adminDisabled?: boolean;
  /** Precio fijado a mano: la sincronización sólo actualiza el costo. */
  priceLocked?: boolean;
  requiresDeliveryEmail?: boolean;
  isUnique?: boolean;
  stackable?: boolean;
  maxOrderQuantity?: number | null;
  /** El proveedor ya no lo ofrece; oculto por la sincronización. */
  providerRemoved?: boolean;
  providerSyncedAt?: TimestampLike;
  /** Pase o subida de nivel de Central One añadido a un juego base. */
  centralOneExtra?: boolean;
  centralOneLinkedAt?: TimestampLike;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

/** Producto tal como lo devuelve el catálogo público (sin costo ni `calls`). */
export interface PublicProduct {
  id: string;
  gameId: string;
  sku: string;
  name: string;
  description: string;
  fulfillment: FulfillmentType;
  manualFlow: ManualFlow;
  kind: ProductKind;
  subcategory?: 'uc' | 'wow' | 'special' | null;
  /**
   * Proveedor del despacho cuando difiere del juego (p. ej. la subida de
   * nivel de Central One dentro de un juego base). El catálogo
   * público ya lo devolvía; se tipa para limitar la cantidad en la compra.
   */
  provider?: string;
  /**
   * Extra de Free Fire que la sincronización de Central One añadió a un juego
   * base: como el catálogo de Central One, se compra de a una unidad.
   */
  centralOneExtra?: boolean;
  amount: number;
  bonus: number;
  priceUsd: number;
  priceBs: number;
  compareAtUsd: number | null;
  imageUrl: string;
  badge: string | null;
  region?: string;
  regionCode?: string;
  regionLabel?: string;
  regionBadge?: string;
  isRegionRestricted?: boolean;
  regionWarning?: string;
  regionNotice?: string;
  isRegionLocked?: boolean;
  active: boolean;
  featured: boolean;
  sortOrder: number;
  stock: number | null;
  inStock?: boolean;
  availability?: 'in_stock' | 'out_of_stock';
  deliveryEtaMinutes: number;
  requiresDeliveryEmail?: boolean;
  isUnique?: boolean;
  stackable?: boolean;
  maxOrderQuantity?: number | null;
  availableStock?: number | null;
}

// ---------------------------------------------------------------------------
// Órdenes
// ---------------------------------------------------------------------------

export type OrderStatus =
  | 'awaiting_payment'
  | 'verifying'
  | 'payment_rejected'
  | 'paid'
  | 'dispatching'
  | 'awaiting_manual'
  | 'in_review'
  | 'completed'
  | 'failed'
  | 'refunded'
  | 'cancelled'
  | 'expired';

/**
 * Estado de una llamada al proveedor.
 *
 * `processing` es el caso que se pasaba por alto: el proveedor responde HTTP
 * 202 «your request has been submited, please check transaction for status» y
 * termina la recarga minutos después. Eso NO es un fallo, y sobre todo NO se
 * puede reintentar: el pedido ya está puesto y repetirlo cobraría dos veces.
 * Se resuelve consultando el estado al proveedor.
 */
export type DispatchCallStatus = 'pending' | 'processing' | 'success' | 'error';

export type OrderChannel = 'WEB' | 'WHATSAPP';

export type OrderBusinessEstado =
  | 'PAGO_VALIDADO'
  | 'DESPACHANDO_CENTRALONE'
  | 'DESPACHANDO_CENTRAL_ONE'
  | 'DESPACHANDO_MANUAL'
  | 'COMPLETADO'
  | 'ENTREGA_PARCIAL_COMBO'
  | 'REVISION_MANUAL';

export interface OrderSubOrden {
  product_id: number | string;
  package_id?: number | string;
  exito: boolean;
  order_id: string | null;
  status: string | null;
  error: string | null;
  httpStatus?: number | null;
  timestamp: string;
}

export type OrderCartItemStatus =
  | 'pending'
  | 'processing'
  | 'manual_pending'
  | 'completed'
  | 'failed'
  | 'refunded';

export interface OrderCartItem {
  itemId: string;
  gameId: string;
  gameName: string;
  productId: string;
  productName: string;
  productSku?: string;
  productAmount?: number | null;
  productBonus?: number | null;
  packageId: number | string | null;
  packageIds?: Array<number | string>;
  providerGameId?: number | string | null;
  providerFamily?: 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia';
  quantity: number;
  unitPriceUsd: number;
  unitCostUsd?: number;
  subtotalUsd: number;
  discountUsd: number;
  totalUsd: number;
  costUsd?: number;
  profitUsd?: number;
  fulfillmentType: 'auto' | 'manual';
  provider: string;
  manualFlow?: ManualFlow | null;
  playerId: string;
  serverId: string | null;
  playerNickname: string | null;
  playerFields?: Record<string, string>;
  deliveryEmail?: string | null;
  contactPhone?: string | null;
  manualData?: Record<string, string> | null;
  status: OrderCartItemStatus;
  completedAt?: TimestampLike | null;
}

export interface DispatchCallResult {
  packageId: number | string;
  quantity?: number;
  itemId?: string | null;
  gameId?: string | null;
  productId?: string | null;
  providerFamily?: 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia' | null;
  /** Juego del proveedor con el que se envió. `null` = el del juego. */
  providerGameId?: number | string | null;
  provider?: string;
  /** `targetFields` congelados al crear la orden. */
  targetFields?: string[];
  /** Player ID / Server ID / Nickname individual de esta llamada (combos multi-cuenta). */
  playerId?: string | null;
  serverId?: string | null;
  playerNickname?: string | null;
  costUsd?: number | null;
  deliveredCodes?: string[];
  providerReceipt?: string | null;
  deliveredAccount?: DeliveredAccount | null;
  index: number;
  status: DispatchCallStatus;
  /** Ojo: el proveedor también devuelve `order_id` cuando la recarga falla. */
  providerOrderId: string | null;
  providerStatus: string | null;
  playerName: string | null;
  /** Referencia del proveedor, para reclamar una entrega. */
  providerReference: string | null;
  error: string | null;
  /** Código HTTP y cuerpo crudo de la respuesta, para diagnosticar fallos. */
  httpStatus: number | null;
  providerResponse: Record<string, unknown> | null;
  attempts: number;
  completedAt: TimestampLike;
}

export interface OrderPricing {
  unitUsd: number;
  quantity: number;
  subtotalUsd: number;
  discountUsd: number;
  totalUsd: number;
  /** Saldo a favor descontado del total. */
  walletAppliedUsd: number;
  /** Lo que queda por transferir. `0` = pagada íntegra con saldo. */
  amountDueUsd: number;
  rate: number;
  totalBs: number;
  couponCode: string | null;
  creatorCode: string | null;
  /** Sólo presente para staff. */
  costUsd?: number;
  profitUsd?: number;
  /** Excedente / sobrante pagado en Bs (informativo; no altera profitUsd). */
  overpaymentBs?: number | null;
  /** Marca si el saldo descontado ya fue devuelto tras fallar la orden. */
  walletRefunded?: boolean;
}

export interface OrderPayment {
  method: PaymentMethod;
  reference: string | null;
  /** Monto real que reporta el banco; puede diferir del total por la tolerancia. */
  reportedAmountBs: number | null;
  /**
   * Pagos parciales ya acreditados a esta orden, en orden de llegada.
   *
   * Existe porque alguien que transfiere de menos no puede quedarse sin la
   * plata ni sin la orden: en vez de rechazar y obligarle a empezar de cero
   * —perdiendo lo transferido y la tasa a la que compró—, el pago se guarda y
   * la orden pasa a pedir sólo lo que falta. Cuando la suma cubre el total, se
   * despacha una sola vez.
   */
  partials: Array<{
    reference: string;
    amountBs: number;
    verifiedAt: TimestampLike;
  }>;
  /** Suma de `partials`, en bolívares. Denormalizado para no recalcularlo. */
  paidBs: number;

  verifiedAt: TimestampLike;
  verifiedBy?: string | null;
  pabiloVerified?: boolean;
  pabiloPaymentId?: string | null;
  bankReferenceId?: string | null;
  bankAccountId?: string | null;
  overpaymentBs?: number | null;
  pendingRefundBs?: number | null;
  alternateReferences?: string[];
  attempts: number;
  timeoutPendingRef?: string | null;
  timeoutPendingAt?: TimestampLike | null;
  providerResponse: Record<string, unknown> | null;
  bankSnapshot: {
    code: string;
    name: string;
    idNumber: string;
    phone: string;
    accountNumber?: string;
    accountType?: 'corriente' | 'ahorro';
    binancePayId?: string;
  };
}

export interface Order {
  id: string;
  sobranteBs?: number | null;
  isCartOrder?: boolean;
  items?: OrderCartItem[];
  code: string;
  uid: string;
  user: {
    email: string | null;
    displayName: string | null;
    photoURL: string | null;
  };
  gameId: string;
  gameName: string;
  providerGameId?: number | string | null;
  provider?: string;
  providerFamily?: 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia';
  productId: string;
  productName: string;
  productSku: string;
  fulfillment: FulfillmentType;
  playerId: string;
  playerId2: string | null;
  playerNickname?: string | null;
  /** Todos los datos que pidió el juego, por clave de campo. */
  playerFields: Record<string, string>;
  pricing: OrderPricing;
  payment: OrderPayment;
  dispatch: {
    calls: DispatchCallResult[];
    startedAt: TimestampLike;
    completedAt: TimestampLike;
    lastError: string | null;
  };
  deliveredCodes?: string[];
  providerReceipts?: string[];
  deliveredAccount?: DeliveredAccount | null;
  whatsappUrl: string | null;
  contactPhone: string | null;
  deliveryEmail?: string | null;
  customerPhone?: string | null;
  customerPhoneNormalized?: string | null;
  customerEmail?: string | null;
  customerName?: string | null;
  customerSource?: 'web' | 'whatsapp_registered' | 'whatsapp_guest';
  isGuestWhatsapp?: boolean;
  whatsappRawJid?: string | null;
  status: OrderStatus;
  reviewDeadline?: TimestampLike | null;
  providerError?: string | null;
  refundedAt?: TimestampLike | null;
  refundReason?: string | null;
  customerNote: string | null;
  /** Sólo presente para staff. */
  adminNote?: string | null;
  meta?: { ip: string | null; userAgent: string | null };
  /** Campos unificados de ventas, finanzas y canal (Web + RefillBot WhatsApp). */
  canal?: OrderChannel;
  origen?: OrderChannel;
  referencia?: string | null;
  clienteContacto?: string | null;
  chatJid?: string | null;
  userId?: string | null;
  juego?: string;
  paqueteNombre?: string;
  productIds?: Array<number | string>;
  montoBs?: number;
  tasaBcv?: number;
  montoUsd?: number;
  costoProveedorUsd?: number;
  gananciaNetaUsd?: number;
  tipoDespacho?: 'AUTOMATICO' | 'MANUAL';
  estado?: OrderBusinessEstado;
  subOrdenes?: OrderSubOrden[];
  metricsAccounted?: boolean;
  orderType?: 'steam_gift';
  steamAppId?: number;
  steamGameName?: string;
  steamPriceUsd?: number;
  steamFriendCode?: string;
  steamHeaderImage?: string | null;
  steamRegionConfirmed?: boolean;
  quotaDate?: string;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
  expiresAt: TimestampLike;
}

export interface SteamSearchResultItem {
  appId: number;
  name: string;
  image: string | null;
  steamPriceUsd: number | null;
  initialPriceUsd: number | null;
  discountPercent: number;
  isFree: boolean;
  priceUsd: number | null;
  priceBs: number | null;
}

export interface SteamSearchResponse {
  query: string;
  rate: number;
  items: SteamSearchResultItem[];
  cached: boolean;
}

export interface RecommendedSteamGiftCard {
  productId: string;
  gameId: string;
  gameName: string;
  region: string;
  name: string;
  nominalUsd: number;
  priceUsd: number;
  priceBs: number;
  imageUrl: string | null;
  checkoutPath: string;
  gamePath: string;
  coversFullPrice: boolean;
}

export interface SteamStatusResponse {
  enabled: boolean;
  dailyQuota: number;
  usedToday: number;
  remainingQuota: number;
  quotaDate: string;
  minGamePriceUsd: number;
  maxGamePriceUsd: number;
  deliveryEtaText: string;
  steamSenderHint: string;
  rate: number;
}

export interface SteamQuoteResponse {
  appId: number;
  name: string;
  image: string | null;
  shortDescription: string | null;
  steamUrl: string;
  isFree: boolean;
  steamPriceUsd: number | null;
  initialPriceUsd: number | null;
  discountPercent: number;
  priceUsd: number | null;
  priceBs: number | null;
  rate: number;
  enabled: boolean;
  canGiftDirect: boolean;
  reasonUnavailable: string | null;
  dailyQuota: number;
  usedToday: number;
  remainingQuota: number;
  quotaDate: string;
  minGamePriceUsd: number;
  maxGamePriceUsd: number;
  deliveryEtaText: string;
  steamSenderHint: string;
  recommendedGiftCard: RecommendedSteamGiftCard | null;
}

export interface OrderEvent {
  id: string;
  type: string;
  message: string;
  status: OrderStatus | null;
  actor: 'system' | 'customer' | 'admin';
  actorUid: string | null;
  data: Record<string, unknown> | null;
  createdAt: TimestampLike;
}

// ---------------------------------------------------------------------------
// Usuarios
// ---------------------------------------------------------------------------

export type UserRole = 'user' | 'staff' | 'admin';
export type UserTier =
  | 'hierro'
  | 'bronce'
  | 'plata'
  | 'oro'
  | 'platino'
  | 'esmeralda'
  | 'rubi'
  | 'diamante';

export type ApprovalStatus = 'approved' | 'pending' | 'rejected';

export type PhoneLinkStatus = 'pending' | 'verified' | 'conflict' | 'expired';

export interface PhoneLinkStartResponse {
  challengeId: string;
  code: string;
  expiresAt: string;
  waUrl: string;
}

export interface PhoneLinkStatusResponse {
  status: PhoneLinkStatus;
  phone: string | null;
  reason: string | null;
}

export interface UserProfile {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  phone: string | null;
  phoneNormalized?: string | null;
  phoneVerified?: boolean;
  phoneVerifiedAt?: TimestampLike | null;
  phoneVerifiedVia?: 'whatsapp_reverse' | null;
  role: UserRole;
  banned: boolean;
  bannedReason: string | null;
  approvalStatus?: ApprovalStatus;
  requireEmailVerification?: boolean;
  walletBalanceUsd: number;
  points: number;
  tier: UserTier;
  referralCode: string;
  referredBy: string | null;
  referralCount: number;
  stats: {
    totalOrders: number;
    completedOrders: number;
    totalSpentUsd: number;
    lastOrderAt: TimestampLike;
  };
  preferences: {
    notifyEmail: boolean;
    notifyOrderUpdates: boolean;
  };
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
  lastLoginAt: TimestampLike;
}

export interface RegistrationRequest {
  id: string;
  email: string;
  displayName: string | null;
  phone: string | null;
  uid: string | null;
  source: 'web_form' | 'auth_bypass';
  ip: string | null;
  userAgent: string | null;
  status: 'pending' | 'approved' | 'rejected';
  reviewedBy: string | null;
  reviewedAt: TimestampLike;
  blockedIp: string | null;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

export interface SavedPlayerId {
  id: string;
  gameId: string;
  playerId: string;
  /** Campos extra (Zone ID…). Nunca contiene contraseñas. */
  playerFields?: Record<string, string>;
  label: string;
  isDefault: boolean;
  createdAt: TimestampLike;
}

/** Movimiento del saldo a favor (`users/{uid}/wallet`). */
export interface WalletTransaction {
  id: string;
  type: 'credit' | 'debit';
  amountUsd: number;
  balanceAfterUsd: number;
  reason: string;
  orderId: string | null;
  orderCode: string | null;
  actorUid: string | null;
  createdAt: TimestampLike;
}

/** Aviso interno para el equipo. */
export interface AdminAlert {
  id: string;
  kind:
    | 'dispatch_failed'
    | 'manual_order'
    | 'new_ticket'
    | 'ticket_reply'
    | 'payment_rejected'
    | 'payment_review'
    | 'low_balance'
    | 'rate_stale'
    | 'provider_down'
    | 'test';
  severity: 'info' | 'warning' | 'critical';
  title: string;
  body: string;
  link: string | null;
  data: Record<string, unknown> | null;
  read: boolean;
  readAt: TimestampLike;
  delivery: {
    telegram: 'sent' | 'failed' | 'skipped';
    webhook: 'sent' | 'failed' | 'skipped';
  };
  createdAt: TimestampLike;
}

export interface UserNotification {
  id: string;
  title: string;
  body: string;
  type: 'order' | 'promo' | 'system';
  link: string | null;
  read: boolean;
  readAt: TimestampLike;
  createdAt: TimestampLike;
}


// ---------------------------------------------------------------------------
// Modales de la tienda
// ---------------------------------------------------------------------------

export type ModalFrequency = 'once' | 'daily' | 'always';
export type ModalPlacement = 'home' | 'store' | 'manual';
export type ModalAudience = 'web' | 'app' | 'both';

/** Ventana superpuesta que explica algo al cliente (cómo recargar, un aviso). */
export interface StoreModal {
  id: string;
  title: string;
  /** Cuerpo en texto. Cada línea se pinta como un paso. */
  body: string;
  videoUrl: string;
  /** Derivado en lectura (`GET /api/modals`): `true` si la URL original es un Short vertical (9:16). */
  videoIsShort?: boolean;
  imageUrl: string;
  ctaLabel: string;
  ctaUrl: string;
  scrollTarget?: string;
  active: boolean;
  frequency: ModalFrequency;
  placement: ModalPlacement;
  audience?: ModalAudience;
  sortOrder: number;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

// ---------------------------------------------------------------------------
// Cupones, configuración y soporte
// ---------------------------------------------------------------------------

export interface Coupon {
  code: string;
  description: string;
  type: 'percent' | 'fixed';
  value: number;
  minOrderUsd: number;
  maxDiscountUsd: number | null;
  usageLimit: number | null;
  usageCount: number;
  perUserLimit: number;
  validFrom: TimestampLike;
  validUntil: TimestampLike;
  gameIds: string[];
  productIds: string[];
  audience?: 'web' | 'app' | 'both';
  active: boolean;
  createdAt: TimestampLike;
  createdBy: string | null;
}

export interface BankInfo {
  code: string;
  name: string;
  idNumber: string;
  phone: string;
  holder: string;
}

export interface StoreNotice {
  id: string;
  text: string;
  highlightText?: string;
  badge?: string;
  badgeUrl?: string;
  icon?: string;
  iconUrl?: string;
  linkUrl?: string;
  linkText?: string;
  scrollTarget?: string;
  active: boolean;
}

export type MaintenanceSource = 'manual' | 'central_one_auto' | 'central_one_sync';

export interface CentralOneMaintenanceState {
  active: boolean;
  lastCheckedAt: TimestampLike | null;
  changedAt: TimestampLike | null;
  reason: string;
  httpStatus: number | null;
  consecutiveDown?: number;
  consecutiveUp?: number;
}

export interface PublicConfig {
  storeName: string;
  tagline: string;
  rate: number;
  bank: BankInfo;
  transfer: {
    enabled: boolean;
    code: string;
    name: string;
    idNumber: string;
    holder: string;
    accountNumber: string;
    accountType: 'corriente' | 'ahorro';
  };
  binancePay: { enabled: boolean; payId: string };
  whatsapp: { supportNumber: string };
  checkout: {
    referenceMinLength: number;
    referenceMaxLength: number;
    orderExpiryMinutes: number;
    amountTolerancePercent: number;
    maxVerifyAttempts: number;
    maxOpenOrdersPerUser: number;
    walletEnabled: boolean;
  };
  features: {
    maintenanceMode: boolean;
    maintenanceSource?: MaintenanceSource;
    autoSyncCentralOneMaintenance?: boolean;
    effectiveMaintenanceMode?: boolean;
    maintenanceMessage: string;
    couponsEnabled: boolean;
    referralsEnabled: boolean;
    creatorsEnabled: boolean;
    requireWhatsappPhoneVerification?: boolean;
  };
  centralOneMaintenance?: Pick<CentralOneMaintenanceState, 'active'> &
    Partial<Omit<CentralOneMaintenanceState, 'active'>>;
  announcement: {
    enabled: boolean;
    intervalSeconds: number;
    notices: StoreNotice[];
    /** Compatibilidad con clientes anteriores a los avisos rotativos. */
    text?: string;
    type?: 'info' | 'success' | 'warning';
  };
  contact: {
    email: string;
    instagram: string;
    telegram: string;
  };
  supportUrl: string;
  telegramSupportBotUsername?: string;
  supportChannelMode?: 'both' | 'whatsapp' | 'telegram';
  telegramSupportUrl?: string;
  chatbot?: ChatbotProfile;
  supportBot?: ChatbotProfile;
  /** Escalera de niveles, servida por el backend (ver `functions/src/lib/tiers.ts`). */
  tiers: TierDefinition[];
}

export interface ChatbotProfile {
  enabled: boolean;
  name: string;
  avatarUrl: string;
  welcomeMessage: string;
}

export type LoyaltyDiscountGroup = 'direct_game' | 'other';
export type ProductPricingMode = 'markup_pct' | 'fixed_profit_usd' | 'non_direct_tiered_profit';

export interface NonDirectPricingRule {
  enabled: boolean;
  underThresholdUsd: number;
  underThresholdProfitUsd: number;
  stepUsd: number;
  midBaseProfitUsd: number;
  midProfitPerStepUsd: number;
  highThresholdUsd: number;
  highProfitPerStepUsd: number;
}

/** Un escalón de la escalera de fidelidad, tal como lo publica el backend. */
export interface TierDefinition {
  tier: UserTier;
  label: string;
  minSpentUsd: number;
  discountPercent: number;
  otherProductsDiscountPercent: number;
  profile: string;
}

/** Configuración completa, sólo accesible desde el panel. */
export interface AppConfig extends Omit<PublicConfig, 'rate' | 'whatsapp' | 'supportUrl'> {
  rate: {
    value: number;
    source: 'manual' | 'auto';
    markupPercent: number;
    autoRefresh: boolean;
    updatedAt: TimestampLike;
    updatedBy: string | null;
  };
  whatsapp: { adminNumber: string; supportNumber: string };
  features: PublicConfig['features'] & {
    autoDispatchEnabled: boolean;
    manualProductsEnabled: boolean;
  };
  pricing: {
    defaultMarginPercent: number;
    roundToUsd: number;
    roundToBs: number;
  };
  email: {
    enabled: boolean;
    fromAddress: string;
    fromName: string;
    replyTo: string;
    onPaymentVerified: boolean;
    onDelivered: boolean;
    onDispatchFailed: boolean;
  };
  alerts: {
    enabled: boolean;
    telegramChatId: string;
    webhookUrl: string;
    notifyOnDispatchFailed: boolean;
    notifyOnManualOrder: boolean;
    notifyOnNewTicket: boolean;
    notifyOnPaymentRejected: boolean;
    lowBalanceThresholdUsd: number;
  };
  updatedAt: TimestampLike;
  updatedBy: string | null;
}

export type TicketStatus = 'open' | 'pending' | 'closed';

export interface Ticket {
  id: string;
  uid: string;
  userEmail: string | null;
  userName: string | null;
  subject: string;
  orderId: string | null;
  status: TicketStatus;
  lastMessagePreview: string;
  unreadForStaff: boolean;
  unreadForUser: boolean;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

export interface TicketMessage {
  id: string;
  body: string;
  authorUid: string;
  authorName: string | null;
  fromStaff: boolean;
  createdAt: TimestampLike;
}

export interface AuditLog {
  id: string;
  action: string;
  actorUid: string | null;
  actorEmail: string | null;
  targetType: string | null;
  targetId: string | null;
  summary: string;
  data: Record<string, unknown> | null;
  ip: string | null;
  createdAt: TimestampLike;
}

// ---------------------------------------------------------------------------
// Respuestas de la API
// ---------------------------------------------------------------------------

export interface CatalogResponse {
  rate: number;
  games: Game[];
  products: PublicProduct[];
  /** Conteo por familia. En portada se usa para el enlace «Ver todos». */
  familyCounts?: Partial<Record<'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia', number>>;
  nextCursor?: string | null;
  total?: number;
}

export interface ProductResponse {
  rate: number;
  game: Game;
  product: PublicProduct;
}

export interface GameCatalogResponse {
  game: Game;
  rate: number;
  products: PublicProduct[];
}

export interface PaymentInstructions {
  method: PaymentMethod;
  bank: OrderPayment['bankSnapshot'];
  /** Lo que queda por transferir, ya descontados los pagos parciales. */
  amountBs: number;
  totalBs: number;
  paidBs: number;
  partials: OrderPayment['partials'];
  amountUsd: number;
  totalUsd: number;
  walletAppliedUsd: number;
  rate: number;
  expiresAt: number;
  referenceMinLength: number;
  referenceMaxLength: number;
}

export interface CreateOrderResponse {
  order: Order;
  payment: PaymentInstructions;
}

/** Etiqueta legible de un campo del juego, para pintar los datos de una orden. */
export interface PlayerFieldLabel {
  key: string;
  label: string;
  sensitive: boolean;
}

export interface ManualWhatsappHandoff {
  code: string;
  category: string;
  productName: string;
  amountBs: number;
  amountUsd: number;
  referenceLast5: string;
  paymentVerified: boolean;
  deliveryEmail: string | null;
  whatsappUrl: string;
  message: string;
}

export interface VerifyPaymentResponse {
  order: Order;
  verified: boolean;
  message: string;
  whatsappUrl: string | null;
  handoff?: ManualWhatsappHandoff | null;
}

export type SupportedProofMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

export interface PaymentProofExtraction {
  reference: string;
  amount: string;
  bank: string;
  success: boolean;
}

export interface PricePreview {
  subtotalUsd: number;
  discountUsd: number;
  totalUsd: number;
  walletEnabled: boolean;
  walletBalanceUsd: number;
  walletAppliedUsd: number;
  amountDueUsd: number;
  totalBs: number;
  rate: number;
  tierPercent: number;
  tierDirectPercent?: number;
  tierOtherPercent?: number;
  tierDiscountUsd?: number;
  loyaltyDiscountGroup?: LoyaltyDiscountGroup;
  loyaltyBreakdown?: {
    directCount: number;
    otherCount: number;
    directSubtotalUsd: number;
    otherSubtotalUsd: number;
    directDiscountUsd: number;
    otherDiscountUsd: number;
    directPercent: number;
    otherPercent: number;
  };
  tier: UserTier;
  couponCode: string | null;
  couponError: string | null;
  creatorCode: string | null;
  creatorError: string | null;
  eligibleCouponItemIds?: string[];
  eligibleCouponGameIds?: string[];
  eligibleCouponSubtotalUsd?: number;
}

export interface MeResponse {
  profile: UserProfile;
  isAdmin: boolean;
  isStaff: boolean;
  unreadNotifications: number;
  recentOrders: Order[];
  tierDiscountPercent: number;
  tierOtherProductsDiscountPercent?: number;
  /** Deriva de tener ficha de creador activa; no es un rol. */
  isCreator: boolean;
}

export interface SeriesPoint {
  date: string;
  orders: number;
  completedOrders: number;
  failedOrders: number;
  revenueUsd: number;
  profitUsd: number;
  newUsers: number;
}

export interface AdminOverview {
  days: number;
  totals: {
    orders: number;
    completedOrders: number;
    failedOrders: number;
    rejectedPayments: number;
    revenueUsd: number;
    revenueBs: number;
    costUsd: number;
    profitUsd: number;
    newUsers: number;
    averageTicketUsd: number;
    conversionRate: number;
    byGame: Record<string, BreakdownEntry>;
    byProduct: Record<string, BreakdownEntry>;
  };
  counters: {
    totalUsers: number;
    pendingOrders: number;
    failedOrders: number;
    awaitingManual: number;
  };
  series: SeriesPoint[];
  trends: { revenue: number; orders: number; profit: number };
  rate: AppConfig['rate'];
  maintenanceMode: boolean;
}

export interface ProvidersStatus {
  pabilo: {
    configured: boolean;
    /** `false` si Pabilo ya no reconoce la cuenta bancaria configurada. */
    accountOk: boolean;
    message: string | null;
  };
  /** Opcional: un backend anterior a la migración no lo manda. */
  centralone?: CentralOneStatus;
}

export type ProviderDispatchMode = 'api_central_one' | 'manual';

export interface ProviderRecord {
  id: string;
  name: string;
  dispatchMode: ProviderDispatchMode;
  active: boolean;
  builtIn: boolean;
  notes: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** Fila del desglose: lo vendido de un juego o de un producto. */
export interface BreakdownEntry {
  orders: number;
  revenueUsd: number;
  costUsd: number;
  /** Ingreso menos el costo del proveedor: lo que realmente queda. */
  profitUsd: number;
}

export interface TopProductsResponse {
  products: Array<
    BreakdownEntry & {
      productId: string;
      name: string;
      gameId: string | null;
    }
  >;
  byGame: Record<string, BreakdownEntry>;
}

// ---------------------------------------------------------------------------
// Creadores de contenido
// ---------------------------------------------------------------------------

export interface Creator {
  uid: string;
  code: string;
  active: boolean;
  commissionPercent: number;
  discountPercent: number;
  displayName: string | null;
  email: string | null;
  notes: string | null;
  stats: {
    orders: number;
    salesUsd: number;
    pendingUsd: number;
    paidUsd: number;
    revertedUsd: number;
  };
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

export type CommissionStatus = 'pending' | 'paid' | 'reverted';

export interface CommissionEntry {
  orderId: string;
  orderCode: string;
  status: CommissionStatus;
  saleUsd: number;
  percent: number;
  amountUsd: number;
  gameId: string;
  gameName: string;
  productName: string;
  payoutId: string | null;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

/** Lo que ve el propio creador de su programa. */
export interface CreatorSummary {
  code: string;
  active: boolean;
  commissionPercent: number;
  discountPercent: number;
  stats: Creator['stats'];
}

// ---------------------------------------------------------------------------
// Central One: estado del proveedor y sincronización del catálogo
// ---------------------------------------------------------------------------

/** Bloque `centralone` de `GET /admin/providers/status`. */
export interface CentralOneStatus {
  configured: boolean;
  reachable: boolean;
  balanceUsd: number | null;
  heldUsd: number | null;
  message: string | null;
}

export type ProviderSyncTrigger = 'schedule' | 'admin' | 'manual';

export type ProviderSyncStatus = 'queued' | 'running' | 'done' | 'error';

/** Resumen de una sincronización del catálogo de Central One (fechas en ISO). */
export interface CentralOneSyncSummary {
  startedAt: string;
  finishedAt: string;
  /** Sólo una sync completa marca retirados y crea extras. */
  completed: boolean;
  aborted: string | null;
  itemsReceived: number;
  itemsMapped: number;
  skipped: Record<string, number>;
  gamesCreated: number;
  gamesUpdated: number;
  productsCreated: number;
  productsUpdated: number;
  gamesRemoved: number;
  productsRemoved: number;
  extrasCreated: string[];
  /** Extras de Free Fire activos cuyo costo en Central One ya alcanza su precio. */
  extrasAtLoss?: string[];
  freeFireLatamGameId: string | null;
  errors: string[];
}

/** Documento `providerSync/{id}` tal como lo devuelve la API del panel. */
export interface ProviderSync {
  id: string;
  provider: 'centralone';
  status: ProviderSyncStatus;
  trigger: ProviderSyncTrigger;
  actorUid: string | null;
  createdAt: TimestampLike;
  startedAt: TimestampLike;
  finishedAt: TimestampLike;
  summary: CentralOneSyncSummary | null;
  error: string | null;
}

// ---------------------------------------------------------------------------
// Control de Caja en Bs por Cuenta Bancaria (`bankLedger`)
// ---------------------------------------------------------------------------

export type BankLedgerType = 'inflow' | 'withdrawal' | 'reposition';

export type BankLedgerSource = 'web' | 'whatsapp' | 'manual_transfer' | 'withdrawal' | 'manual_reposition';

export type BcvRateSource = 'auto' | 'manual' | 'carry_forward';

export interface BcvRateRecord {
  dateKey: string;
  rate: number;
  source: BcvRateSource;
  updatedAt: TimestampLike;
  updatedBy: string | null;
  provider?: 'pabilo' | 'public' | null;
  carriedFromDateKey?: string | null;
}

export interface BankLedgerDailyBcvRow {
  dateKey: string;
  bcvRate: number | null;
  rateSource: BcvRateSource | null;
  carriedFromDateKey?: string | null;
  inflowBs: number;
  inflowUsd: number | null;
  withdrawalBs: number;
  netBs: number;
  inflowCount: number;
}

export interface BankLedgerUsdBcvSummary {
  valuationDate: string;
  valuationRate: number | null;
  valuationRateSource: BcvRateSource | null;
  valuationCarriedFromDateKey?: string | null;
  dailyBreakdown: BankLedgerDailyBcvRow[];
  allAtValuationDate: {
    totalInflowBs: number;
    totalInflowUsdAtDate: number | null;
    netBalanceBs: number;
    netBalanceUsdAtDate: number | null;
  };
  summedByDailyRate: {
    totalInflowBs: number;
    totalInflowUsdDailySum: number;
    exchangeDiffUsd: number | null;
    unresolvedDaysCount: number;
  };
}

export interface BankLedgerEntry {
  id: string;
  type: BankLedgerType;
  accountKey: string;
  bankCode: string;
  bankName: string;
  cedula: string;
  phone: string;
  amountBs: number;
  source: BankLedgerSource;
  orderId: string | null;
  orderCode: string | null;
  previousOrderId?: string | null;
  reference: string | null;
  note: string | null;
  bcvRateSnapshot?: number | null;
  createdAt: TimestampLike;
  updatedAt?: TimestampLike | null;
  createdBy: string | null;
}

export interface BankLedgerAccountSummary {
  accountKey: string;
  bankCode: string;
  bankName: string;
  cedula: string;
  phone: string;
  label: string;
  isActive: boolean;
  totalInflowBs: number;
  totalWithdrawalBs: number;
  netBalanceBs: number;
  todayInflowBs: number;
  webInflowCount: number;
  whatsappInflowCount: number;
  manualTransferInflowCount: number;
  withdrawalCount: number;
}

export interface BankLedgerQueryResult {
  activeAccountKey: string;
  selectedAccountKey: string;
  accounts: BankLedgerAccountSummary[];
  summary: BankLedgerAccountSummary;
  filteredInflowBs: number;
  filteredWithdrawalBs: number;
  movements: BankLedgerEntry[];
  usdBcvSummary: BankLedgerUsdBcvSummary;
}
