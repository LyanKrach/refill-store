/** Formateo de fechas, montos y estados para la interfaz (es-VE). */
import type { OrderStatus, TimestampLike, UserTier } from '@/types/models';

// ---------------------------------------------------------------------------
// Fechas
// ---------------------------------------------------------------------------

/**
 * Normaliza cualquiera de las formas en que llega una fecha (JSON del Admin SDK,
 * Timestamp del SDK web, milisegundos o ISO) a milisegundos.
 */
export function toMillis(value: TimestampLike): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  if (typeof value === 'object') {
    if ('toMillis' in value && typeof value.toMillis === 'function') return value.toMillis();
    if ('_seconds' in value) return value._seconds * 1000 + Math.floor(value._nanoseconds / 1e6);
    if ('seconds' in value) return value.seconds * 1000 + Math.floor(value.nanoseconds / 1e6);
  }
  return null;
}

export function toDate(value: TimestampLike): Date | null {
  const millis = toMillis(value);
  return millis === null ? null : new Date(millis);
}

const dateTimeFormatter = new Intl.DateTimeFormat('es-VE', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'America/Caracas',
});

const dateFormatter = new Intl.DateTimeFormat('es-VE', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  timeZone: 'America/Caracas',
});

const timeFormatter = new Intl.DateTimeFormat('es-VE', {
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'America/Caracas',
});

export function formatDateTime(value: TimestampLike): string {
  const date = toDate(value);
  return date ? dateTimeFormatter.format(date) : '—';
}

export function formatDate(value: TimestampLike): string {
  const date = toDate(value);
  return date ? dateFormatter.format(date) : '—';
}

export function formatTime(value: TimestampLike): string {
  const date = toDate(value);
  return date ? timeFormatter.format(date) : '—';
}

/** "hace 5 min", "hace 2 h", "ayer"… */
export function formatRelative(value: TimestampLike): string {
  const millis = toMillis(value);
  if (millis === null) return '—';

  const diffSeconds = Math.round((millis - Date.now()) / 1000);
  const absolute = Math.abs(diffSeconds);

  const formatter = new Intl.RelativeTimeFormat('es', { numeric: 'auto' });

  if (absolute < 60) return formatter.format(Math.round(diffSeconds), 'second');
  if (absolute < 3600) return formatter.format(Math.round(diffSeconds / 60), 'minute');
  if (absolute < 86_400) return formatter.format(Math.round(diffSeconds / 3600), 'hour');
  if (absolute < 2_592_000) return formatter.format(Math.round(diffSeconds / 86_400), 'day');
  return formatDate(value);
}

/** mm:ss restantes hasta `value`. Devuelve `null` si ya pasó. */
export function countdown(value: TimestampLike): string | null {
  const millis = toMillis(value);
  if (millis === null) return null;

  const remaining = millis - Date.now();
  if (remaining <= 0) return null;

  const totalSeconds = Math.floor(remaining / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Montos
// ---------------------------------------------------------------------------

const bsFormatter = new Intl.NumberFormat('es-VE', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const compactFormatter = new Intl.NumberFormat('es-VE', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

export function formatUsd(value: number | undefined | null): string {
  if (value === undefined || value === null || Number.isNaN(value)) return '$0,00';
  return `$${bsFormatter.format(value)}`;
}

/** RefillCoins (1 USD = 1 RefillCoin / 1 RC) */
export function formatRefillCoins(value: number | undefined | null, showSuffix = true): string {
  if (value === undefined || value === null || Number.isNaN(value)) {
    return showSuffix ? '0,00 RC' : '0,00';
  }
  return showSuffix ? `${bsFormatter.format(value)} RC` : bsFormatter.format(value);
}

export function formatBs(value: number | undefined | null): string {
  if (value === undefined || value === null || Number.isNaN(value)) return '0,00 Bs';
  return `${bsFormatter.format(value)} Bs`;
}

export function formatNumber(value: number | undefined | null): string {
  if (value === undefined || value === null || Number.isNaN(value)) return '0';
  return new Intl.NumberFormat('es-VE').format(value);
}

export function formatCompact(value: number): string {
  return compactFormatter.format(value);
}

export function formatPercent(value: number, decimals = 1): string {
  return `${value >= 0 ? '' : ''}${value.toFixed(decimals)}%`;
}

// ---------------------------------------------------------------------------
// Estados
// ---------------------------------------------------------------------------

export interface StatusMeta {
  label: string;
  /** Clases de Tailwind para la píldora de estado. */
  className: string;
  /** Texto que explica al cliente qué está pasando. */
  description: string;
  /** El estado sigue cambiando solo: conviene escuchar en tiempo real. */
  isLive: boolean;
}

export const ORDER_STATUS_META: Record<OrderStatus, StatusMeta> = {
  awaiting_payment: {
    label: 'Esperando pago',
    className: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    description: 'Realiza el Pago Móvil y envía el número de referencia.',
    isLive: false,
  },
  verifying: {
    label: 'Verificando',
    className: 'bg-blue-500/15 text-blue-300 border-blue-500/30',
    description: 'Estamos confirmando tu pago con el banco. Toma unos segundos.',
    isLive: true,
  },
  payment_rejected: {
    label: 'Pago rechazado',
    className: 'bg-red-500/15 text-red-300 border-red-500/30',
    description: 'No pudimos validar ese pago. Revisa la referencia e intenta otra vez.',
    isLive: false,
  },
  paid: {
    label: 'Pagado',
    className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    description: 'Pago confirmado. Preparando la entrega.',
    isLive: true,
  },
  dispatching: {
    // Índigo y no el rojo de la marca: en la escala de estados el rojo lo tiene
    // «pago rechazado», y un «enviando recarga» en rojo se lee como un fallo.
    label: 'Enviando recarga',
    className: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
    description: 'Enviando la recarga a tu cuenta del juego.',
    isLive: true,
  },
  awaiting_manual: {
    label: 'En proceso',
    className: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    description:
      'Pago verificado. Estamos procesando tu recarga y te avisamos apenas esté lista.',
    isLive: false,
  },
  completed: {
    label: 'Completado',
    className: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
    description: '¡Listo! La recarga ya está en tu cuenta.',
    isLive: false,
  },
  in_review: {
    label: 'En revisión',
    className: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
    description:
      'Estamos procesando tu orden manualmente. Si no se completa en 1 hora, se te devuelve el saldo automáticamente.',
    isLive: true,
  },
  failed: {
    label: 'En revisión',
    className: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
    description:
      'Estamos procesando tu orden manualmente. Si no se completa en 1 hora, se te devuelve el saldo automáticamente.',
    isLive: true,
  },
  refunded: {
    label: 'Reembolsado',
    className: 'bg-slate-500/15 text-slate-300 border-slate-500/30',
    description: 'Esta orden fue reembolsada.',
    isLive: false,
  },
  cancelled: {
    label: 'Cancelada',
    className: 'bg-slate-500/15 text-slate-400 border-slate-500/30',
    description: 'Cancelaste esta orden.',
    isLive: false,
  },
  expired: {
    label: 'Expirada',
    className: 'bg-slate-500/15 text-slate-400 border-slate-500/30',
    description: 'Pasó el tiempo para pagar. Crea una nueva orden.',
    isLive: false,
  },
};

export function statusMeta(status: OrderStatus): StatusMeta {
  return ORDER_STATUS_META[status] ?? ORDER_STATUS_META.awaiting_payment;
}

export const TIER_META: Record<UserTier, { label: string; className: string; icon: string }> = {
  // Los niveles son medallas: llevan color de metal o gema, no el de la marca.
  hierro: {
    label: 'Hierro',
    className: 'from-slate-600 to-slate-400',
    icon: '⚙️',
  },
  bronce: {
    label: 'Bronce',
    className: 'from-amber-700 to-amber-500',
    icon: '🥉',
  },
  plata: {
    label: 'Plata',
    className: 'from-slate-400 to-slate-200',
    icon: '🥈',
  },
  oro: {
    label: 'Oro',
    className: 'from-yellow-500 to-amber-300',
    icon: '🥇',
  },
  platino: {
    label: 'Platino',
    className: 'from-cyan-200 to-slate-100',
    icon: '🏅',
  },
  esmeralda: {
    label: 'Esmeralda',
    className: 'from-emerald-500 to-green-300',
    icon: '🟩',
  },
  rubi: {
    label: 'Rubí',
    className: 'from-rose-600 to-red-400',
    icon: '🟥',
  },
  diamante: {
    label: 'Diamante',
    className: 'from-sky-300 to-indigo-400',
    icon: '💎',
  },
};

/** Etiqueta legible para las acciones de la bitácora. */
export function auditActionLabel(action: string): string {
  const labels: Record<string, string> = {
    'order.created': 'Orden creada',
    'order.payment.verified': 'Pago verificado',
    'order.payment.rejected': 'Pago rechazado',
    'order.dispatched': 'Recarga despachada',
    'order.dispatch.failed': 'Fallo de despacho',
    'order.retried': 'Reintento de despacho',
    'order.completed.manual': 'Completada manualmente',
    'order.refunded': 'Reembolso',
    'order.cancelled': 'Cancelación',
    'order.note.updated': 'Nota interna',
    'product.created': 'Producto creado',
    'product.updated': 'Producto actualizado',
    'product.deleted': 'Producto eliminado',
    'product.repriced': 'Precios recalculados',
    'game.created': 'Juego creado',
    'game.updated': 'Juego actualizado',
    'game.deleted': 'Juego eliminado',
    'tiers.updated': 'Niveles actualizados',
    'modal.saved': 'Modal guardado',
    'modal.deleted': 'Modal eliminado',
    'creator.updated': 'Creador actualizado',
    'creator.disabled': 'Creador desactivado',
    'creator.paid': 'Comisiones pagadas',
    'config.updated': 'Configuración',
    'rate.updated': 'Tasa actualizada',
    'user.role.changed': 'Cambio de rol',
    'user.banned': 'Usuario bloqueado',
    'user.unbanned': 'Usuario desbloqueado',
    'user.wallet.adjusted': 'Ajuste de RefillCoins',
    'coupon.created': 'Cupón creado',
    'coupon.updated': 'Cupón actualizado',
    'coupon.deleted': 'Cupón eliminado',
    'catalog.seeded': 'Catálogo sembrado',
    'setup.admin.granted': 'Admin asignado',
    'centralone.sync.requested': 'Sincronización con Central One',
    'centralone.webhook.tested': 'Prueba del webhook de Central One',
    'centralone.maintenance.changed': 'Mantenimiento Central One',
    'bank_ledger.withdrawal.created': 'Retiro registrado en Caja Bs',
    'bank_ledger.withdrawal.deleted': 'Retiro eliminado en Caja Bs',
    'bank_ledger.bcv_rate.updated': 'Tasa BCV real actualizada',
  };
  return labels[action] ?? action;
}

export type StockIndicatorTone = 'sold_out' | 'critical' | 'low' | 'available';

export interface StockIndicator {
  label: string;
  tone: StockIndicatorTone;
}

/**
 * Indicador visual de stock limitado para cualquier producto/paquete con stock
 * numérico finito (`stock !== null`). `null` = disponibilidad abierta/ilimitada.
 */
export function formatStockIndicator(stock?: number | null): StockIndicator | null {
  if (typeof stock !== 'number' || !Number.isFinite(stock) || stock >= 999_999) {
    return null;
  }
  const units = Math.max(0, Math.floor(stock));
  if (units <= 0) {
    return { label: 'Agotado', tone: 'sold_out' };
  }
  if (units === 1) {
    return { label: 'Queda 1', tone: 'critical' };
  }
  if (units <= 5) {
    return { label: `Quedan ${units}`, tone: 'low' };
  }
  return { label: `${units} disponibles`, tone: 'available' };
}

/**
 * Etiqueta comercial de la esquina de la tarjeta (`COMBO`, `PIN`, `GIFT CARD`,
 * `POPULAR`, etc.). El indicador numérico de stock ahora se renderiza aparte
 * mediante `formatStockIndicator`, así que evitamos duplicar `X en stock` o
 * `LIMITADO` cuando ya hay stock finito.
 */
export function formatProductBadge(product: {
  badge: string | null;
  stock?: number | null;
}): string | null {
  const hasFiniteStock =
    typeof product.stock === 'number' &&
    Number.isFinite(product.stock) &&
    product.stock < 999_999;
  if (hasFiniteStock && product.badge && (product.badge === 'LIMITADO' || /^\d+\s+en\s+stock$/i.test(product.badge))) {
    return null;
  }
  return product.badge;
}

export function isBinancePay(order: {
  payment?: { method?: string | null } | null;
}): boolean {
  return (order.payment?.method ?? '').toLowerCase() === 'binance_pay';
}

export function isUsdPaymentMethod(order: {
  payment?: { method?: string | null } | null;
  pricing?: {
    totalUsd?: number | null;
    walletAppliedUsd?: number | null;
    amountDueUsd?: number | null;
  } | null;
}): boolean {
  const method = (order.payment?.method ?? '').toLowerCase();
  if (method === 'binance_pay' || method === 'wallet' || method === 'zinli') {
    return true;
  }
  const walletApplied = order.pricing?.walletAppliedUsd ?? 0;
  const totalUsd = order.pricing?.totalUsd ?? 0;
  const remainingUsd = order.pricing?.amountDueUsd ?? totalUsd - walletApplied;
  return walletApplied > 0 && remainingUsd <= 0;
}

export function formatOrderPrimaryUsd(order: {
  payment?: { method?: string | null } | null;
  pricing?: { totalUsd?: number | null } | null;
}): string {
  return `${formatUsd(order.pricing?.totalUsd)} ${isBinancePay(order) ? 'USDT' : 'USD'}`;
}

/**
 * Etiqueta legible del método de pago, incluyendo combinación mixta cuando
 * parte de la orden se cubrió con RefillCoins y el resto con banco/Binance.
 */
export function formatOrderPaymentMethod(order: {
  payment: { method: string };
  pricing: {
    totalUsd: number;
    walletAppliedUsd?: number;
    amountDueUsd?: number;
  };
}): string {
  const method = order.payment.method.toLowerCase();
  const methodLabel =
    method === 'transfer'
      ? 'Transferencia'
      : method === 'binance_pay'
        ? 'Binance Pay'
        : method === 'wallet'
          ? 'RefillCoins'
          : method === 'zinli'
            ? 'Zinli'
            : 'Pago Móvil';

  const walletApplied = order.pricing.walletAppliedUsd ?? 0;
  const remainingUsd = Math.max(
    0,
    order.pricing.amountDueUsd ?? order.pricing.totalUsd - walletApplied
  );

  if (walletApplied > 0 && remainingUsd > 0 && method !== 'wallet') {
    return `RefillCoins (${formatUsd(walletApplied)}) + ${methodLabel} (${formatUsd(remainingUsd)})`;
  }
  if (method === 'wallet' || (walletApplied > 0 && remainingUsd <= 0)) {
    return 'RefillCoins';
  }
  return methodLabel;
}
