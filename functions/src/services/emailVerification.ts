import { auth } from '../config/firebase';
import { isBlockedEmailDomain } from '../lib/ids';
import { log } from '../lib/logger';
import type { AppConfig } from '../types/models';
import { getConfig } from './settings';
import { send, type SendResult } from './email';

const MAIN_ORIGIN = 'https://recargasrefillstore.com';
const APPROVED_WEB_ORIGINS = new Set([
  MAIN_ORIGIN,
  'https://www.recargasrefillstore.com',
]);
const SUPPORT_EMAIL = 'soporte@recargasrefillstore.com';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function continueUrl(requestOrigin?: string): string {
  const origin =
    requestOrigin && APPROVED_WEB_ORIGINS.has(requestOrigin) ? requestOrigin : MAIN_ORIGIN;
  const url = new URL('/entrar', origin);
  url.searchParams.set('verificado', '1');
  return url.toString();
}

async function customVerificationLink(email: string, origin?: string): Promise<string> {
  // No se pasa continueUrl al Admin SDK: así evitamos depender de la lista de
  // URLs autorizadas de Firebase y enviamos el enlace hacia /auth/action.
  const firebaseLink = new URL(await auth.generateEmailVerificationLink(email));
  const oobCode = firebaseLink.searchParams.get('oobCode');
  const apiKey = firebaseLink.searchParams.get('apiKey');
  if (!oobCode || !apiKey) {
    throw new Error('Firebase devolvió un enlace de verificación incompleto.');
  }

  const action = new URL('/auth/action', MAIN_ORIGIN);
  action.searchParams.set('mode', 'verifyEmail');
  action.searchParams.set('oobCode', oobCode);
  action.searchParams.set('apiKey', apiKey);
  action.searchParams.set('lang', 'es');
  action.searchParams.set('continueUrl', continueUrl(origin));
  return action.toString();
}

function render(email: string, link: string, config: AppConfig) {
  const brand = escapeHtml(config.storeName || 'Refill Store');
  const safeEmail = escapeHtml(email);
  const safeLink = escapeHtml(link);
  const safeSupport = escapeHtml(SUPPORT_EMAIL);
  const subject = 'Verifica tu correo en Refill Store';
  const text = [
    'Hola,',
    '',
    `Para activar tus compras en ${config.storeName} con el correo ${email}, confirma tu dirección abriendo este enlace:`,
    link,
    '',
    'Si no creaste esta cuenta, puedes ignorar este mensaje.',
    '',
    `Contacto: ${SUPPORT_EMAIL}`,
    '',
    `Equipo de ${config.storeName}`,
  ].join('\n');
  const html = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#0b0f19;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#e5e7eb">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:28px 12px;background:#0b0f19">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px;background:#1f2937;border:1px solid #374151;border-radius:16px;overflow:hidden">
        <tr><td style="padding:22px 28px;background:#111827;color:#fff;font-size:22px;font-weight:700;text-align:center;border-bottom:1px solid #374151"><img src="https://recargasrefillstore.com/brand/emblem-128.png" alt="Refill Store" width="36" height="36" style="vertical-align:middle;margin-right:10px;border-radius:8px;display:inline-block;" /><span style="vertical-align:middle">${brand}</span></td></tr>
        <tr><td style="padding:32px 28px">
          <h1 style="margin:0 0 16px;font-size:24px;color:#fff;text-align:center">Verifica tu correo electrónico</h1>
          <p style="font-size:15px;line-height:1.6;color:#d1d5db">Hola,</p>
          <p style="font-size:15px;line-height:1.6;color:#d1d5db">Confirma tu correo <strong style="color:#fff">${safeEmail}</strong> para activar tus compras y recargas en ${brand}:</p>
          <p style="margin:32px 0;text-align:center"><a href="${safeLink}" style="display:inline-block;padding:14px 28px;border-radius:8px;background:#e2373b;color:#fff;text-decoration:none;font-weight:600;font-size:16px">Verificar correo</a></p>
          <p style="font-size:13px;line-height:1.6;color:#9ca3af">Si el botón no abre, copia este enlace en tu navegador:<br><a href="${safeLink}" style="color:#ef4444;word-break:break-all">${safeLink}</a></p>
          <p style="font-size:13px;line-height:1.6;color:#9ca3af">Si no creaste esta cuenta, puedes ignorar este mensaje.</p>
          <p style="font-size:13px;line-height:1.6;color:#9ca3af">Contacto: <a href="mailto:${safeSupport}" style="color:#ef4444">${safeSupport}</a></p>
        </td></tr>
        <tr><td style="padding:20px 28px;background:#111827;text-align:center;border-top:1px solid #374151">
          <p style="margin:0;font-size:12px;color:#9ca3af">Este es un correo automático de seguridad.</p>
          <p style="margin:4px 0 0;font-size:12px;color:#9ca3af"><a href="https://recargasrefillstore.com" style="color:#9ca3af;text-decoration:none">recargasrefillstore.com</a></p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
  return { subject, text, html };
}

/**
 * Emite un enlace de verificación de Firebase Auth y lo entrega mediante el
 * mailer transaccional oficial de Refill Store (`soporte@recargasrefillstore.com`).
 */
export async function sendVerificationEmail(
  email: string,
  origin?: string
): Promise<SendResult> {
  if (isBlockedEmailDomain(email)) {
    return { sent: false, reason: 'Dominio de correo bloqueado.', messageId: null };
  }

  const config = await getConfig();
  const link = await customVerificationLink(email, origin);
  const result = await send(
    {
      to: email,
      from: `Refill Store <${SUPPORT_EMAIL}>`,
      replyTo: SUPPORT_EMAIL,
      ...render(email, link, config),
    },
    { essential: true, channel: 'critical' }
  );

  if (result.sent) {
    log.info('Correo de verificación enviado', { to: email, messageId: result.messageId ?? null });
  } else {
    log.warn('No se pudo entregar correo de verificación', {
      to: email,
      reason: result.reason,
    });
  }
  return result;
}
