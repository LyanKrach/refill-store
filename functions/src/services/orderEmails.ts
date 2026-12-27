/**
 * Decide cuándo escribirle al cliente y con qué.
 *
 * Separado del transporte (`email.ts`) y de las plantillas
 * (`emailTemplates.ts`): aquí sólo viven las reglas de negocio —si toca enviar,
 * a quién, y que no se envíe dos veces—.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { auth, db, orders, games, now } from '../config/firebase';
import { log } from '../lib/logger';
import { DEFAULT_REPLY_TO, SALES_FROM, send } from './email';
import { deliversCodes, renderOrderEmail, type EmailKind, type RenderedEmail } from './emailTemplates';
import { resolvePlayerFields } from './catalog';
import { formatBs, formatUsd } from '../lib/money';
import { describeOrder } from '../lib/orderItem';
import { getConfig } from './settings';
import * as usersService from './users';
import type { AppConfig, Game, Order, UserProfile } from '../types/models';

/** Interruptor del panel que gobierna cada tipo de correo. */
const INTERRUPTOR: Record<EmailKind, 'onPaymentVerified' | 'onDelivered' | 'onDispatchFailed'> = {
  payment_verified: 'onPaymentVerified',
  delivered: 'onDelivered',
  dispatch_failed: 'onDispatchFailed',
};

function isValidEmail(value: unknown): value is string {
  return typeof value === 'string' && value.trim().includes('@') && value.trim().length >= 5;
}

/**
 * Obtiene siempre el correo real del comprador revisando el payload de la orden,
 * el documento `users/{uid}` en Firestore y Firebase Auth si no vino en la orden.
 */
async function resolveCustomerEmail(
  order: Order
): Promise<{ email: string | null; profile: UserProfile | null; fromFallback: boolean }> {
  const rawOrder = order as unknown as Record<string, unknown>;
  const directCandidates = [
    order.user?.email,
    rawOrder.userEmail,
    rawOrder.customerEmail,
    rawOrder.email,
    rawOrder.clienteContacto,
  ];

  let resolvedEmail: string | null = null;
  let fromFallback = false;

  for (const candidate of directCandidates) {
    if (isValidEmail(candidate)) {
      resolvedEmail = candidate.trim();
      fromFallback = candidate !== order.user?.email;
      break;
    }
  }

  const uid = (order.uid || '').trim();
  const isGuestUid = !uid || uid.startsWith('whatsapp:') || uid === 'guest';
  const profile = !isGuestUid ? await usersService.getProfileOrNull(uid) : null;

  if (!resolvedEmail && isValidEmail(profile?.email)) {
    resolvedEmail = profile.email.trim();
    fromFallback = true;
  }

  if (!resolvedEmail && !isGuestUid) {
    try {
      const authUser = await auth.getUser(uid);
      if (isValidEmail(authUser.email)) {
        resolvedEmail = authUser.email.trim();
        fromFallback = true;
      }
    } catch {
      // El usuario puede no existir en Firebase Auth si fue importado externamente.
    }
  }

  return { email: resolvedEmail, profile, fromFallback };
}

/**
 * Reserva el envío antes de mandarlo.
 *
 * Se marca primero y se envía después, no al revés: ante dos ejecuciones a la
 * vez —el despacho automático y un reintento del panel, por ejemplo— es
 * preferible perder un correo que mandarle al cliente dos comprobantes de la
 * misma compra. Si el envío falla, la marca se retira para poder reintentarlo.
 */
async function claim(orderId: string, kind: EmailKind): Promise<boolean> {
  const ref = orders().doc(orderId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;

    const rawEnviados = snap.get('emailsSent');
    const yaEnviados = Array.isArray(rawEnviados) ? (rawEnviados as string[]) : [];
    if (yaEnviados.includes(kind)) return false;

    tx.set(ref, { emailsSent: FieldValue.arrayUnion(kind) }, { merge: true });
    return true;
  });
}

async function release(orderId: string, kind: EmailKind): Promise<void> {
  await orders()
    .doc(orderId)
    .set({ emailsSent: FieldValue.arrayRemove(kind) }, { merge: true })
    .catch(() => undefined);
}

async function recordOrderEmailDiagnostics(
  orderId: string,
  patch: Record<string, unknown>
): Promise<void> {
  await orders()
    .doc(orderId)
    .set(patch, { merge: true })
    .catch(() => undefined);
}

function escapeHtml(value: string | null | undefined): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function maskGiftCode(code: string): string {
  const clean = code.trim();
  if (!clean) return 'Disponible en el detalle de tu orden';
  if (clean.length <= 4) return '••••';
  return `••••-••••-${clean.slice(-4).toUpperCase()}`;
}

export interface GiftCardEmailOptions {
  isTest?: boolean;
  recipientEmail?: string | null;
  region?: string | null;
}

/**
 * Plantilla dedicada para entrega de Gift Cards / PINs / claves digitales.
 * Por seguridad nunca incluye el código en texto plano: muestra una vista
 * enmascarada y enlaza al detalle autenticado de la orden (`/orden/:id`).
 */
export function buildGiftCardCodeDeliveryEmail(
  order: Order,
  config: AppConfig,
  options: GiftCardEmailOptions = {}
): RenderedEmail {
  const storeName = config.storeName || 'Refill Store';
  const orderCode = order.code || order.id;
  const orderUrl = `https://recargasrefillstore.com/orden/${encodeURIComponent(order.id)}`;
  const gameTitle = order.gameName || order.juego || 'Gift Card';
  const region =
    (options.region ?? '').trim() ||
    (typeof order.playerFields?.region === 'string' ? order.playerFields.region.trim() : '');
  const gameAndRegion = region ? `${gameTitle} (${region})` : gameTitle;
  const denomination = describeOrder(order);
  const qty = order.pricing?.quantity ?? 1;
  const pricing = order.pricing;
  const totalBs = pricing?.totalBs > 0 ? `${formatBs(pricing.totalBs)} Bs` : 'Pagado con saldo';
  const totalUsd = formatUsd(pricing?.totalUsd ?? order.montoUsd ?? 0);
  const deliveryMail = (options.recipientEmail ?? order.deliveryEmail ?? '').trim();

  const rawCodes = Array.isArray(order.deliveredCodes)
    ? order.deliveredCodes.filter((c) => typeof c === 'string' && c.trim().length > 0)
    : [];
  const maskedLines =
    rawCodes.length > 0
      ? rawCodes.map((c) => maskGiftCode(c))
      : ['Disponible de forma segura en tu orden'];

  const mode = config.supportChannelMode || 'both';
  const supportNumber = String(config.whatsapp?.supportNumber ?? '').replace(/\D/g, '');
  const showWa = (mode === 'both' || mode === 'whatsapp') && Boolean(supportNumber);
  const showTg = mode === 'both' || mode === 'telegram';
  const soporteWa = showWa ? `https://wa.me/${supportNumber}` : null;
  const soporteTg = showTg
    ? `https://t.me/${String(config.telegramSupportBotUsername || 'V2RefillBot').replace(/^@/, '')}?start=orden_${encodeURIComponent(orderCode)}`
    : null;

  const badgeText = options.isTest ? 'PRUEBA · CÓDIGO LISTO' : 'CÓDIGO ENTREGADO';
  const badgeColor = options.isTest ? '#B45309' : '#0E7A4E';
  const subjectPrefix = options.isTest ? '[PRUEBA] ' : '';
  const subject = `${subjectPrefix}Tu código de ${gameTitle} está listo · Orden ${orderCode}`;

  const rowHtml = (label: string, value: string, strong = false) => `<tr>
    <td style="padding:8px 0;color:#9ca3af;font-size:14px;">${escapeHtml(label)}</td>
    <td style="padding:8px 0;text-align:right;font-size:14px;color:#e5e7eb;${strong ? 'font-weight:700;' : ''}">${escapeHtml(value)}</td>
  </tr>`;

  const codeRowsHtml = maskedLines
    .map(
      (masked, i) => `<tr>
        <td style="padding:10px 14px;background:#111827;border:1px solid #374151;border-radius:10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px;color:#f9fafb;letter-spacing:0.6px;">
          ${rawCodes.length > 1 ? `Código ${i + 1}: ` : ''}${escapeHtml(masked)}
        </td>
      </tr>`
    )
    .join('<tr><td style="height:8px;"></td></tr>');

  const html = `<!doctype html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0b0f19;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#e5e7eb;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">Tu código de ${escapeHtml(gameTitle)} para la orden ${escapeHtml(orderCode)} ya está listo en Refill Store.</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0b0f19;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#1f2937;border-radius:16px;overflow:hidden;border:1px solid #374151;">
        <tr><td style="background:#111827;padding:22px 28px;text-align:center;border-bottom:1px solid #374151;">
          <img src="https://recargasrefillstore.com/brand/emblem-128.png" alt="Refill Store" width="36" height="36" style="vertical-align:middle;margin-right:10px;border-radius:8px;display:inline-block;" /><span style="color:#ffffff;font-size:22px;font-weight:700;vertical-align:middle;">${escapeHtml(storeName)}</span>
        </td></tr>
        <tr><td style="padding:28px 28px 8px;">
          <span style="display:inline-block;background:${badgeColor};color:#ffffff;font-size:11px;font-weight:700;letter-spacing:.6px;padding:6px 12px;border-radius:999px;">${escapeHtml(badgeText)}</span>
          <h1 style="margin:14px 0 8px;font-size:23px;color:#ffffff;">¡Tu código digital está listo!</h1>
          <p style="margin:0;font-size:14px;line-height:1.6;color:#9ca3af;">
            ${options.isTest
              ? 'Este es un correo de prueba enviado desde el panel admin. No se modificó el estado de la orden.'
              : 'Por seguridad no enviamos el PIN completo por correo electrónico. A continuación ves una vista previa protegida; abre tu orden con sesión iniciada para copiarlo.'}
          </p>
        </td></tr>
        <tr><td style="padding:18px 28px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
            ${codeRowsHtml}
          </table>
        </td></tr>
        <tr><td style="padding:20px 28px 0;text-align:center;">
          <a href="${orderUrl}" style="display:inline-block;background:#e2373b;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;padding:12px 24px;border-radius:10px;">Ver mi código en la orden</a>
        </td></tr>
        <tr><td style="padding:24px 28px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
            <tr><td colspan="2" style="padding-bottom:8px;font-size:12px;font-weight:700;letter-spacing:.5px;color:#9ca3af;border-bottom:1px solid #374151;">RESUMEN DE LA ORDEN</td></tr>
            ${rowHtml('Orden', orderCode, true)}
            ${rowHtml('Juego / región', gameAndRegion)}
            ${rowHtml('Denominación', denomination)}
            ${rowHtml('Cantidad', String(qty))}
            ${deliveryMail ? rowHtml('Correo de entrega', deliveryMail) : ''}
            <tr><td colspan="2" style="padding-top:10px;border-top:1px solid #374151;"></td></tr>
            <tr>
              <td style="padding:10px 0;font-size:15px;font-weight:700;color:#e5e7eb;">Total</td>
              <td style="padding:10px 0;text-align:right;">
                <span style="display:block;font-size:20px;font-weight:800;color:#e2373b;">${escapeHtml(totalUsd)}</span>
                <span style="display:block;font-size:12px;color:#9ca3af;">${escapeHtml(totalBs)}</span>
              </td>
            </tr>
          </table>
        </td></tr>
        <tr><td style="padding:22px 28px 0;">
          <div style="padding:14px 16px;background:#111827;border:1px solid #374151;border-radius:10px;">
            <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:#ffffff;letter-spacing:.4px;">CÓMO CANJEAR</p>
            <ol style="margin:0;padding-left:18px;font-size:13px;line-height:1.55;color:#9ca3af;">
              <li>Abre el enlace de tu orden con tu cuenta de Refill Store iniciada.</li>
              <li>Copia tu código o PIN y verifica que coincida con la región indicada.</li>
              <li>Cánjealo en la plataforma oficial correspondiente y no lo compartas con terceros.</li>
            </ol>
          </div>
        </td></tr>
        <tr><td style="padding:22px 28px 28px;">
          <p style="margin:0;font-size:13px;line-height:1.6;color:#9ca3af;">
            ¿Necesitas ayuda? Responde a este correo${
              soporteWa && soporteTg
                ? ` o escríbenos por <a href="${soporteWa}" style="color:#e2373b;">WhatsApp</a> o <a href="${soporteTg}" style="color:#e2373b;">Telegram</a>`
                : soporteWa
                  ? ` o escríbenos por <a href="${soporteWa}" style="color:#e2373b;">WhatsApp</a>`
                  : soporteTg
                    ? ` o escríbenos por <a href="${soporteTg}" style="color:#e2373b;">Telegram</a>`
                    : ''
            }.
          </p>
        </td></tr>
        <tr><td style="padding:18px 28px;background:#111827;text-align:center;border-top:1px solid #374151;">
          <p style="margin:0;font-size:12px;color:#9ca3af;"><a href="https://recargasrefillstore.com" style="color:#9ca3af;text-decoration:none;">recargasrefillstore.com</a> · Comprobante automático de seguridad</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  const text = [
    `${badgeText} - ${storeName}`,
    '',
    `Orden: ${orderCode}`,
    `Juego / región: ${gameAndRegion}`,
    `Denominación: ${denomination}`,
    `Cantidad: ${qty}`,
    deliveryMail ? `Correo de entrega: ${deliveryMail}` : '',
    `Código/PIN (protegido): ${maskedLines.join(' | ')}`,
    `Total: ${totalUsd} (${totalBs})`,
    '',
    `Ver tu código en la orden: ${orderUrl}`,
    '',
    'Cómo canjear: inicia sesión en tu orden, copia el código, verifica la región y cánjealo en la plataforma oficial.',
    options.isTest ? 'Nota: correo de prueba admin (no altera la orden).' : '',
  ]
    .filter(Boolean)
    .join('\n');

  return { subject, html, text };
}

/**
 * Envía el correo que corresponde al estado de la orden únicamente al cliente. Nunca lanza.
 */
export async function sendOrderEmail(kind: EmailKind, orderId: string): Promise<void> {
  try {
    const config = await getConfig();
    if (config.email?.enabled === false) return;
    if (config.email?.[INTERRUPTOR[kind]] === false) return;

    const snap = await orders().doc(orderId).get();
    if (!snap.exists) return;

    const order = { id: snap.id, ...snap.data() } as Order;
    const { email: fallbackDest, profile, fromFallback } = await resolveCustomerEmail(order);
    const optionalDeliveryEmail = isValidEmail(order.deliveryEmail)
      ? order.deliveryEmail.trim()
      : null;
    const destinatario =
      kind === 'delivered' && deliversCodes(order) && optionalDeliveryEmail
        ? optionalDeliveryEmail
        : fallbackDest;

    if (!destinatario) {
      log.warn('Orden sin correo de cliente para enviar notificación', {
        orderId,
        code: order.code,
        uid: order.uid,
        kind,
      });
      await recordOrderEmailDiagnostics(orderId, {
        lastEmailError: `Sin correo de comprador para enviar '${kind}'`,
        lastEmailErrorAt: now(),
      });
      return;
    }

    if (fromFallback) {
      order.user = {
        email: destinatario,
        displayName: order.user?.displayName ?? profile?.displayName ?? null,
        photoURL: order.user?.photoURL ?? profile?.photoURL ?? null,
      };
      await recordOrderEmailDiagnostics(orderId, {
        'user.email': destinatario,
      });
    }

    // El cliente puede haber apagado los avisos de sus órdenes en su perfil.
    const skipCustomerByPreference = profile?.preferences?.notifyOrderUpdates === false;

    if (!(await claim(orderId, kind))) return;

    // Las etiquetas reales de cada campo del juego («Zone ID», no `zoneId`).
    const gameSnap = await games().doc(order.gameId).get();
    const playerFields = gameSnap.exists
      ? resolvePlayerFields({ id: gameSnap.id, ...gameSnap.data() } as Game)
      : [];

    const rendered =
      kind === 'delivered' && deliversCodes(order)
        ? buildGiftCardCodeDeliveryEmail(order, config, {
            recipientEmail: destinatario,
          })
        : renderOrderEmail(kind, order, config, playerFields);

    const customerResult = skipCustomerByPreference
      ? { sent: true, reason: null, messageId: 'skipped-by-user-preference' }
      : await send(
          {
            to: destinatario,
            from: SALES_FROM,
            replyTo: DEFAULT_REPLY_TO,
            ...rendered,
          },
          { channel: kind === 'payment_verified' ? 'bulk' : 'critical' }
        );

    if (!customerResult.sent) {
      await release(orderId, kind);
      await recordOrderEmailDiagnostics(orderId, {
        lastEmailError: customerResult.reason ?? 'Error desconocido al enviar correo',
        lastEmailErrorAt: now(),
      });
      log.warn('Correo de orden no enviado al cliente', {
        orderId,
        kind,
        to: destinatario,
        reason: customerResult.reason,
      });
      return;
    }

    await recordOrderEmailDiagnostics(orderId, {
      lastEmailError: null,
      lastEmailSentAt: now(),
      lastEmailMessageId: customerResult.messageId ?? null,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[Email Error] orderId: ${orderId} kind: ${kind} error: ${reason}`);
    log.warn('Fallo al preparar el correo de la orden', {
      orderId,
      kind,
      error: reason,
    });
    await release(orderId, kind);
    await recordOrderEmailDiagnostics(orderId, {
      lastEmailError: reason,
      lastEmailErrorAt: now(),
    });
  }
}

export type TestEmailTemplate =
  | 'auto'
  | 'gift_card_code'
  | 'payment_verified'
  | 'delivered'
  | 'dispatch_failed';

/**
 * Envía un correo de muestra desde el panel admin sin alterar el estado de la
 * orden ni sus marcas `emailsSent` / diagnósticos.
 */
export async function sendTestOrderEmail(params: {
  orderId: string;
  toEmail: string;
  template?: TestEmailTemplate;
}): Promise<{ sent: boolean; subject: string; templateUsed: string; reason: string | null; messageId: string | null }> {
  const { orderId, toEmail, template = 'auto' } = params;
  const config = await getConfig();
  const snap = await orders().doc(orderId).get();
  if (!snap.exists) {
    throw new Error('Orden no encontrada.');
  }
  const order = { id: snap.id, ...snap.data() } as Order;

  const gameSnap = order.gameId ? await games().doc(order.gameId).get() : null;
  const playerFields = gameSnap?.exists
    ? resolvePlayerFields({ id: gameSnap.id, ...gameSnap.data() } as Game)
    : [];

  const useGiftCardTemplate =
    template === 'gift_card_code' ||
    (template === 'auto' && deliversCodes(order));

  const templateUsed = useGiftCardTemplate
    ? 'gift_card_code'
    : template === 'auto'
      ? 'delivered'
      : template;

  const rendered = useGiftCardTemplate
    ? buildGiftCardCodeDeliveryEmail(order, config, {
        isTest: true,
        recipientEmail: toEmail,
      })
    : (() => {
        const base = renderOrderEmail(templateUsed as EmailKind, order, config, playerFields);
        return {
          ...base,
          subject: `[PRUEBA] ${base.subject}`,
        };
      })();

  const result = await send(
    {
      to: toEmail,
      from: SALES_FROM,
      replyTo: DEFAULT_REPLY_TO,
      ...rendered,
    },
    { channel: 'critical' }
  );

  return {
    sent: result.sent,
    subject: rendered.subject,
    templateUsed,
    reason: result.reason ?? null,
    messageId: result.messageId ?? null,
  };
}
