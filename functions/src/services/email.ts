/**
 * Envío híbrido de correo al cliente vía Resend SMTP (`smtp.resend.com`) y
 * Mailtrap SMTP (`live.smtp.mailtrap.io`) con failover bidireccional automático.
 *
 * Todo el trato con `nodemailer` vive AQUÍ. El resto del código llama a `send()`
 * especificando el canal (`'critical'` o `'bulk'`) sin acoplarse al proveedor.
 *
 * Ninguna función lanza: que un correo no salga no puede tumbar una compra que
 * por lo demás terminó bien.
 */
import nodemailer, { type Transporter } from 'nodemailer';
import { MAILTRAP_SMTP_PASS, RESEND_API_KEY } from '../config/env';
import { log } from '../lib/logger';
import { getConfig } from './settings';
import type { AppConfig } from '../types/models';

export type EmailProvider = 'resend' | 'mailtrap';
export type EmailChannel = 'critical' | 'bulk';

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  /** Versión en texto plano. Su ausencia penaliza en los filtros de spam. */
  text: string;
  /** Remitente personalizado (por defecto Refill Store <ventas@recargasrefillstore.com>). */
  from?: string;
  /** Dirección a la que llegan las respuestas (por defecto soporte@recargasrefillstore.com). */
  replyTo?: string;
}

export interface SendOptions {
  essential?: boolean;
  /**
   * `'critical'`: Resend primario → Mailtrap respaldo (auth, entregas, soporte).
   * `'bulk'`: Mailtrap primario → Resend respaldo (recibos de pago, bienvenida, winback).
   */
  channel?: EmailChannel;
}

export interface SendResult {
  sent: boolean;
  reason: string | null;
  messageId?: string | null;
  provider?: EmailProvider | null;
  fallbackUsed?: boolean;
}

const cachedTransporters: Record<EmailProvider, { transporter: Transporter; pass: string } | null> = {
  resend: null,
  mailtrap: null,
};

export const SALES_FROM = 'Refill Store <ventas@recargasrefillstore.com>';
export const SUPPORT_FROM = 'Refill Store <soporte@recargasrefillstore.com>';
export const ADMIN_EMAIL = 'soporterefillstore@gmail.com';
export const DEFAULT_REPLY_TO = 'soporte@recargasrefillstore.com';

const PERMANENT_RECIPIENT_ERROR_RE =
  /550\s+.*invalid\s+[`'"]?to[`'"]?|invalid recipient|user unknown|no such user|mailbox unavailable|invalid address/i;

/**
 * Garantiza que NINGÚN correo salga con @gmail.com, onboarding@resend.dev
 * ni ningún dominio distinto a @recargasrefillstore.com.
 */
export function resolveVerifiedFrom(requestedFrom?: string | null): string {
  const raw = (requestedFrom ?? '').trim();
  if (!raw) return SALES_FROM;

  const lower = raw.toLowerCase();
  if (lower.includes('soporte@recargasrefillstore.com')) {
    return SUPPORT_FROM;
  }
  if (lower.includes('ventas@recargasrefillstore.com')) {
    return SALES_FROM;
  }
  return SALES_FROM;
}

function getResendApiKey(): string {
  try {
    const val = RESEND_API_KEY.value();
    if (val && val.trim().length > 0) return val.trim();
  } catch {
    // Fallback a process.env en entorno local / pruebas
  }
  return (process.env.RESEND_API_KEY || process.env.SMTP_PASS || '').trim();
}

function getMailtrapSmtpPass(): string {
  try {
    const val = MAILTRAP_SMTP_PASS.value();
    if (val && val.trim().length > 0) return val.trim();
  } catch {
    // Fallback a process.env en entorno local / pruebas
  }
  return (process.env.MAILTRAP_SMTP_PASS || '').trim();
}

function getProviderSecret(provider: EmailProvider): string {
  return provider === 'resend' ? getResendApiKey() : getMailtrapSmtpPass();
}

function createProviderTransporter(provider: EmailProvider, pass: string): Transporter {
  if (provider === 'resend') {
    return nodemailer.createTransport({
      host: 'smtp.resend.com',
      port: 465,
      secure: true,
      auth: { user: 'resend', pass },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
  }

  const host = (process.env.MAILTRAP_SMTP_HOST || 'live.smtp.mailtrap.io').trim();
  const parsedPort = Number(process.env.MAILTRAP_SMTP_PORT || 587);
  const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 587;
  const user = (process.env.MAILTRAP_SMTP_USER || 'api').trim();

  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: { user, pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
}

function getTransporter(provider: EmailProvider): Transporter | null {
  const pass = getProviderSecret(provider);
  if (!pass) return null;

  const current = cachedTransporters[provider];
  if (current && current.pass === pass) return current.transporter;

  const transporter = createProviderTransporter(provider, pass);
  cachedTransporters[provider] = { transporter, pass };
  return transporter;
}

export function resetEmailTransportCache(): void {
  cachedTransporters.resend = null;
  cachedTransporters.mailtrap = null;
}

export function isEmailConfigured(): boolean {
  return Boolean(getResendApiKey() || getMailtrapSmtpPass());
}

/** Envía un correo con failover automático entre Resend y Mailtrap. Nunca lanza. */
export async function send(
  message: EmailMessage,
  options: SendOptions = {}
): Promise<SendResult> {
  const from = resolveVerifiedFrom(message.from);
  const replyTo = (message.replyTo ?? '').trim() || DEFAULT_REPLY_TO;
  const to = (message.to ?? '').trim();
  const channel: EmailChannel = options.channel ?? 'critical';
  const providerOrder: EmailProvider[] =
    channel === 'bulk' ? ['mailtrap', 'resend'] : ['resend', 'mailtrap'];

  let config: AppConfig;
  try {
    config = await getConfig();
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'sin configuración';
    console.error(`[Email Error] to: ${to} from: ${from} error: ${reason}`);
    return {
      sent: false,
      reason,
      messageId: null,
      provider: null,
      fallbackUsed: false,
    };
  }

  // Restablecer acceso y verificación no dependen del interruptor comercial del panel.
  if (!options.essential && config.email?.enabled === false) {
    return {
      sent: false,
      reason: 'desactivado en el panel',
      messageId: null,
      provider: null,
      fallbackUsed: false,
    };
  }
  if (!to) {
    return {
      sent: false,
      reason: 'el destinatario no tiene correo',
      messageId: null,
      provider: null,
      fallbackUsed: false,
    };
  }

  const mailOptions = {
    from,
    replyTo,
    to,
    subject: message.subject,
    text: message.text,
    html: message.html,
  };

  let lastReason = 'falta RESEND_API_KEY y MAILTRAP_SMTP_PASS';
  let anyConfigured = false;

  for (let idx = 0; idx < providerOrder.length; idx += 1) {
    const provider = providerOrder[idx];
    const fallbackUsed = idx > 0;
    const transporter = getTransporter(provider);

    if (!transporter) {
      lastReason =
        provider === 'resend' ? 'falta RESEND_API_KEY' : 'falta MAILTRAP_SMTP_PASS';
      continue;
    }

    anyConfigured = true;

    try {
      const info = await transporter.sendMail(mailOptions);
      const messageId = info?.messageId ?? null;

      console.log(
        `[Email Sent] provider: ${provider} fallbackUsed: ${fallbackUsed} to: ${to} from: ${from} messageId: ${messageId}`
      );
      log.info('Correo enviado', {
        to,
        from,
        subject: message.subject,
        messageId,
        provider,
        channel,
        fallbackUsed,
      });

      return {
        sent: true,
        reason: null,
        messageId,
        provider,
        fallbackUsed,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      cachedTransporters[provider] = null;
      lastReason = reason;

      const isPermanentRecipientError = PERMANENT_RECIPIENT_ERROR_RE.test(reason);
      log.warn('Fallo envío de correo en proveedor', {
        provider,
        channel,
        fallbackUsed,
        to,
        subject: message.subject,
        reason,
        willFallback: !isPermanentRecipientError && idx < providerOrder.length - 1,
      });

      if (isPermanentRecipientError) {
        console.error(`[Email Error] provider: ${provider} to: ${to} from: ${from} error: ${reason}`);
        log.error('No se pudo enviar el correo', {
          provider,
          channel,
          to,
          from,
          subject: message.subject,
          reason,
        });
        return {
          sent: false,
          reason,
          messageId: null,
          provider,
          fallbackUsed,
        };
      }
    }
  }

  const finalReason = anyConfigured
    ? lastReason
    : 'falta RESEND_API_KEY y MAILTRAP_SMTP_PASS';

  console.error(`[Email Error] to: ${to} from: ${from} error: ${finalReason}`);
  log.error('No se pudo enviar el correo', {
    channel,
    to,
    from,
    subject: message.subject,
    reason: finalReason,
  });

  return {
    sent: false,
    reason: finalReason,
    messageId: null,
    provider: null,
    fallbackUsed: false,
  };
}

/** Comprueba conectividad SMTP de los proveedores configurados, para el panel. */
export async function verifyConnection(): Promise<{ ok: boolean; message: string | null }> {
  const providers: EmailProvider[] = ['resend', 'mailtrap'];
  const configured = providers.filter((p) => Boolean(getProviderSecret(p)));

  if (configured.length === 0) {
    return { ok: false, message: 'Faltan RESEND_API_KEY y MAILTRAP_SMTP_PASS.' };
  }

  const successes: EmailProvider[] = [];
  const failures: string[] = [];

  for (const provider of configured) {
    const transporter = getTransporter(provider);
    if (!transporter) continue;
    try {
      await transporter.verify();
      successes.push(provider);
    } catch (error) {
      cachedTransporters[provider] = null;
      failures.push(`${provider}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (successes.length > 0) {
    return {
      ok: true,
      message: failures.length > 0 ? `Activos: ${successes.join(', ')}. Alertas: ${failures.join(' | ')}` : null,
    };
  }

  return {
    ok: false,
    message: `Ningún proveedor SMTP aceptó la conexión (${failures.join(' | ')}).`,
  };
}
