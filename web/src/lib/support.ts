import type { ManualWhatsappHandoff, Order, PublicConfig } from '@/types/models';
import { formatBs } from '@/lib/format';

/**
 * Obtiene el username del bot de Telegram de soporte sin '@'.
 */
export function getTelegramBotUsername(config?: PublicConfig | null): string {
  return (config?.telegramSupportBotUsername || 'V2RefillBot').replace(/^@/, '');
}

/**
 * Construye el enlace de deep linking para una orden específica en Telegram.
 * - Si es manual: /start manual_RF-XXXXXX (reconoce la orden y alerta al admin con botones de acción).
 * - Si es automática/soporte: /start orden_RF-XXXXXX (consulta directa en vivo).
 */
export function buildTelegramOrderUrl(
  orderCode: string,
  isManual = false,
  config?: PublicConfig | null
): string {
  const username = getTelegramBotUsername(config);
  const cleanCode = (orderCode || '').trim();
  const prefix = isManual ? 'manual_' : 'orden_';
  return `https://t.me/${username}?start=${prefix}${encodeURIComponent(cleanCode)}`;
}

/**
 * Construye el enlace de soporte general en Telegram.
 * Por defecto abre el menú interactivo de bienvenida y FAQs (/start soporte).
 */
export function buildTelegramSupportUrl(
  config?: PublicConfig | null,
  startParam = 'soporte'
): string {
  const username = getTelegramBotUsername(config);
  return startParam
    ? `https://t.me/${username}?start=${encodeURIComponent(startParam)}`
    : `https://t.me/${username}`;
}

/**
 * Retorna las banderas de visibilidad de los canales de soporte según la configuración activa.
 */
export function getActiveSupportChannels(config?: PublicConfig | null) {
  const mode = config?.supportChannelMode ?? 'both';
  return {
    showWhatsapp: mode === 'both' || mode === 'whatsapp',
    showTelegram: mode === 'both' || mode === 'telegram',
    isBoth: mode === 'both',
  };
}

/**
 * Extrae los últimos 5 caracteres alfanuméricos de una referencia bancaria.
 */
export function extractReferenceLast5(reference: string | null | undefined): string {
  const cleaned = String(reference ?? '').replace(/[^A-Za-z0-9]/g, '');
  if (!cleaned) return 'N/D';
  return cleaned.slice(-5);
}

export function resolveOrderDeliveryEmail(order: {
  deliveryEmail?: string | null;
  playerFields?: Record<string, string> | null;
  playerId?: string | null;
  providerFamily?: string | null;
}): string | null {
  const direct = typeof order.deliveryEmail === 'string' ? order.deliveryEmail.trim() : '';
  if (direct) return direct;
  const fromFields =
    (typeof order.playerFields?.deliveryEmail === 'string' ? order.playerFields.deliveryEmail.trim() : '') ||
    (typeof order.playerFields?.targetEmail === 'string' ? order.playerFields.targetEmail.trim() : '');
  if (fromFields) return fromFields;
  if (order.providerFamily === 'ia' && typeof order.playerId === 'string' && order.playerId.includes('@')) {
    return order.playerId.trim();
  }
  return null;
}

export function buildManualHandoffMessage(input: {
  code: string;
  category: string;
  productName: string;
  amountBs: number;
  amountUsd: number;
  referenceLast5: string;
  paymentVerified: boolean;
  deliveryEmail?: string | null;
  playerId?: string | null;
}): string {
  const lines = [
    'Hola Refill Store, completé mi pedido en la web:',
    '',
    `Orden: ${input.code}`,
    `Categoría: ${input.category}`,
    `Producto: ${input.productName}`,
    `Monto pagado: ${formatBs(input.amountBs)} ($${Number(input.amountUsd ?? 0).toFixed(2)} USD)`,
    `Referencia (últimos 5): ${input.referenceLast5 || 'N/D'}`,
    `Estado de pago: ${input.paymentVerified ? 'Validado automáticamente ✅' : 'Pendiente de validación ⏳'}`,
  ];

  const email = input.deliveryEmail?.trim();
  if (email) {
    lines.push(`Correo destino: ${email}`);
  } else if (input.playerId?.trim()) {
    lines.push(`Datos de la cuenta: ${input.playerId.trim()}`);
  }

  return lines.join('\n');
}

export function resolveWhatsappTargetNumber(config?: PublicConfig | null): string {
  const rawNumber =
    config?.whatsapp?.supportNumber ||
    (config?.supportUrl ? config.supportUrl.replace(/.*wa\.me\/(\d+).*/, '$1') : null) ||
    '584122686326';
  return String(rawNumber).replace(/\D/g, '') || '584122686326';
}

export function buildManualHandoff(
  order: Pick<
    Order,
    'code' | 'productName' | 'gameName' | 'providerFamily' | 'playerId' | 'playerFields' | 'deliveryEmail' | 'pricing' | 'payment' | 'status'
  >,
  config?: PublicConfig | null,
  options?: { paymentVerified?: boolean; referenceOverride?: string | null }
): ManualWhatsappHandoff {
  const deliveryEmail = resolveOrderDeliveryEmail(order);
  const paymentVerified =
    options?.paymentVerified ??
    (Boolean(order.payment?.verifiedAt) || ['paid', 'awaiting_manual', 'completed'].includes(order.status));
  const referenceLast5 = extractReferenceLast5(options?.referenceOverride ?? order.payment?.reference);
  const category =
    order.providerFamily === 'ia'
      ? 'IA'
      : order.providerFamily === 'streaming'
        ? 'Streaming'
        : order.gameName || 'Manual';
  const amountBs = Number(order.pricing?.totalBs ?? 0);
  const amountUsd = Number(order.pricing?.totalUsd ?? 0);
  const message = buildManualHandoffMessage({
    code: order.code,
    category,
    productName: order.productName,
    amountBs,
    amountUsd,
    referenceLast5,
    paymentVerified,
    deliveryEmail,
    playerId: deliveryEmail ? null : order.playerId,
  });
  const cleanNumber = resolveWhatsappTargetNumber(config);
  return {
    code: order.code,
    category,
    productName: order.productName,
    amountBs,
    amountUsd,
    referenceLast5,
    paymentVerified,
    deliveryEmail,
    whatsappUrl: `https://wa.me/${cleanNumber}?text=${encodeURIComponent(message)}`,
    message,
  };
}

/**
 * Resuelve el enlace de WhatsApp para órdenes de entrega manual (`awaiting_manual` o en revisión).
 * Si `order.whatsappUrl` ya viene generado, lo devuelve directamente.
 * Si viene vacío o null, construye automáticamente el enlace `https://wa.me/...`
 * con el teléfono administrativo o de soporte de `config` y el mensaje prellenado.
 */
export function resolveManualWhatsappUrl(
  order: {
    code: string;
    productName: string;
    playerId?: string | null;
    playerFields?: Record<string, string> | null;
    deliveryEmail?: string | null;
    gameName?: string | null;
    providerFamily?: string | null;
    status?: string;
    pricing?: { totalBs?: number; totalUsd?: number } | null;
    payment?: { reference?: string | null; verifiedAt?: unknown } | null;
    whatsappUrl?: string | null;
  },
  config?: PublicConfig | null
): string | null {
  if (order.whatsappUrl && order.whatsappUrl.trim().length > 0) {
    return order.whatsappUrl.trim();
  }

  const cleanNumber = resolveWhatsappTargetNumber(config);
  if (!cleanNumber) return null;

  const deliveryEmail = resolveOrderDeliveryEmail(order);
  const paymentVerified =
    Boolean(order.payment?.verifiedAt) ||
    ['paid', 'awaiting_manual', 'completed'].includes(order.status ?? '');
  const message = buildManualHandoffMessage({
    code: order.code,
    category:
      order.providerFamily === 'ia'
        ? 'IA'
        : order.providerFamily === 'streaming'
          ? 'Streaming'
          : order.gameName || 'Manual',
    productName: order.productName,
    amountBs: Number(order.pricing?.totalBs ?? 0),
    amountUsd: Number(order.pricing?.totalUsd ?? 0),
    referenceLast5: extractReferenceLast5(order.payment?.reference),
    paymentVerified,
    deliveryEmail,
    playerId: deliveryEmail ? null : order.playerId,
  });

  return `https://wa.me/${cleanNumber}?text=${encodeURIComponent(message)}`;
}

