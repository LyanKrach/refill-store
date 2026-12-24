/**
 * Construcción del enlace de WhatsApp para productos manuales (Categoría B).
 *
 * Formato exigido por las especificaciones:
 *   https://wa.me/{NUMERO}?text={MENSAJE_ENCODEADO}
 */
import { formatBs } from '../lib/money';
import { describeOrder } from '../lib/orderItem';
import type { ManualWhatsappHandoff, Order, PlayerField } from '../types/models';

/**
 * Deja el número en el formato internacional que exige `wa.me`.
 *
 * Quitar los símbolos no basta: el cliente escribe su teléfono como lo dice en
 * Venezuela —`0424 274 7224`— y `wa.me/04242747224` da error, porque espera
 * código de país y sin el cero de marcación nacional. Tiene que quedar
 * `584242747224`.
 *
 * Lo que no reconoce se devuelve sólo sin símbolos, sin inventarle un país: un
 * número extranjero ya viene con su propio código y anteponerle 58 lo rompería.
 */
export function normalizeWhatsappNumber(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';

  // Ya viene completo: `584242747224`. Es como se guardan los números propios
  // de la tienda en la configuración, así que este caso no debe tocarse.
  if (digits.startsWith('58') && digits.length === 12) return digits;

  // Formato nacional con el cero de marcación: `04242747224`.
  if (digits.startsWith('0') && digits.length === 11) return `58${digits.slice(1)}`;

  // Sin cero y sin país: `4242747224`. Se acepta móvil (4) y fijo (2).
  if (digits.length === 10 && /^[24]/.test(digits)) return `58${digits}`;

  return digits;
}

export interface ManualMessageInput {
  gameName: string;
  productName: string;
  playerId: string;
  /**
   * Resto de datos de la cuenta a recargar, ya etiquetados
   * (`[{ label: 'Zone ID', value: '2345' }]`).
   *
   * Van en el mensaje porque sin ellos el asesor no puede completar la entrega:
   * un Mobile Legends sin Zone ID, o un Roblox sin la clave, no se recarga.
   */
  extraFields?: Array<{ label: string; value: string }>;
  amountBs: number;
  reference: string;
  orderCode: string;
}

export function extractReferenceLast5(reference: string | null | undefined): string {
  const cleaned = String(reference ?? '').replace(/[^A-Za-z0-9]/g, '');
  if (!cleaned) return 'N/D';
  return cleaned.slice(-5);
}

export function resolveOrderDeliveryEmail(order: Pick<Order, 'deliveryEmail' | 'playerFields' | 'playerId' | 'providerFamily'>): string | null {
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

export interface ManualHandoffMessageInput {
  orderCode: string;
  category: string;
  productName: string;
  amountBs: number;
  amountUsd: number;
  referenceLast5: string;
  paymentVerified: boolean;
  deliveryEmail?: string | null;
  playerId?: string | null;
  extraFields?: Array<{ label: string; value: string }>;
}

export function buildManualHandoffMessage(input: ManualHandoffMessageInput): string {
  const lines = [
    'Hola Refill Store, completé mi pedido en la web:',
    '',
    `Orden: ${input.orderCode}`,
    `Categoría: ${input.category}`,
    `Producto: ${input.productName}`,
    `Monto pagado: ${formatBs(input.amountBs)} Bs ($${Number(input.amountUsd ?? 0).toFixed(2)} USD)`,
    `Referencia (últimos 5): ${input.referenceLast5 || 'N/D'}`,
    `Estado de pago: ${input.paymentVerified ? 'Validado automáticamente ✅' : 'Pendiente de validación ⏳'}`,
  ];

  const email = input.deliveryEmail?.trim();
  if (email) {
    lines.push(`Correo destino: ${email}`);
  } else if (input.playerId?.trim()) {
    lines.push(`Datos de la cuenta: ${input.playerId.trim()}`);
  }

  for (const field of input.extraFields ?? []) {
    if (field.value.trim()) lines.push(`${field.label}: ${field.value.trim()}`);
  }

  return lines.join('\n');
}

export function buildManualHandoff(
  order: Order,
  adminNumber: string,
  fields: PlayerField[] = [],
  options?: { paymentVerified?: boolean; referenceOverride?: string | null }
): ManualWhatsappHandoff {
  const deliveryEmail = resolveOrderDeliveryEmail(order);
  const paymentVerified =
    options?.paymentVerified ??
    (Boolean(order.payment?.verifiedAt) || ['paid', 'awaiting_manual', 'completed'].includes(order.status));
  const referenceLast5 = extractReferenceLast5(options?.referenceOverride ?? order.payment?.reference);
  const productName = describeOrder(order);
  const category =
    order.providerFamily === 'ia'
      ? 'IA'
      : order.providerFamily === 'streaming'
        ? 'Streaming'
        : order.gameName || 'Manual';
  const amountBs = Number(order.pricing?.totalBs ?? order.montoBs ?? 0);
  const amountUsd = Number(order.pricing?.totalUsd ?? order.montoUsd ?? 0);

  const extraFields = fields
    .filter((field) => field.providerField !== 'player_id' && field.key !== 'deliveryEmail' && field.key !== 'targetEmail')
    .map((field) => ({ label: field.label, value: order.playerFields?.[field.key] ?? '' }))
    .filter((entry) => entry.value.length > 0);

  const message = buildManualHandoffMessage({
    orderCode: order.code,
    category,
    productName,
    amountBs,
    amountUsd,
    referenceLast5,
    paymentVerified,
    deliveryEmail,
    playerId: deliveryEmail ? null : order.playerId,
    extraFields,
  });

  return {
    code: order.code,
    category,
    productName,
    amountBs,
    amountUsd,
    referenceLast5,
    paymentVerified,
    deliveryEmail,
    whatsappUrl: buildWhatsappUrl(adminNumber, message),
    message,
  };
}

export function buildManualMessage(input: ManualMessageInput): string {
  const extras = (input.extraFields ?? []).map(
    (field) => `   • ${field.label}: ${field.value}`
  );

  return [
    '🛒 NUEVA RECARGA MANUAL - REFILL STORE',
    '',
    `🎮 Producto: ${input.gameName}`,
    `📦 Paquete: ${input.productName}`,
    `👤 Datos de la cuenta: ${input.playerId}`,
    ...extras,
    `💵 Monto Pagado: ${formatBs(input.amountBs)} Bs`,
    `🧾 N° de Referencia: ${input.reference}`,
    `🔖 Orden: ${input.orderCode}`,
    '📌 Estado: ✅ Pago Verificado en Web',
  ].join('\n');
}

export function buildWhatsappUrl(number: string, message: string): string {
  return `https://wa.me/${normalizeWhatsappNumber(number)}?text=${encodeURIComponent(message)}`;
}

/** Enlace listo para el cliente a partir de una orden manual ya pagada. */
export function buildManualOrderUrl(
  order: Order,
  adminNumber: string,
  fields: PlayerField[] = []
): string {
  return buildManualHandoff(order, adminNumber, fields).whatsappUrl;
}

/** Enlace genérico de soporte, con la orden como contexto si aplica. */
export function buildSupportUrl(
  supportNumber: string,
  options: { orderCode?: string; topic?: string } = {}
): string {
  const lines = ['Hola Refill Store 👋'];
  if (options.orderCode) lines.push(`Necesito ayuda con mi orden ${options.orderCode}.`);
  if (options.topic) lines.push(options.topic);
  return buildWhatsappUrl(supportNumber, lines.join('\n'));
}
