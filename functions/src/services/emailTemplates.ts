/**
 * Plantillas de los correos al cliente.
 *
 * Escritas con tablas y estilos en línea a propósito: los clientes de correo
 * ignoran las hojas de estilo y buena parte no entiende flexbox ni grid. Lo que
 * en la web sería una `div` con clases, aquí tiene que ser una `<table>`.
 *
 * El fondo va claro aunque la tienda sea oscura. Gmail y Outlook reescriben los
 * colores en modo oscuro de formas impredecibles, y un correo que se ve roto es
 * peor que uno sobrio.
 */
import { formatBs, formatUsd } from '../lib/money';
import { describeOrder } from '../lib/orderItem';
import { orderDeliversCodes, type OrderCodeClassificationOrder } from '../lib/orderDelivery';
import type { AppConfig, Order, PlayerField } from '../types/models';

/** Los tres momentos en que se le escribe al cliente. */
export type EmailKind = 'payment_verified' | 'delivered' | 'dispatch_failed';

const MARCA = '#e2373b';
const TEXTO = '#e5e7eb';
const SUAVE = '#9ca3af';
const BORDE = '#374151';

function escape(value: string | null | undefined): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDate(order: Order): string {
  try {
    return new Intl.DateTimeFormat('es-VE', {
      dateStyle: 'long',
      timeStyle: 'short',
      timeZone: 'America/Caracas',
    }).format(order.createdAt.toDate());
  } catch {
    return '';
  }
}

/** Fila de la tabla de datos. */
function row(label: string, value: string, opciones: { fuerte?: boolean } = {}): string {
  return `<tr>
    <td style="padding:9px 0;color:${SUAVE};font-size:14px;">${escape(label)}</td>
    <td style="padding:9px 0;text-align:right;font-size:14px;color:${TEXTO};${
      opciones.fuerte ? 'font-weight:700;' : ''
    }">${escape(value)}</td>
  </tr>`;
}

interface Contenido {
  titulo: string;
  cinta: string;
  cintaColor: string;
  mensaje: string;
  asunto: string;
}

/**
 * La orden entrega códigos (gift card) en vez de acreditar una cuenta.
 *
 * Decide el texto del correo de entrega: una gift card no tiene «cuenta
 * recargada» ni hay que entrar al juego, y los códigos NO viajan por correo
 * (un correo reenviado o leído por otro los regalaría): se ven en el detalle
 * de la orden, con la sesión del cliente.
 */
export function deliversCodes(order: OrderCodeClassificationOrder): boolean {
  return orderDeliversCodes(order);
}

/** Enlace al detalle de la orden, donde el cliente ve sus códigos. */
function enlaceOrden(order: Order): string {
  return `https://recargasrefillstore.com/orden/${encodeURIComponent(order.id)}`;
}

function contenidoPara(kind: EmailKind, order: Order): Contenido {
  switch (kind) {
    case 'payment_verified':
      return {
        asunto: `Recibimos tu pago · Orden ${order.code}`,
        titulo: '¡Pago confirmado!',
        cinta: 'PAGO VERIFICADO',
        cintaColor: '#0E7A4E',
        mensaje:
          'Verificamos tu pago con el banco y ya estamos procesando tu recarga. ' +
          'Te avisamos apenas esté acreditada.',
      };
    case 'delivered':
      if (deliversCodes(order)) {
        return {
          asunto: `Tu código está listo · Orden ${order.code}`,
          titulo: '¡Tu código está listo!',
          cinta: 'ENTREGADO',
          cintaColor: '#0E7A4E',
          mensaje:
            `Ya tenemos ${escapeSafe(describeOrder(order))}. Por seguridad el código no va en este correo: ` +
            `míralo en el <a href="${enlaceOrden(order)}" style="color:${MARCA};">detalle de tu orden</a> ` +
            'con tu sesión iniciada. Guárdalo y no lo compartas con nadie.',
        };
      }
      return {
        asunto: `Tu recarga está lista · Orden ${order.code}`,
        titulo: '¡Tu recarga fue entregada!',
        cinta: 'ENTREGADO',
        cintaColor: '#0E7A4E',
        mensaje:
          `Ya acreditamos ${escapeSafe(describeOrder(order))} en la cuenta ${escapeSafe(order.playerId)}. ` +
          'Entra al juego y revisa; si no lo ves de inmediato, cierra sesión y vuelve a entrar.',
      };
    case 'dispatch_failed':
      return {
        asunto: `Estamos resolviendo tu orden ${order.code}`,
        titulo: 'Estamos resolviendo tu recarga',
        cinta: 'EN REVISIÓN',
        cintaColor: '#B45309',
        mensaje:
          'Estamos procesando tu orden manualmente. Si no se completa en 1 hora, se te devuelve el saldo automáticamente. ' +
          'No hace falta que pagues de nuevo ni que crees otra orden.',
      };
  }
}

/** Igual que `escape`, pero pensado para incrustar en frases ya construidas. */
function escapeSafe(value: string | null | undefined): string {
  return escape(String(value ?? ''));
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export function renderOrderEmail(
  kind: EmailKind,
  order: Order,
  config: AppConfig,
  playerFields: PlayerField[] = []
): RenderedEmail {
  const c = contenidoPara(kind, order);
  const pricing = order.pricing;

  // Los datos de la cuenta, con la etiqueta real de cada juego. Las contraseñas
  // no viajan por correo aunque el juego las pida. Una gift card no tiene
  // cuenta recargada: no se lista ninguno.
  const conCodigos = kind === 'delivered' && deliversCodes(order);
  const camposBase =
    playerFields.length > 0
      ? playerFields
      : [{ key: 'playerId', label: 'ID de jugador', sensitive: false } as PlayerField];
  const camposJugador = conCodigos
    ? ''
    : camposBase
        .filter((field) => !field.sensitive)
        .map((field) => {
          const value =
            order.playerFields?.[field.key] ?? (field.key === 'playerId' ? order.playerId : '');
          return value ? row(field.label, value) : '';
        })
        .join('');

  const descuentos = [
    pricing.discountUsd > 0
      ? row(
          pricing.couponCode ? `Descuento (${pricing.couponCode})` : 'Descuento',
          `− ${formatUsd(pricing.discountUsd)}`
        )
      : '',
    (pricing.walletAppliedUsd ?? 0) > 0
      ? row('Saldo a favor aplicado', `− ${formatUsd(pricing.walletAppliedUsd)}`)
      : '',
  ].join('');

  const totalBs = pricing.totalBs > 0 ? `${formatBs(pricing.totalBs)} Bs` : 'Pagado con saldo';

  const mode = config.supportChannelMode || 'both';
  const supportNumber = String(config.whatsapp?.supportNumber ?? '').replace(/\D/g, '');
  const showWa = (mode === 'both' || mode === 'whatsapp') && Boolean(supportNumber);
  const showTg = mode === 'both' || mode === 'telegram';
  const soporteWa = showWa ? `https://wa.me/${supportNumber}` : null;
  const soporteTg = showTg ? `https://t.me/${String(config.telegramSupportBotUsername || 'V2RefillBot').replace(/^@/, '')}?start=orden_${encodeURIComponent(order.code || '')}` : null;
  const storeName = config.storeName || 'Refill Store';
  const gameTitle = order.gameName || order.juego || 'Recarga';

  const html = `<!doctype html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0b0f19;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#e5e7eb">
  <!-- Resumen que algunos clientes muestran junto al asunto en la bandeja. -->
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escape(c.mensaje.replace(/<[^>]+>/g, '').slice(0, 120))}</div>

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0b0f19;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#1f2937;border-radius:16px;overflow:hidden;border:1px solid ${BORDE};">

        <tr><td style="background:#111827;padding:22px 28px;text-align:center;border-bottom:1px solid ${BORDE};">
          <img src="https://recargasrefillstore.com/brand/emblem-128.png" alt="Refill Store" width="36" height="36" style="vertical-align:middle;margin-right:10px;border-radius:8px;display:inline-block;" /><span style="color:#ffffff;font-size:22px;font-weight:700;vertical-align:middle;">${escape(storeName)}</span>
        </td></tr>

        <tr><td style="padding:32px 28px 8px;">
          <span style="display:inline-block;background:${c.cintaColor};color:#ffffff;font-size:11px;font-weight:700;letter-spacing:.6px;padding:6px 12px;border-radius:999px;">${escape(c.cinta)}</span>
          <h1 style="margin:16px 0 8px;font-size:24px;color:#ffffff;">${escape(c.titulo)}</h1>
          <p style="margin:0;font-size:15px;line-height:1.6;color:${SUAVE};">${c.mensaje}</p>
        </td></tr>

        <tr><td style="padding:24px 28px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
            <tr><td colspan="2" style="padding-bottom:8px;font-size:12px;font-weight:700;letter-spacing:.5px;color:${SUAVE};border-bottom:1px solid ${BORDE};">DETALLE DE LA COMPRA</td></tr>
            ${row('Orden', order.code, { fuerte: true })}
            ${row('Fecha', formatDate(order))}
            ${row('Producto', gameTitle)}
            ${row('Paquete', describeOrder(order))}
            ${camposJugador}
          </table>
        </td></tr>

        <tr><td style="padding:24px 28px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
            <tr><td colspan="2" style="padding-bottom:8px;font-size:12px;font-weight:700;letter-spacing:.5px;color:${SUAVE};border-bottom:1px solid ${BORDE};">PAGO</td></tr>
            ${row('Subtotal', formatUsd(pricing.subtotalUsd))}
            ${descuentos}
            ${order.payment.reference ? row('Referencia', order.payment.reference) : ''}
            ${pricing.totalBs > 0 ? row('Tasa aplicada', `${formatBs(pricing.rate)} Bs / $`) : ''}
            <tr><td colspan="2" style="padding-top:12px;border-top:1px solid ${BORDE};"></td></tr>
            <tr>
              <td style="padding:10px 0;font-size:15px;font-weight:700;color:${TEXTO};">Total pagado</td>
              <td style="padding:10px 0;text-align:right;">
                <span style="display:block;font-size:22px;font-weight:800;color:${MARCA};">${escape(totalBs)}</span>
                <span style="display:block;font-size:13px;color:${SUAVE};">${escape(formatUsd(pricing.totalUsd))}</span>
              </td>
            </tr>
          </table>
        </td></tr>

        <tr><td style="padding:32px 28px;">
          <p style="margin:0 0 6px;font-size:14px;line-height:1.6;color:${SUAVE};">
            ¿Alguna duda con esta orden? Responde a este correo${
              soporteWa && soporteTg
                ? ` o escríbenos por <a href="${soporteWa}" style="color:${MARCA};">WhatsApp</a> o <a href="${soporteTg}" style="color:${MARCA};">Telegram</a>`
                : soporteWa
                  ? ` o escríbenos por <a href="${soporteWa}" style="color:${MARCA};">WhatsApp</a>`
                  : soporteTg
                    ? ` o escríbenos por <a href="${soporteTg}" style="color:${MARCA};">Telegram</a>`
                    : ''
            }.
          </p>
          <p style="margin:0;font-size:13px;color:#6b7280;">
            Este correo es el comprobante de tu orden ${escape(order.code)}. Consérvalo.
          </p>
        </td></tr>

        <tr><td style="padding:20px 28px;background:#111827;text-align:center;border-top:1px solid ${BORDE}">
          <p style="margin:0;font-size:12px;color:#9ca3af">Este es un correo automático de seguridad.</p>
          <p style="margin:4px 0 0;font-size:12px;color:#9ca3af"><a href="https://recargasrefillstore.com" style="color:#9ca3af;text-decoration:none">recargasrefillstore.com</a></p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  const text = [
    c.titulo,
    '',
    c.mensaje.replace(/<[^>]+>/g, ''),
    '',
    `Orden: ${order.code}`,
    `Fecha: ${formatDate(order)}`,
    `Producto: ${gameTitle}`,
    `Paquete: ${describeOrder(order)}`,
    conCodigos ? `Ver código: ${enlaceOrden(order)}` : `Cuenta recargada: ${order.playerId}`,
    order.payment?.reference ? `Referencia: ${order.payment.reference}` : '',
    `Total: ${totalBs} (${formatUsd(pricing.totalUsd)})`,
    '',
    `${storeName}`,
  ]
    .filter(Boolean)
    .join('\n');

  return { subject: c.asunto, html, text };
}
