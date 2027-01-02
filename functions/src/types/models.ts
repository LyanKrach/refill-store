/**
 * Modelos de dominio de Refill Store.
 *
 * Este archivo se mantiene ESPEJO en `web/src/types/models.ts`. Si cambias algo
 * aquí, replícalo allá (no se comparte un paquete porque el bundle de Cloud
 * Functions sólo sube el directorio `functions/`).
 *
 * Las fechas se tipan como `TimestampLike` porque tanto el `Timestamp` del
 * Admin SDK como el del SDK web cumplen esa forma estructural.
 */

export interface TimestampLike {
  toMillis(): number;
  toDate(): Date;
}

// ---------------------------------------------------------------------------
// Juegos
// ---------------------------------------------------------------------------

/**
 * Un dato que el juego le pide al comprador.
 *
 * No todos los juegos se recargan con un solo número. Mobile Legends exige ID
 * **y** Zone ID (sin el segundo, el proveedor responde «Please insert Zone ID
 * into input2»), y los juegos que se gestionan a mano piden correo y contraseña
 * de la cuenta. Por eso el juego declara su lista de campos en lugar de tener
 * un único ID incrustado en el modelo.
 */
export interface PlayerField {
  /** Clave estable dentro de la orden. El primer campo siempre es `playerId`. */
  key: string;
  label: string;
  /** Regex (como string) que valida el valor. */
  pattern: string;
  /** Mensaje que se muestra cuando el valor no cumple el patrón. */
  help: string;
  placeholder: string;
  /**
   * Cómo se pinta el campo y qué teclado abre en el móvil.
   *
   * `select` = lista cerrada de valores (`options`). Central One la declara en
   * `target_schema` para campos como el servidor de algunos juegos: un valor
   * fuera de la lista lo rechaza el proveedor después de cobrar.
   */
  type: 'text' | 'number' | 'email' | 'password' | 'select';
  /** Valores permitidos cuando `type` es `select`, en el orden del proveedor. */
  options?: PlayerFieldOption[];
  /**
   * Campo del cuerpo de despacho al que se copia este valor.
   *
   * `player_id` es obligatorio para el proveedor y `player_id2` es el segundo
   * identificador (Zone ID). `null` = el dato sólo sirve para la gestión manual
   * y nunca viaja al API.
   */
  providerField: 'player_id' | 'player_id2' | null;
  required: boolean;
  /**
   * Dato sensible (contraseñas). No se escribe en la bitácora ni en el mensaje
   * de WhatsApp; sólo se guarda en la orden para que el equipo pueda entregarla.
   */
  sensitive: boolean;
}

/** Una opción de un campo `select`: `value` viaja al proveedor, `label` se muestra. */
export interface PlayerFieldOption {
  value: string;
  label: string;
}

/** Campo único por defecto: el ID numérico de toda la vida. */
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
  /** Slug legible usado como ID de documento: `free-fire`, `blood-strike`. */
  id: string;
  name: string;
  shortName: string;
  /** `game_id` o slug de familia que espera el proveedor. */
  apiGameId: number | string;
  /** `game_type` del proveedor: `freefire_id`, `dynamic`. */
  apiGameType: string;
  /** Proveedor que entrega este juego (`centralone`, `manual` o slug personalizado). Se congela al crear cada orden. */
  provider?: string;
  /** Familia que define cómo se agrupa y entrega el producto. */
  providerFamily?: 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia';
  /** Override opcional para el grupo de descuento de lealtad. */
  loyaltyDiscountGroup?: LoyaltyDiscountGroup | null;
  /** Las gift cards y keys se compran sin ID de jugador. */
  requiresPlayerData?: boolean;
  /**
   * Creado a mano desde el panel. Las sincronizaciones del catálogo nunca lo
   * reescriben.
   */
  manual?: boolean;
  /** Región/plataforma informadas por Central One para mostrarlas al cliente. */
  region?: string | null;
  regionCode?: string | null;
  regionLabel?: string | null;
  regionBadge?: string | null;
  isRegionRestricted?: boolean | null;
  regionWarning?: string | null;
  platform?: string | null;
  /** Resumen precalculado para que la portada no lea miles de productos. */
  productCount?: number;
  minPriceUsd?: number | null;
  /** IDs de ofertas de Central One vendibles del juego; permite ocultar categorías vacías al instante con /catalog vivo. */
  liveOfferIds?: string[];
  /** Cómo se llama la moneda del juego en la interfaz: Diamantes, Gold… */
  currencyLabel: string;
  currencyIcon: string;
  /** Imagen de la moneda. Si está vacía se cae al emoji de `currencyIcon`. */
  currencyIconUrl: string;
  /** Monedas adicionales para juegos con 2+ monedas (ej. PUBG Mobile `wow`, `tokens`, `crystals`). */
  extraCurrencies?: GameCurrencyVariant[];
  /**
   * Campos que se le piden al comprador, en orden.
   *
   * Vacío = juego antiguo; se reconstruye un único campo a partir de
   * `playerIdLabel`/`playerIdPattern`/`playerIdHelp`.
   */
  playerFields: PlayerField[];
  /**
   * `true` si el proveedor rechaza un ID inexistente.
   *
   * Sólo Free Fire lo hace (responde «Error de ID del jugador»). Los juegos
   * `dynamic` aceptan cualquier número y devuelven «completada»: el dinero se
   * gasta igual. Cuando esto es `false` la tienda exige confirmar el ID antes
   * de cobrar, porque un dígito mal escrito no se puede recuperar.
   */
  validatesPlayerId: boolean;
  /** Etiqueta del campo de ID: "ID de Jugador". Legado; ver `playerFields`. */
  playerIdLabel: string;
  /** Regex (como string) que valida el ID. Por defecto `^\\d{8,12}$`. */
  playerIdPattern: string;
  playerIdHelp: string;
  /** Pasos para que el jugador encuentre su ID dentro del juego. */
  howToFindId: string[];
  logoUrl: string;
  coverUrl: string;
  /** Color de acento en HEX, usado para los degradados de la tarjeta. */
  accentColor: string;
  accentColorSecondary: string;
  active: boolean;
  sortOrder: number;
  /** Total de compras completadas históricas asociadas a este juego/gift card. */
  salesCount?: number;
  /** Última vez que una sincronización del proveedor escribió este juego. */
  providerSyncedAt?: TimestampLike | null;
  /**
   * El proveedor ya no lo ofrece. Se oculta con `active: false` en vez de
   * borrarse porque las órdenes viejas lo citan.
   */
  providerRemoved?: boolean;
  /**
   * Por qué lo ocultó la sincronización. Sólo un juego oculto por
   * `provider_removed` se vuelve a mostrar solo cuando el proveedor lo
   * recupera; lo que apagó el admin no se toca.
   */
  hiddenReason?: GameHiddenReason | null;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

/**
 * Motivo con el que la sincronización ocultó un juego:
 *  - `provider_removed`  Central One dejó de ofrecerlo.
 *  - `provider_migrated` Retirado tras una migración de proveedor.
 *  - `out_of_stock`      Todos los paquetes del juego quedaron agotados o pausados.
 */
export type GameHiddenReason = 'provider_removed' | 'provider_migrated' | 'out_of_stock';

// ---------------------------------------------------------------------------
// Productos
// ---------------------------------------------------------------------------

/** Modalidad de entrega: `auto` despacha por API, `manual` va por WhatsApp. */

/**
 * Cómo transfiere el cliente su dinero.
 *
 * Ambos métodos entran a la MISMA cuenta y se verifican con la misma llamada a
 * Pabilo: la consulta busca por referencia sobre todos los movimientos de la
 * cuenta, sin filtrar por tipo (de hecho `movement_type` ni siquiera está
 * disponible para esta cuenta: la API lo rechaza). Guardar cuál usó el cliente
 * sirve para saber qué datos se le mostraron, no para verificar distinto.
 */
export type PaymentMethod = 'pagomovil_bdv' | 'transfer' | 'binance_pay' | 'wallet';

/** Datos de una cuenta para recibir pagos, tal como se le muestran al cliente. */
export interface BankAccountInfo {
  /** Código del banco, 4 dígitos (`0102`). */
  code: string;
  name: string;
  /** Cédula o RIF del titular. */
  idNumber: string;
  holder: string;
  /** Teléfono asociado. Sólo se usa en Pago Móvil. */
  phone: string;
  /** Número de cuenta de 20 dígitos. Sólo se usa en transferencia. */
  accountNumber: string;
  accountType: 'corriente' | 'ahorro';
}

/** Modalidad de entrega: `auto` despacha por API, `manual` va por WhatsApp, `instant_inventory` entrega cuenta del stock interno. */
export type FulfillmentType = 'auto' | 'manual' | 'instant_inventory';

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


/** Naturaleza comercial del producto (afecta cómo se pinta la tarjeta). */
export type ProductKind = 'package' | 'combo' | 'special' | 'level_up';

/**
 * Una llamada al API de despacho. Los combos se expresan como varias llamadas
 * en secuencia: 830+83 💎 = [{packageId: 3}, {packageId: 2}].
 */
export interface DispatchCall {
  /** ID de oferta del proveedor (numérico o alfanumérico). */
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
  /**
   * Claves de `target_payload` que pide Central One para esta oferta
   * (`target_fields` del catálogo). Con lista se manda exactamente eso; sin
   * ella el despacho cae a la heurística por juego. `[]` = gift card: sin
   * `target_payload`.
   */
  targetFields?: string[];
}

export interface Product {
  id: string;
  gameId: string;
  /** Código interno legible, p. ej. `FF-D-310`. */
  sku: string;
  name: string;
  description: string;
  fulfillment: FulfillmentType;
  /** Sólo aplica si `fulfillment` es `manual`. */
  manualFlow: ManualFlow;
  kind: ProductKind;
  /** Subcategoría opcional para separar variantes dentro de un mismo juego (ej. PUBG `uc` | `wow` | `special`). */
  subcategory?: 'uc' | 'wow' | 'special' | null;
  /** Cantidad base de moneda del juego (sin bono). */
  amount: number;
  /** Bono incluido. */
  bonus: number;
  /** Costo real que nos cobra el proveedor, en USD. Nunca se expone al cliente. */
  costUsd: number;
  /** Precio de venta al público, en USD. */
  priceUsd: number;
  /** Regla de precio: porcentaje sobre costo (`markup_pct`) o ganancia fija en USD (`fixed_profit_usd`). */
  pricingMode?: ProductPricingMode;
  /** Ganancia fija en USD cuando `pricingMode === 'fixed_profit_usd'`. */
  fixedProfitUsd?: number | null;
  /** Override opcional para el grupo de descuento de lealtad. */
  loyaltyDiscountGroup?: LoyaltyDiscountGroup | null;
  /** Precio tachado para mostrar descuento. `null` si no aplica. */
  compareAtUsd: number | null;
  /** Secuencia de llamadas al proveedor. Vacío en productos manuales. */
  calls: DispatchCall[];
  imageUrl: string;
  badge: string | null;
  active: boolean;
  featured: boolean;
  sortOrder: number;
  /** `null` = stock ilimitado. */
  stock: number | null;
  deliveryEtaMinutes: number;
  /** Proveedor efectivo del producto (`centralone`, `manual` o slug personalizado). */
  provider?: string;
  providerOfferId?: string | null;
  providerSku?: string | null;
  inStock?: boolean;
  availability?: 'in_stock' | 'out_of_stock';
  region?: string;
  regionCode?: string;
  regionLabel?: string;
  regionBadge?: string;
  isRegionRestricted?: boolean;
  regionWarning?: string;
  regionNotice?: string;
  isRegionLocked?: boolean;
  /**
   * Copia de `calls[].targetFields` a nivel de producto. Existe porque el PATCH
   * del panel reemplaza `calls` entero: si sólo viviera ahí, una edición de
   * precio dejaría la oferta sin saber qué datos mandar al proveedor.
   */
  targetFields?: string[];
  /**
   * El admin lo apagó a mano. La sincronización calcula `active` como
   * «disponible en el proveedor Y no apagado por el admin», así que esta
   * decisión sobrevive a cada sync.
   */
  adminDisabled?: boolean;
  /**
   * El admin fijó el precio a mano: la sincronización actualiza el costo pero
   * no el precio (salvo que el costo lo supere, para no vender a pérdida).
   */
  priceLocked?: boolean;
  /** El proveedor ya no lo ofrece; oculto por la sincronización, no borrado. */
  providerRemoved?: boolean;
  /** Pausa automática temporal cuando falla el despacho por falta de stock o línea caída. */
  providerPausedUntil?: TimestampLike | null;
  providerPauseReason?: string | null;
  consecutiveDispatchFailures?: number;
  /** Producto manual que exige correo destino del cliente (ej. Muse A tu correo). */
  requiresDeliveryEmail?: boolean;
  /** Marca explícita de producto único / no acumulable (límite 1 por orden). */
  isUnique?: boolean;
  stackable?: boolean;
  maxOrderQuantity?: number | null;
  /** Última vez que la sincronización del proveedor escribió este producto. */
  providerSyncedAt?: TimestampLike | null;
  /**
   * Pase o subida de nivel de Central One añadido a un juego base.
   * (`free-fire`, `freefire-id`). No lleva `providerSyncedAt` para que la
   * sincronización nunca lo marque como retirado.
   */
  centralOneExtra?: boolean;
  /** Cuándo se enlazó a Central One un producto que no es de su sync. */
  centralOneLinkedAt?: TimestampLike | null;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

/** Producto tal como lo ve el cliente: sin costo ni configuración de llamadas. */
export type PublicProduct = Omit<
  Product,
  | 'costUsd'
  | 'calls'
  | 'createdAt'
  | 'updatedAt'
  | 'providerOfferId'
  | 'providerSku'
  | 'centralOneExtra'
  | 'centralOneLinkedAt'
> & {
  priceBs: number;
  /** Entero de stock instantáneo disponible (solo conteo, nunca credenciales). */
  availableStock?: number | null;
};

// ---------------------------------------------------------------------------
// Órdenes
// ---------------------------------------------------------------------------

export type OrderStatus =
  /** Creada; esperando que el cliente pague y envíe la referencia. */
  | 'awaiting_payment'
  /** Referencia recibida; consultando a Pabilo. */
  | 'verifying'
  /** Pabilo rechazó la referencia (no existe, monto distinto o ya usada). */
  | 'payment_rejected'
  /** Pago confirmado; aún no se despacha. */
  | 'paid'
  /** Ejecutando las llamadas al proveedor. */
  | 'dispatching'
  /** Producto manual pagado; pendiente de gestión humana por WhatsApp. */
  | 'awaiting_manual'
  /** El despacho automático falló; en revisión manual por hasta 1 hora antes de reembolsar. */
  | 'in_review'
  /** Entregado al jugador. */
  | 'completed'
  /** Legado: pago cobrado pero el despacho falló en versiones anteriores. */
  | 'failed'
  | 'refunded'
  | 'cancelled'
  /** Nunca se pagó dentro del tiempo límite. */
  | 'expired';

/** Estados en los que el dinero ya entró. */
export const PAID_STATUSES: OrderStatus[] = [
  'paid',
  'dispatching',
  'awaiting_manual',
  'in_review',
  'completed',
  'failed',
];

/** Estados terminales: la orden ya no cambia sola. */
export const TERMINAL_STATUSES: OrderStatus[] = [
  'completed',
  'refunded',
  'cancelled',
  'expired',
  'payment_rejected',
];

/**
 * Estado de una llamada al proveedor.
 *
 * `processing` es el caso que se pasaba por alto: el proveedor responde HTTP
 * 202 «your request has been submited, please check transaction for status» y
 * termina la recarga minutos después. Eso NO es un fallo, y sobre todo NO se
 * puede reintentar: el pedido ya está puesto y repetirlo cobraría dos veces.
 * Se resuelve consultando el estado al proveedor.
 */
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
  /** True si el documento viene del estado histórico `'delivered'`. */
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
  provider_game_id?: number | string | null;
  is_fallback?: boolean;
  costo?: number | null;
  player_id?: string | null;
  server_id?: string | null;
  player_name?: string | null;
  exito: boolean;
  pendiente?: boolean;
  intentos?: number;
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
  /** Grupo de descuento de lealtad aplicado al ítem. */
  loyaltyDiscountGroup?: LoyaltyDiscountGroup;
  /** Porcentaje de descuento de lealtad aplicado al ítem. */
  loyaltyDiscountPercent?: number;
  quantity: number;
  unitPriceUsd: number;
  unitCostUsd: number;
  subtotalUsd: number;
  discountUsd: number;
  totalUsd: number;
  costUsd: number;
  profitUsd: number;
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
  /** Línea del carrito a la que pertenece esta llamada (órdenes con `items[]`). */
  itemId?: string | null;
  gameId?: string | null;
  productId?: string | null;
  providerFamily?: 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia' | null;
  /** Juego del proveedor con el que se envió. `null` = el del juego. */
  providerGameId?: number | string | null;
  provider?: string;
  /** Player ID / Server ID / Nickname individual de esta llamada (combos multi-cuenta). */
  playerId?: string | null;
  serverId?: string | null;
  playerNickname?: string | null;
  /** Costo unitario/de llamada en USD (usado para sumar el costo real de combos). */
  costUsd?: number | null;
  /**
   * `targetFields` congelados al crear la orden (del call o del producto), para
   * que una edición posterior del catálogo no cambie lo que se manda.
   */
  targetFields?: string[];
  /** Códigos digitales devueltos para ESTA llamada; se preservan al cliente al finalizar. */
  deliveredCodes?: string[];
  /** Comprobante/serial interno devuelto por el proveedor en recargas directas (`topup`). No se entrega como PIN. */
  providerReceipt?: string | null;
  index: number;
  status: DispatchCallStatus;
  /** ID de orden devuelto por el proveedor. Ojo: también viene en los fallos. */
  providerOrderId: string | null;
  providerStatus: string | null;
  /** Nick del jugador, cuando el proveedor lo resuelve. */
  playerName: string | null;
  /** Referencia del proveedor: es lo que se cita al reclamar una entrega. */
  providerReference: string | null;
  error: string | null;
  /** Código y acción de fallo reportados por Central One (ej. `not_eligible` / `do_not_retry`). */
  failureCode?: string | null;
  failureAction?: string | null;
  /**
   * Código HTTP y cuerpo crudo de la última respuesta del proveedor.
   *
   * Se guardan porque sin ellos un fallo de despacho es indepurable: la orden
   * sólo mostraba un mensaje genérico y no había forma de distinguir una ruta
   * equivocada de un saldo insuficiente o de una caída del proveedor.
   */
  httpStatus: number | null;
  providerResponse: Record<string, unknown> | null;
  attempts: number;
  completedAt: TimestampLike | null;
}

export interface OrderPricing {
  /** Precio unitario de lista en USD. */
  unitUsd: number;
  quantity: number;
  subtotalUsd: number;
  discountUsd: number;
  totalUsd: number;
  /**
   * Saldo a favor descontado del total, en USD.
   *
   * Se debita de la cartera al crear la orden (así no se puede gastar dos veces
   * en compras simultáneas) y se devuelve si la orden se cancela o caduca.
   */
  walletAppliedUsd: number;
  /** Lo que queda por transferir tras aplicar el saldo. `0` = pagada con saldo. */
  amountDueUsd: number;
  /** Tasa Bs/USD congelada al crear la orden. */
  rate: number;
  /** Monto exacto a pagar en bolívares (lo que se compara contra Pabilo). */
  totalBs: number;
  couponCode: string | null;
  /** Documentos candado en `couponRedemptions/` asociados a esta orden. */
  couponReservationKeys?: string[];
  /** Código de creador usado, si hubo. */
  creatorCode: string | null;
  /** Costo del proveedor, para calcular utilidad. Sólo lo ve el staff. */
  costUsd: number;
  profitUsd: number;
  /** Excedente / sobrante pagado en Bs (informativo; no altera profitUsd). */
  overpaymentBs?: number | null;
  /** Desglose de recargo WhatsApp para órdenes `source: 'whatsapp_bot'`. */
  webSubtotalUsd?: number;
  webSubtotalBs?: number;
  botMarkupUsd?: number;
  botMarkupBs?: number;
  webExchangeRateBs?: number;
  /** Desglose informativo del descuento por nivel de lealtad. */
  tierDiscountUsd?: number;
  tierDirectPercent?: number;
  tierOtherPercent?: number;
  /** Marca si el saldo descontado ya fue devuelto tras fallar la orden. */
  walletRefunded?: boolean;
}

export interface OrderPayment {
  /** `wallet` cuando el saldo a favor cubrió el total y no hubo transferencia. */
  method: PaymentMethod;
  reference: string | null;
  /**
   * Monto que el banco reporta para esa referencia.
   *
   * Puede no coincidir con `pricing.totalBs`: la tolerancia admite pequeñas
   * diferencias, y sin guardar el importe real no habría forma de saber cuánto
   * entró de verdad ni de cuadrar la caja.
   */
  reportedAmountBs: number | null;
  /**
   * Pagos parciales ya acreditados a esta orden, en orden de llegada.
   *
   * Existe porque alguien que transfiere de menos no puede quedarse sin la
   * plata ni sin la orden: en vez de rechazar y obligarle a empezar de cero
   * —perdiendo lo transferido y la tasa a la que compró—, el pago se guarda y
   * la orden pasa a pedir sólo lo que falta. Cuando la suma cubre el total se
   * despacha una sola vez.
   */
  partials: Array<{
    reference: string;
    amountBs: number;
    verifiedAt: TimestampLike;
  }>;
  /** Suma de `partials`, en bolívares. Denormalizado para no recalcularlo. */
  paidBs: number;
  verifiedAt: TimestampLike | null;
  /** Origen de verificación (`pabilo`, `pabilo_admin_manual`, `admin_manual`, `wallet`, etc.). */
  verifiedBy?: string | null;
  /** Indica si la referencia fue validada/quemada directamente en Pabilo. */
  pabiloVerified?: boolean;
  /** ID interno del movimiento reportado por Pabilo. */
  pabiloPaymentId?: string | null;
  /** Referencia bancaria completa reportada por Pabilo. */
  bankReferenceId?: string | null;
  /** Identificador de cuenta en `bankLedger` (`accountKey`) donde ingresó el pago. */
  bankAccountId?: string | null;
  attempts: number;
  /** Última referencia intentada ante el verificador (útil para conciliar timeouts). */
  lastAttemptedReference?: string | null;
  /**
   * Referencia que quedó pendiente porque la llamada anterior a Pabilo falló
   * por timeout o error transitorio. Sólo se escribe en ese `catch`; un rechazo
   * o una aprobación la borran. Habilita la conciliación fail-closed de un
   * `is_new: false` posterior, nunca por sí sola.
   */
  timeoutPendingRef?: string | null;
  /** Momento en que se registró `timeoutPendingRef` (máximo 60 min de validez). */
  timeoutPendingAt?: TimestampLike | null;
  /** Eco de la respuesta relevante de Pabilo, para auditoría. */
  providerResponse: Record<string, unknown> | null;
  /** Datos bancarios mostrados al cliente, congelados en la orden. */
  /**
   * Los datos que se le mostraron al cliente, congelados.
   *
   * Si mañana cambia la cuenta, la orden vieja tiene que seguir contando a
   * dónde se le pidió pagar.
   */
  bankSnapshot: {
    code: string;
    name: string;
    idNumber: string;
    phone: string;
    accountNumber?: string;
    accountType?: 'corriente' | 'ahorro';
    binancePayId?: string;
  };
  /** Excedente / sobrante pagado por encima del total requerido (en Bs). */
  overpaymentBs?: number | null;
  /** Vuelto / saldo a favor pendiente de devolver al cliente (en Bs). */
  pendingRefundBs?: number | null;
  /** Referencias bancarias alternas asociadas al mismo pago (ej. 13/12/8 dígitos). */
  alternateReferences?: string[];
  /** Excedente transferido por encima del total requerido (en Bs). */
  surplusBs?: number | null;
  /** Excedente convertido a RefillCoins (truncado hacia abajo a 2 decimales). */
  surplusUsd?: number | null;
  /** Marca si el excedente fue acreditado automáticamente como RefillCoins. */
  surplusCredited?: boolean;
  /** UID del usuario que recibió las RefillCoins del excedente. */
  surplusCreditedToUid?: string | null;
}

export interface Order {
  id: string;
  /** Sobrante/excedente pagado en Bs (compatibilidad con RefillBot). */
  sobranteBs?: number | null;
  /** Orden multi-producto creada vía carrito global (`items[]`). */
  isCartOrder?: boolean;
  /** Líneas estructuradas del carrito con precios, costos, datos de cuenta y estado por ítem. */
  items?: OrderCartItem[];
  /** Código corto y legible que ve el cliente: `RF-8K3M2Q`. */
  code: string;
  uid: string;
  user: {
    email: string | null;
    displayName: string | null;
    photoURL: string | null;
  };
  gameId: string;
  gameName: string;
  /**
   * `game_id` del proveedor, congelado al crear la orden.
   *
   * Viaja en el campo `product_id` del despacho. Se guarda en la orden —y no se
   * lee del catálogo al despachar— para que un cambio posterior en el juego no
   * altere cómo se entrega una orden que ya se cotizó.
   */
  providerGameId: number | string | null;
  /** Proveedor congelado al comprar (`centralone`, `manual` o slug personalizado). */
  provider?: string;
  providerFamily?: 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia';
  productId: string;
  productName: string;
  productSku: string;
  /**
   * Cuánto entrega UNA unidad, congelado al comprar.
   *
   * Permite decirle al cliente el total cuando lleva varias («2× 100 + 10
   * Diamantes (200 + 20 en total)»). Va en la orden y no se lee del catálogo
   * porque el producto puede cambiar de cantidad más adelante, y esta compra
   * tiene que seguir describiéndose como se vendió.
   */
  productAmount: number | null;
  productBonus: number | null;
  fulfillment: FulfillmentType;
  /** Valor del campo principal; viaja como `player_id`. */
  playerId: string;
  /** Segundo identificador (Zone ID). `null` si el juego no lo pide. */
  playerId2: string | null;
  /** Apodo o nombre de cuenta verificado del jugador. */
  playerNickname?: string | null;
  /**
   * Todos los datos que se le pidieron al comprador, por clave de campo.
   *
   * Se congelan aquí porque el juego puede cambiar de campos más adelante y
   * esta orden tiene que seguir siendo legible tal como se compró.
   */
  playerFields: Record<string, string>;
  pricing: OrderPricing;
  /**
   * Creador al que se atribuye la venta, congelado al comprar.
   *
   * Va aparte de `pricing.creatorCode` porque lleva el porcentaje vigente en
   * ese momento: cambiar la comisión después no puede recalcular lo ya vendido.
   * Nunca se envía al cliente (`toCustomerOrder` lo quita).
   */
  creator: OrderCreatorRef | null;
  payment: OrderPayment;
  dispatch: {
    calls: DispatchCallResult[];
    startedAt: TimestampLike | null;
    completedAt: TimestampLike | null;
    lastError: string | null;
    activeCallLock?: {
      callIndex: number;
      lockedAt: TimestampLike;
      actorUid: string | null;
    } | null;
  };
  /** Gift cards / keys listas para mostrar al comprador al completar la orden. */
  deliveredCodes?: string[];
  /** Comprobantes/seriales internos del proveedor en recargas directas (auditoría y soporte). */
  providerReceipts?: string[];
  /** Cuenta entregada automáticamente desde `accountInventory` (ej. Muse IA). */
  deliveredAccount?: DeliveredAccount | null;
  /** Enlace precargado de WhatsApp para productos manuales. */
  /** Enlace al chat, sólo cuando el producto usa el flujo `whatsapp`. */
  whatsappUrl: string | null;
  /** Teléfono que dejó el cliente, cuando el producto usa el flujo `phone`. */
  contactPhone: string | null;
  /** Correo destino para transferencias de cuentas manuales (ej. IA / Muse). */
  deliveryEmail?: string | null;
  customerPhone?: string | null;
  customerPhoneNormalized?: string | null;
  customerEmail?: string | null;
  customerName?: string | null;
  customerSource?: 'web' | 'whatsapp_registered' | 'whatsapp_guest';
  isGuestWhatsapp?: boolean;
  whatsappRawJid?: string | null;
  /**
   * Correos ya enviados al cliente por esta orden.
   *
   * Evita que un reintento del panel le mande la factura por segunda vez: un
   * comprobante duplicado confunde y parece un cobro repetido.
   */
  emailsSent: string[];
  /** Eventos push ya despachados para esta orden (idempotencia por clave). */
  pushSent?: Record<string, TimestampLike | OrderPushSentEntry>;
  /** Diagnóstico del último envío de correo transaccional de la orden. */
  lastEmailError?: string | null;
  lastEmailErrorAt?: TimestampLike | null;
  lastEmailSentAt?: TimestampLike | null;
  lastEmailMessageId?: string | null;
  status: OrderStatus;
  /** Plazo máximo de revisión manual (1 hora desde el fallo del proveedor). */
  reviewDeadline?: TimestampLike | null;
  /** Resumen corto del error del proveedor (nunca JSON crudo). */
  providerError?: string | null;
  /** Marca de tiempo cuando se acreditó el reembolso determinístico. */
  refundedAt?: TimestampLike | null;
  /** Motivo del reembolso o cancelación. */
  refundReason?: string | null;
  customerNote: string | null;
  adminNote: string | null;
  /** Metadatos anti-fraude. */
  meta?: {
    ip: string | null;
    userAgent: string | null;
  };
  /** Campos unificados de ventas, finanzas y canal (Web + RefillBot WhatsApp + Verificador Admin). */
  canal?: OrderChannel;
  origen?: OrderChannel;
  source?: string;
  isManualOffCatalog?: boolean;
  directSale?: {
    paymentMethodInput: 'pago_movil' | 'binance' | 'efectivo' | 'otro';
    costBs: number;
    profitBs: number;
    marginPct: number;
    pabiloVerified: boolean;
    skipBankVerification: boolean;
    bankLedgerRecorded: boolean;
    registeredByUid: string;
    registeredByEmail: string | null;
  };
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
  /** Tipo especial de orden (ej. `'steam_gift'` para regalos directos de Steam). */
  orderType?: 'steam_gift';
  steamAppId?: number;
  steamGameName?: string;
  steamPriceUsd?: number;
  steamFriendCode?: string;
  steamHeaderImage?: string | null;
  steamRegionConfirmed?: boolean;
  /** Fecha del cupo diario en `America/Caracas` (`YYYY-MM-DD`). */
  quotaDate?: string;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
  /** Momento en que la orden caduca si no se paga. */
  expiresAt: TimestampLike;
}

/** Configuración editable sin redespliegue en `config/steamGifter`. */
export interface SteamGifterConfig {
  enabled: boolean;
  dailyQuota: number;
  marginPercent: number;
  minProfitUsd: number;
  minGamePriceUsd: number;
  maxGamePriceUsd: number;
  deliveryEtaText: string;
  steamSenderHint: string;
}

/** Evento del historial de una orden (subcolección `orders/{id}/events`). */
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

/** Un escalón de la escalera de fidelidad. Los umbrales viven en `config/app.tiers`. */
export interface TierDefinition {
  tier: UserTier;
  label: string;
  /** Gasto acumulado (en USD) a partir del cual se entra al nivel. */
  minSpentUsd: number;
  /** Descuento permanente en juegos de recarga directa, en porcentaje. */
  discountPercent: number;
  /** Descuento permanente en Gift Cards, pines, streaming y otros productos, en porcentaje. */
  otherProductsDiscountPercent: number;
  /** Cómo se describe al cliente en ese escalón. */
  profile: string;
}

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

export interface PhoneLinkChallenge {
  uid: string;
  codeHash: string;
  status: PhoneLinkStatus;
  createdAt: TimestampLike;
  expiresAt: TimestampLike;
  linkedPhone: string | null;
  reason: string | null;
}

export interface UserProfile {
  uid: string;
  email: string | null;
  canonicalEmail?: string | null;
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
  /**
   * Estado de aprobación para cuentas nuevas cuyo correo no es `@gmail.com`.
   * Si está ausente en cuentas existentes/legacy se considera aprobado.
   */
  approvalStatus?: ApprovalStatus;
  /**
   * Presente en cuentas nuevas creadas sin verificación de correo (`email_verified === false`).
   * Si está ausente en cuentas existentes/legacy, no se exige verificación.
   */
  requireEmailVerification?: boolean;
  /** Saldo a favor en USD (reembolsos, promociones). */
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
    lastOrderAt: TimestampLike | null;
  };
  preferences: {
    notifyEmail: boolean;
    notifyOrderUpdates: boolean;
  };
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
  lastLoginAt: TimestampLike | null;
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
  reviewedAt: TimestampLike | null;
  blockedIp: string | null;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

/** ID de jugador guardado por el usuario (`users/{uid}/playerIds/{id}`). */
export interface SavedPlayerId {
  id: string;
  gameId: string;
  playerId: string;
  /** Resto de campos del juego (Zone ID…). Nunca guarda contraseñas. */
  playerFields: Record<string, string>;
  label: string;
  isDefault: boolean;
  createdAt: TimestampLike;
}

/**
 * Movimiento de la cartera (`users/{uid}/wallet/{id}`).
 *
 * El saldo vive en `UserProfile.walletBalanceUsd`, pero sin un libro de
 * movimientos un reembolso es indistinguible de un error: esta subcolección es
 * la que permite responder «¿de dónde salió este saldo?».
 */
export interface WalletTransaction {
  id: string;
  type: 'credit' | 'debit';
  /** Siempre positivo; el signo lo da `type`. */
  amountUsd: number;
  balanceAfterUsd: number;
  reason: string;
  orderId: string | null;
  orderCode: string | null;
  /** Quién lo hizo: `null` cuando lo genera el propio sistema. */
  actorUid: string | null;
  createdAt: TimestampLike;
}

export interface UserNotification {
  id: string;
  title: string;
  body: string;
  type: 'order' | 'promo' | 'system';
  link: string | null;
  read: boolean;
  readAt: TimestampLike | null;
  createdAt: TimestampLike;
}

export interface OrderPushSentEntry {
  status: 'sending' | 'sent' | 'no_tokens' | 'failed';
  sentCount: number;
  failedCount: number;
  at: TimestampLike;
  errorCodes?: Record<string, number>;
}

export interface FcmTokenRecord {
  token: string;
  platform: 'android' | 'ios' | 'web';
  appVersion?: string | null;
  enabled: boolean;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}


// ---------------------------------------------------------------------------
// Creadores de contenido
// ---------------------------------------------------------------------------

/**
 * Perfil de creador. El id del documento es el uid del usuario.
 *
 * Ser creador NO es un `UserRole`: el rol viaja en los claims del token y
 * `ensureProfile` lo sobrescribe con lo que diga el claim, así que un rol
 * guardado sólo en Firestore se revertiría solo. Además los roles son
 * excluyentes entre sí (un creador no podría ser staff) y cambiarlos cierra la
 * sesión del usuario, cosa que ajustar una comisión no debería hacer.
 */
export interface Creator {
  uid: string;
  /** Código que comparte con su audiencia, en mayúsculas y único. */
  code: string;
  active: boolean;
  /** Comisión sobre cada compra hecha con su código, en porcentaje. */
  commissionPercent: number;
  /** Descuento que recibe el comprador por usar el código, en porcentaje. */
  discountPercent: number;
  /** Denormalizados para poder listar creadores sin leer cada perfil. */
  displayName: string | null;
  email: string | null;
  notes: string | null;
  stats: {
    orders: number;
    salesUsd: number;
    /** Comisión devengada y todavía no pagada. */
    pendingUsd: number;
    paidUsd: number;
    /** Comisión anulada por reembolsos. */
    revertedUsd: number;
  };
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

/** Estado de un asiento del libro de comisiones. */
export type CommissionStatus = 'pending' | 'paid' | 'reverted';

/**
 * Una comisión devengada, en `creators/{uid}/commissions/{orderId}`.
 *
 * El id del documento es el de la orden a propósito: escribirlo con `create()`
 * hace que un segundo devengo de la misma orden falle en vez de pagar dos veces.
 *
 * No guarda quién compró: el creador puede leer su propio libro y no tiene por
 * qué conocer la identidad de sus compradores.
 */
export interface CommissionEntry {
  orderId: string;
  orderCode: string;
  status: CommissionStatus;
  /** Base de cálculo: el total de la orden tras descuentos. */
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

/** Referencia al creador congelada en la orden, en el momento de comprar. */
export interface OrderCreatorRef {
  uid: string;
  code: string;
  /** Porcentaje vigente al comprar: cambiarlo después no altera lo ya vendido. */
  commissionPercent: number;
}


// ---------------------------------------------------------------------------
// Modales de la tienda
// ---------------------------------------------------------------------------

/** Cuándo se le vuelve a mostrar el modal a la misma persona. */
export type ModalFrequency = 'once' | 'daily' | 'always';

/** En qué parte de la tienda aparece solo. */
export type ModalPlacement = 'home' | 'store' | 'manual';
export type ModalAudience = 'web' | 'app' | 'both';

/**
 * Ventana superpuesta que explica algo al cliente (cómo recargar, un aviso).
 *
 * Se guarda en su propia colección y no en la configuración porque son varios,
 * llevan imagen y vídeo, y el administrador los crea y borra como los cupones.
 */
export interface StoreModal {
  id: string;
  title: string;
  /** Cuerpo en texto. Cada línea se pinta como un paso. */
  body: string;
  /** Vídeo de YouTube (acepta enlace normal, `youtu.be` o Short). */
  videoUrl: string;
  /** Derivado en lectura (`GET /api/modals`): `true` si la URL original es un Short vertical (9:16). */
  videoIsShort?: boolean;
  imageUrl: string;
  ctaLabel: string;
  ctaUrl: string;
  /** ID semántico del bloque/campo hacia el que debe hacer scroll suave al abrir (ej. `telefono`). */
  scrollTarget?: string;
  active: boolean;
  frequency: ModalFrequency;
  placement: ModalPlacement;
  audience: ModalAudience;
  sortOrder: number;
  createdAt: TimestampLike;
  updatedAt: TimestampLike;
}

// ---------------------------------------------------------------------------
// Cupones
// ---------------------------------------------------------------------------

export interface Coupon {
  /** El código en mayúsculas es también el ID del documento. */
  code: string;
  description: string;
  type: 'percent' | 'fixed';
  /** Porcentaje (0-100) o monto fijo en USD según `type`. */
  value: number;
  minOrderUsd: number;
  maxDiscountUsd: number | null;
  usageLimit: number | null;
  usageCount: number;
  perUserLimit: number;
  validFrom: TimestampLike | null;
  validUntil: TimestampLike | null;
  /** Restricciones opcionales; vacío = aplica a todo. */
  gameIds: string[];
  productIds: string[];
  /** Dónde se permite usar este cupón. Los documentos antiguos aplican en ambos. */
  audience?: 'web' | 'app' | 'both';
  active: boolean;
  createdAt: TimestampLike;
  createdBy: string | null;
}

// ---------------------------------------------------------------------------
// Configuración de la tienda (`config/app`)
// ---------------------------------------------------------------------------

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
  /** ID semántico del bloque/campo hacia el que debe hacer scroll suave al abrir (ej. `telefono`). */
  scrollTarget?: string;
  active: boolean;
}

export interface AppConfig {
  storeName: string;
  tagline: string;
  rate: {
    /** Bolívares por dólar. */
    value: number;
    source: 'manual' | 'auto';
    /** Porcentaje sumado a la tasa de referencia cuando `source = auto`. */
    markupPercent: number;
    autoRefresh: boolean;
    updatedAt: TimestampLike | null;
    updatedBy: string | null;
  };
  /** Cuenta para Pago Móvil. */
  bank: {
    code: string;
    name: string;
    idNumber: string;
    phone: string;
    holder: string;
  };
  /**
   * Cuenta para transferencia bancaria.
   *
   * Va aparte y no como campos sueltos del `bank` porque puede ser otra cuenta,
   * y porque se activa o desactiva por su cuenta sin tocar el Pago Móvil.
   */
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
  whatsapp: {
    adminNumber: string;
    supportNumber: string;
  };
  checkout: {
    referenceMinLength: number;
    referenceMaxLength: number;
    orderExpiryMinutes: number;
    /** Tolerancia (%) permitida entre lo pagado y lo esperado. */
    amountTolerancePercent: number;
    maxVerifyAttempts: number;
    maxOpenOrdersPerUser: number;
    /** Permite pagar con el saldo a favor acumulado. */
    walletEnabled: boolean;
  };
  /**
   * Correos al cliente.
   *
   * Se envían por el SMTP de la propia cuenta de Gmail de la tienda. Es la
   * opción con mejor entrega mientras no haya dominio propio: el correo sale de
   * verdad desde Google, con su firma DKIM, en lugar de que un tercero escriba
   * «en nombre de» una dirección `@gmail.com` —que es lo que acaba en Spam—.
   *
   * Tope de Gmail: 500 correos al día en cuentas normales.
   */
  email: {
    enabled: boolean;
    /** Cuenta de Gmail que envía. Su contraseña va en `GMAIL_APP_PASSWORD`. */
    fromAddress: string;
    /** Nombre que ve el cliente como remitente. */
    fromName: string;
    /** Dirección a la que responde el cliente si contesta el correo. */
    replyTo: string;
    onPaymentVerified: boolean;
    onDelivered: boolean;
    onDispatchFailed: boolean;
  };
  /**
   * Avisos al equipo cuando algo necesita una persona.
   *
   * Telegram es el canal de empuje real (gratis y sin depender del móvil del
   * dueño); el webhook existe para enrutar el mismo aviso a correo, WhatsApp o
   * lo que sea desde Make/Zapier/n8n sin tocar este código.
   */
  alerts: {
    enabled: boolean;
    /** Chat o canal de Telegram donde escribe el bot. */
    telegramChatId: string;
    /** URL que recibe el aviso como JSON (`POST`). */
    webhookUrl: string;
    notifyOnDispatchFailed: boolean;
    notifyOnManualOrder: boolean;
    notifyOnNewTicket: boolean;
    notifyOnPaymentRejected: boolean;
    /** Avisa cuando el saldo del proveedor baja de este monto. */
    lowBalanceThresholdUsd: number;
  };
  features: {
    maintenanceMode: boolean;
    maintenanceSource?: MaintenanceSource;
    autoSyncCentralOneMaintenance: boolean;
    maintenanceMessage: string;
    autoDispatchEnabled: boolean;
    manualProductsEnabled: boolean;
    couponsEnabled: boolean;
    referralsEnabled: boolean;
    creatorsEnabled: boolean;
    requireWhatsappPhoneVerification?: boolean;
  };
  centralOneMaintenance: CentralOneMaintenanceState;
  announcement: {
    enabled: boolean;
    intervalSeconds: number;
    notices: StoreNotice[];
    /** Compatibilidad con clientes anteriores a los avisos rotativos. */
    text?: string;
    type?: 'info' | 'success' | 'warning';
  };
  pricing: {
    /** Margen por defecto al sembrar o recalcular precios. */
    defaultMarginPercent: number;
    /** Redondeo del precio final en USD (0.05 = múltiplos de 5 centavos). */
    roundToUsd: number;
    /** Redondeo del monto en bolívares (0.01 = céntimos). */
    roundToBs: number;
  };
  /** Regla global de ganancia fija por tramos para productos no-directos (`!isDirectRechargeGame`). */
  nonDirectPricing?: NonDirectPricingRule;
  contact: {
    email: string;
    instagram: string;
    telegram: string;
  };
  /** Nombre de usuario del bot de soporte en Telegram (sin @). */
  telegramSupportBotUsername?: string;
  /** Modo de canales de soporte: ambos, solo WhatsApp o solo Telegram. */
  supportChannelMode?: 'both' | 'whatsapp' | 'telegram';
  chatbot: ChatbotProfile;
  supportBot: ChatbotProfile;
  /** Escalera de fidelidad, editable desde el panel. Ver `lib/tiers.ts`. */
  tiers: TierDefinition[];
  updatedAt: TimestampLike | null;
  updatedBy: string | null;
}

/** Origen del estado actual de mantenimiento de la tienda. */
export type MaintenanceSource = 'manual' | 'central_one_auto' | 'central_one_sync';

/** Estado de mantenimiento detectado en Central One (mantenido por backend). */
export interface CentralOneMaintenanceState {
  active: boolean;
  lastCheckedAt: TimestampLike | null;
  changedAt: TimestampLike | null;
  reason: string;
  httpStatus: number | null;
  consecutiveDown: number;
  consecutiveUp: number;
}

/** Datos visuales públicos de cada asistente. Las instrucciones se guardan aparte. */
export interface ChatbotProfile {
  enabled: boolean;
  name: string;
  avatarUrl: string;
  welcomeMessage: string;
}

/**
 * Aviso para el equipo (`adminAlerts/{id}`).
 *
 * Se guarda siempre, aunque Telegram o el webhook fallen: la bandeja del panel
 * es el canal que no depende de nada externo.
 */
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
  /** Ruta interna del panel a la que lleva el aviso. */
  link: string | null;
  data: Record<string, unknown> | null;
  read: boolean;
  readAt: TimestampLike | null;
  /** Resultado del envío por cada canal externo, para poder depurarlo. */
  delivery: {
    telegram: 'sent' | 'failed' | 'skipped';
    webhook: 'sent' | 'failed' | 'skipped';
  };
  createdAt: TimestampLike;
}

/** Subconjunto de la configuración que se expone públicamente. */
export interface PublicConfig {
  storeName: string;
  tagline: string;
  rate: number;
  bank: AppConfig['bank'];
  transfer: AppConfig['transfer'];
  binancePay: AppConfig['binancePay'];
  whatsapp: { supportNumber: string };
  checkout: AppConfig['checkout'];
  features: Pick<
    AppConfig['features'],
    | 'maintenanceMode'
    | 'autoSyncCentralOneMaintenance'
    | 'maintenanceMessage'
    | 'couponsEnabled'
    | 'referralsEnabled'
    | 'creatorsEnabled'
    | 'requireWhatsappPhoneVerification'
  > & {
    effectiveMaintenanceMode: boolean;
  };
  centralOneMaintenance: Pick<CentralOneMaintenanceState, 'active'>;
  announcement: AppConfig['announcement'];
  contact: AppConfig['contact'];
  chatbot: AppConfig['chatbot'];
  supportBot: AppConfig['supportBot'];
  telegramSupportBotUsername?: string;
  supportChannelMode?: 'both' | 'whatsapp' | 'telegram';
  telegramSupportUrl?: string;
}

// ---------------------------------------------------------------------------
// Auditoría, soporte y estadísticas
// ---------------------------------------------------------------------------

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

/** Una fila del desglose: lo vendido de un juego o de un producto. */
export interface BreakdownEntry {
  orders: number;
  revenueUsd: number;
  /** Lo que costó al proveedor. */
  costUsd: number;
  /** Ingreso menos costo: lo que realmente queda. */
  profitUsd: number;
}

/** Agregado diario (`stats/daily/days/{yyyy-MM-dd}`). */
export interface DailyStats {
  date: string;
  orders: number;
  completedOrders: number;
  failedOrders: number;
  rejectedPayments: number;
  revenueUsd: number;
  revenueBs: number;
  costUsd: number;
  profitUsd: number;
  newUsers: number;
  /**
   * Desglose por juego y por producto.
   *
   * Lleva el costo del proveedor además del ingreso: sin él, el panel sólo
   * podía mostrar cuánto entró, que no es lo mismo que cuánto se ganó. Un
   * paquete grande factura mucho y deja poco; uno pequeño al revés.
   */
  byGame: Record<string, BreakdownEntry>;
  byProduct: Record<string, BreakdownEntry>;
  updatedAt: TimestampLike;
}

// ---------------------------------------------------------------------------
// Central One: estado del proveedor y sincronización del catálogo
// ---------------------------------------------------------------------------

/** Bloque `centralone` de `GET /admin/providers/status`. */
export interface CentralOneStatus {
  /** Hay llave (no vacía ni `PENDIENTE`). */
  configured: boolean;
  /** `GET /balance` respondió. */
  reachable: boolean;
  /** Saldo disponible para despachar, en USD. */
  balanceUsd: number | null;
  /** Saldo retenido por pedidos en curso, en USD. */
  heldUsd: number | null;
  message: string | null;
}

/** Quién pidió una sincronización del catálogo. */
export type ProviderSyncTrigger = 'schedule' | 'admin' | 'manual';

/** Ciclo de vida de `providerSync/{id}`: `queued` → `running` → `done|error`. */
export type ProviderSyncStatus = 'queued' | 'running' | 'done' | 'error';

/**
 * Resumen de una sincronización del catálogo de Central One.
 *
 * Las fechas van en ISO porque el resumen se guarda tal cual en
 * `providerSync/{id}.summary` y en `privateConfig/centralOne` y el panel lo
 * pinta sin convertir Timestamps.
 */
export interface CentralOneSyncSummary {
  startedAt: string;
  finishedAt: string;
  /**
   * `true` sólo si se recorrió el catálogo entero sin freno ni falta de
   * tiempo. Sólo una sync completa marca retirados y crea los extras de Free Fire.
   */
  completed: boolean;
  /** Motivo del freno de seguridad (`catalog_suspicious`, `empty_catalog`…) o `null`. */
  aborted: string | null;
  itemsReceived: number;
  itemsMapped: number;
  /** Ítems descartados por motivo (`no_category`, `password_field`, `currency`…). */
  skipped: Record<string, number>;
  gamesCreated: number;
  gamesUpdated: number;
  productsCreated: number;
  productsUpdated: number;
  gamesRemoved: number;
  productsRemoved: number;
  /** IDs de productos extra de Free Fire creados en esta sync. */
  extrasCreated: string[];
  /**
   * Extras de Free Fire activos cuyo costo en Central One ya alcanza su precio
   * (la sync no los reprecia; se avisa al equipo al entrar en la lista).
   */
  extrasAtLoss?: string[];
  /** Juego Free Fire LATAM de Central One (`co-topup-…`), si existe. */
  freeFireLatamGameId: string | null;
  errors: string[];
}

/** Documento `providerSync/{id}`. */
export interface ProviderSync {
  id: string;
  provider: 'centralone';
  status: ProviderSyncStatus;
  trigger: ProviderSyncTrigger;
  actorUid: string | null;
  createdAt: TimestampLike;
  startedAt: TimestampLike | null;
  finishedAt: TimestampLike | null;
  summary: CentralOneSyncSummary | null;
  error: string | null;
}

/** Documento `privateConfig/centralOne` (sólo Admin SDK). */
export interface CentralOnePrivateState {
  lastSyncAt?: TimestampLike | null;
  lastSyncSummary?: CentralOneSyncSummary | null;
  freeFireLatamGameId?: string | null;
  /**
   * Extras de Free Fire ya creados (productDocId → fecha). Nunca se recrea lo
   * que está aquí: si el admin lo borra, se respeta.
   */
  extras?: Record<string, TimestampLike>;
  /** Último aviso del webhook recibido (se escribe como mucho una vez por minuto). */
  lastWebhookAt?: TimestampLike | null;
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
