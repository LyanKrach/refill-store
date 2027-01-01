/**
 * Despachador unificado de correo con cadena configurable y fallback automático.
 *
 * Proveedores soportados:
 *   - `'resend'`   → SMTP `smtp.resend.com:465` (`RESEND_API_KEY`)
 *   - `'mailgun'`  → HTTP API `POST /v3/{domain}/messages` (`MAILGUN_API_KEY`, `MAILGUN_DOMAIN`, `MAILGUN_BASE_URL`)
 *   - `'gmail'`    → SMTP `smtp.gmail.com:465` (`GMAIL_APP_PASSWORD`, opcional `GMAIL_USER`)
 *   - `'mailtrap'` → SMTP `live.smtp.mailtrap.io:587` (`MAILTRAP_SMTP_PASS`).
 *                    En producción solo se permite `live.smtp.mailtrap.io`
 *                    (hosts sandbox o distintos quedan bloqueados). Fuera de
 *                    producción requiere `MAILTRAP_ENABLED=true`.
 *
 * Prioridad configurable con `MAIL_PROVIDERS_ORDER` (ej. `resend,mailgun,gmail`).
 * Si no se define, se mantiene el orden por canal (`critical` / `bulk`).
 * Ninguna función lanza: que un correo no salga no puede tumbar una compra.
 */
import nodemailer, { type Transporter } from 'nodemailer';
import {
  GMAIL_APP_PASSWORD,
  MAILGUN_API_KEY,
  MAILTRAP_SMTP_PASS,
  RESEND_API_KEY,
  mailgunBaseUrl,
  mailgunDomain,
} from '../config/env';
import { log } from '../lib/logger';
import { getConfig } from './settings';
import type { AppConfig } from '../types/models';

export type EmailProvider = 'resend' | 'mailgun' | 'gmail' | 'mailtrap';
export type EmailChannel = 'critical' | 'bulk';

const VALID_PROVIDERS: readonly EmailProvider[] = ['resend', 'mailgun', 'gmail', 'mailtrap'];
const DEFAULT_CRITICAL_ORDER: readonly EmailProvider[] = ['resend', 'mailtrap', 'mailgun', 'gmail'];
const DEFAULT_BULK_ORDER: readonly EmailProvider[] = ['mailtrap', 'resend', 'mailgun', 'gmail'];

const LIVE_MAILTRAP_HOST = 'live.smtp.mailtrap.io';
const DEFAULT_MAILGUN_BASE_URL = 'https://api.mailgun.net';
const HTTP_TIMEOUT_MS = 15_000;
const VERIFY_TIMEOUT_MS = 10_000;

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
   * `'critical'`: Resend → Mailtrap Live → Mailgun → Gmail.
   * `'bulk'`: Mailtrap Live → Resend → Mailgun → Gmail.
   */
  channel?: EmailChannel;
}

export interface EmailProviderFailure {
  provider: EmailProvider;
  reason: string;
  status?: number | null;
}

export interface SendResult {
  sent: boolean;
  reason: string | null;
  messageId?: string | null;
  provider?: EmailProvider | null;
  fallbackUsed?: boolean;
  failedProviders?: EmailProviderFailure[];
}

type SmtpProvider = Exclude<EmailProvider, 'mailgun'>;

interface CachedTransport {
  transporter: Transporter;
  cacheKey: string;
}

const cachedTransporters: Record<SmtpProvider, CachedTransport | null> = {
  resend: null,
  gmail: null,
  mailtrap: null,
};

export const SALES_FROM = 'Refill Store <ventas@recargasrefillstore.com>';
export const SUPPORT_FROM = 'Refill Store <soporte@recargasrefillstore.com>';
export const ADMIN_EMAIL = 'soporterefillstore@gmail.com';
export const DEFAULT_REPLY_TO = 'soporte@recargasrefillstore.com';

const SECRET_PLACEHOLDERS = new Set(['', 'PENDIENTE', 'CAMBIAME', 'TODO']);

const PERMANENT_RECIPIENT_ERROR_RE =
  /550\s+.*invalid\s+[`'"]?to[`'"]?|invalid recipient|user unknown|no such user|mailbox unavailable|invalid address/i;

function isPlaceholder(value: string): boolean {
  return SECRET_PLACEHOLDERS.has(value.trim().toUpperCase());
}

function readSecretOrEnv(secret: { value: () => string }, envNames: string[]): string {
  try {
    const val = secret.value();
    if (val && !isPlaceholder(val)) return val.trim();
  } catch {
    // Fallback a process.env en entorno local / pruebas
  }
  for (const name of envNames) {
    const raw = process.env[name];
    if (raw && !isPlaceholder(raw)) return raw.trim();
  }
  return '';
}

/** `true` en producción (Cloud Functions / `NODE_ENV=production`). */
export function isProductionEnvironment(): boolean {
  if (process.env.NODE_ENV === 'production') return true;
  if (process.env.FUNCTIONS_EMULATOR === 'true') return false;
  return Boolean(process.env.K_SERVICE || process.env.FUNCTION_TARGET);
}

function resolveMailtrapHost(): string {
  return (process.env.MAILTRAP_SMTP_HOST || LIVE_MAILTRAP_HOST).trim().toLowerCase();
}

/**
 * Reglas de acceso para Mailtrap:
 * - En producción: permite únicamente `live.smtp.mailtrap.io` (Mailtrap Email Sending real).
 *   Bloquea `sandbox.smtp.mailtrap.io` y cualquier otro host distinto de `live.smtp.mailtrap.io`.
 * - Fuera de producción: requiere opt-in explícito vía `MAILTRAP_ENABLED=true`.
 */
export function isMailtrapAllowed(): boolean {
  if (isProductionEnvironment()) {
    return resolveMailtrapHost() === LIVE_MAILTRAP_HOST;
  }
  return (process.env.MAILTRAP_ENABLED || '').trim().toLowerCase() === 'true';
}

/** Resuelve el orden de proveedores desde `MAIL_PROVIDERS_ORDER` o el default por canal. */
export function resolveProviderOrder(channel: EmailChannel = 'critical'): EmailProvider[] {
  const raw = (process.env.MAIL_PROVIDERS_ORDER || '').trim();
  if (raw) {
    const parsed: EmailProvider[] = [];
    for (const token of raw.split(',')) {
      const candidate = token.trim().toLowerCase() as EmailProvider;
      if (VALID_PROVIDERS.includes(candidate) && !parsed.includes(candidate)) {
        parsed.push(candidate);
      }
    }
    if (parsed.length > 0) return parsed;
  }
  return channel === 'bulk' ? [...DEFAULT_BULK_ORDER] : [...DEFAULT_CRITICAL_ORDER];
}

/**
 * Garantiza que NINGÚN correo salga con @gmail.com, onboarding@resend.dev
 * ni ningún dominio distinto a @recargasrefillstore.com (excepto cuando el
 * transporte de respaldo es la propia cuenta autenticada de Gmail SMTP).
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
  return readSecretOrEnv(RESEND_API_KEY, ['RESEND_API_KEY', 'SMTP_PASS']);
}

function extractEmailAddress(header: string): string {
  const match = header.match(/<([^>]+)>/);
  return (match ? match[1] : header).trim();
}

/**
 * Alinea el remitente `From` de Mailgun con el dominio verificado en `MAILGUN_DOMAIN`
 * (ej. `Refill Store <notificaciones@soporte.recargasrefillstore.com>`) para SPF/DKIM.
 */
export function resolveMailgunFrom(requestedFrom: string, domain: string): string {
  const cleanDomain = domain.trim().toLowerCase();
  const address = extractEmailAddress(requestedFrom).toLowerCase();
  if (cleanDomain && address.endsWith(`@${cleanDomain}`)) {
    return requestedFrom;
  }
  const displayNameMatch = requestedFrom.match(/^([^<]+)</);
  const displayName =
    (displayNameMatch ? displayNameMatch[1] : 'Refill Store').trim() || 'Refill Store';
  return `${displayName} <notificaciones@${cleanDomain}>`;
}

function getMailgunApiKey(): string {
  return readSecretOrEnv(MAILGUN_API_KEY, ['MAILGUN_API_KEY']);
}

function getMailgunConfig(): { apiKey: string; domain: string; baseUrl: string } | null {
  const apiKey = getMailgunApiKey();
  const domain = mailgunDomain();
  if (!apiKey || !domain) return null;

  const rawBase = mailgunBaseUrl();
  const normalizedBase = /^https?:\/\//i.test(rawBase)
    ? rawBase.replace(/\/+$/, '')
    : DEFAULT_MAILGUN_BASE_URL;

  return { apiKey, domain, baseUrl: normalizedBase };
}

function getGmailAppPassword(): string {
  return readSecretOrEnv(GMAIL_APP_PASSWORD, ['GMAIL_APP_PASSWORD']);
}

function resolveGmailUser(config?: AppConfig): string {
  const envUser = (process.env.GMAIL_USER || process.env.GMAIL_SMTP_USER || '').trim();
  if (envUser) return envUser;

  const configuredFrom = (config?.email?.fromAddress || '').trim();
  if (configuredFrom.toLowerCase().endsWith('@gmail.com')) {
    return configuredFrom;
  }
  return ADMIN_EMAIL;
}

function getMailtrapSmtpPass(): string {
  return readSecretOrEnv(MAILTRAP_SMTP_PASS, ['MAILTRAP_SMTP_PASS']);
}

function isProviderConfigured(provider: EmailProvider): boolean {
  switch (provider) {
    case 'resend':
      return Boolean(getResendApiKey());
    case 'mailgun':
      return Boolean(getMailgunConfig());
    case 'gmail':
      return Boolean(getGmailAppPassword());
    case 'mailtrap':
      return Boolean(getMailtrapSmtpPass());
  }
}

function missingCredentialReason(provider: EmailProvider): string {
  switch (provider) {
    case 'resend':
      return 'falta RESEND_API_KEY';
    case 'mailgun':
      return 'falta MAILGUN_API_KEY o MAILGUN_DOMAIN';
    case 'gmail':
      return 'falta GMAIL_APP_PASSWORD';
    case 'mailtrap':
      return 'falta MAILTRAP_SMTP_PASS';
  }
}

function activeSecretsForRedaction(): string[] {
  return [
    getResendApiKey(),
    getMailgunApiKey(),
    getGmailAppPassword(),
    getMailtrapSmtpPass(),
  ].filter((value) => value.length >= 4);
}

function sanitizeErrorReason(raw: string): string {
  let clean = raw.replace(/\s+/g, ' ').trim();
  clean = clean.replace(/(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]');
  for (const secret of activeSecretsForRedaction()) {
    if (clean.includes(secret)) {
      clean = clean.split(secret).join('[REDACTED]');
    }
  }
  return clean.length > 240 ? `${clean.slice(0, 237)}...` : clean;
}

function extractErrorStatus(error: unknown): number | null {
  if (error && typeof error === 'object') {
    const record = error as { status?: unknown; responseCode?: unknown };
    if (typeof record.status === 'number' && Number.isFinite(record.status)) return record.status;
    if (typeof record.responseCode === 'number' && Number.isFinite(record.responseCode)) {
      return record.responseCode;
    }
  }
  return null;
}

function createSmtpTransporter(
  provider: SmtpProvider,
  pass: string,
  gmailUser: string
): Transporter {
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

  if (provider === 'gmail') {
    return nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: gmailUser, pass },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
  }

  const host = resolveMailtrapHost();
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

function getSmtpTransporter(provider: SmtpProvider, config?: AppConfig): Transporter | null {
  const pass =
    provider === 'resend'
      ? getResendApiKey()
      : provider === 'gmail'
        ? getGmailAppPassword()
        : getMailtrapSmtpPass();
  if (!pass) return null;

  const gmailUser = provider === 'gmail' ? resolveGmailUser(config) : '';
  const mailtrapHost = provider === 'mailtrap' ? resolveMailtrapHost() : '';
  const mailtrapPort = provider === 'mailtrap' ? (process.env.MAILTRAP_SMTP_PORT || '587').trim() : '';
  const mailtrapUser = provider === 'mailtrap' ? (process.env.MAILTRAP_SMTP_USER || 'api').trim() : '';
  const cacheKey =
    provider === 'gmail'
      ? `${gmailUser}:${pass}`
      : provider === 'mailtrap'
        ? `${mailtrapHost}:${mailtrapPort}:${mailtrapUser}:${pass}`
        : pass;
  const current = cachedTransporters[provider];
  if (current && current.cacheKey === cacheKey) return current.transporter;

  const transporter = createSmtpTransporter(provider, pass, gmailUser);
  cachedTransporters[provider] = { transporter, cacheKey };
  return transporter;
}

class HttpProviderError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'HttpProviderError';
    this.status = status;
  }
}

async function sendViaMailgun(mailOptions: {
  from: string;
  replyTo: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<{ messageId: string | null }> {
  const mg = getMailgunConfig();
  if (!mg) {
    throw new Error('falta MAILGUN_API_KEY o MAILGUN_DOMAIN');
  }

  const endpoint = `${mg.baseUrl}/v3/${encodeURIComponent(mg.domain)}/messages`;
  const authHeader = `Basic ${Buffer.from(`api:${mg.apiKey}`).toString('base64')}`;
  const body = new URLSearchParams({
    from: mailOptions.from,
    to: mailOptions.to,
    subject: mailOptions.subject,
    text: mailOptions.text,
    html: mailOptions.html,
    'h:Reply-To': mailOptions.replyTo,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: controller.signal,
    });

    if (!response.ok) {
      let detail = '';
      try {
        const rawText = await response.text();
        detail = rawText.slice(0, 200);
      } catch {
        detail = '';
      }
      const msg = detail
        ? `Mailgun HTTP ${response.status}: ${detail}`
        : `Mailgun HTTP ${response.status}`;
      throw new HttpProviderError(sanitizeErrorReason(msg), response.status);
    }

    let messageId: string | null = null;
    try {
      const data = (await response.json()) as { id?: unknown };
      if (typeof data.id === 'string' && data.id.trim()) {
        messageId = data.id.trim();
      }
    } catch {
      messageId = null;
    }

    return { messageId };
  } finally {
    clearTimeout(timer);
  }
}

async function verifyMailgunConnection(): Promise<void> {
  const mg = getMailgunConfig();
  if (!mg) {
    throw new Error('falta MAILGUN_API_KEY o MAILGUN_DOMAIN');
  }

  const endpoint = `${mg.baseUrl}/v3/domains/${encodeURIComponent(mg.domain)}`;
  const authHeader = `Basic ${Buffer.from(`api:${mg.apiKey}`).toString('base64')}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      headers: { Authorization: authHeader },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new HttpProviderError(`Mailgun HTTP ${response.status}`, response.status);
    }
  } finally {
    clearTimeout(timer);
  }
}

export function resetEmailTransportCache(): void {
  cachedTransporters.resend = null;
  cachedTransporters.gmail = null;
  cachedTransporters.mailtrap = null;
}

export function isEmailConfigured(): boolean {
  const candidates = Array.from(
    new Set<EmailProvider>([
      ...resolveProviderOrder('critical'),
      ...resolveProviderOrder('bulk'),
    ])
  );
  return candidates.some((provider) => {
    if (provider === 'mailtrap' && !isMailtrapAllowed()) return false;
    return isProviderConfigured(provider);
  });
}

/** Envía un correo con cadena configurable y fallback automático. Nunca lanza. */
export async function send(
  message: EmailMessage,
  options: SendOptions = {}
): Promise<SendResult> {
  const from = resolveVerifiedFrom(message.from);
  const replyTo = (message.replyTo ?? '').trim() || DEFAULT_REPLY_TO;
  const to = (message.to ?? '').trim();
  const channel: EmailChannel = options.channel ?? 'critical';
  const configuredOrder = resolveProviderOrder(channel);

  const mailtrapAllowed = isMailtrapAllowed();
  const blockedMailtrap = configuredOrder.includes('mailtrap') && !mailtrapAllowed;
  const providerOrder = configuredOrder.filter(
    (provider) => provider !== 'mailtrap' || mailtrapAllowed
  );

  let config: AppConfig;
  try {
    config = await getConfig();
  } catch (error) {
    const reason = sanitizeErrorReason(
      error instanceof Error ? error.message : 'sin configuración'
    );
    console.error(`[Email Error] to: ${to} from: ${from} error: ${reason}`);
    return {
      sent: false,
      reason,
      messageId: null,
      provider: null,
      fallbackUsed: false,
      failedProviders: [],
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
      failedProviders: [],
    };
  }
  if (!to) {
    return {
      sent: false,
      reason: 'el destinatario no tiene correo',
      messageId: null,
      provider: null,
      fallbackUsed: false,
      failedProviders: [],
    };
  }

  const mailtrapHost = resolveMailtrapHost();
  const mailtrapBlockReason = isProductionEnvironment()
    ? `mailtrap bloqueado en producción (host no permitido: ${mailtrapHost}; solo ${LIVE_MAILTRAP_HOST})`
    : 'mailtrap deshabilitado (MAILTRAP_ENABLED != true)';

  if (
    blockedMailtrap &&
    (isProviderConfigured('mailtrap') || (process.env.MAIL_PROVIDERS_ORDER || '').includes('mailtrap'))
  ) {
    log.info('Proveedor Mailtrap omitido por aislamiento', {
      provider: 'mailtrap',
      channel,
      inProduction: isProductionEnvironment(),
      host: mailtrapHost,
      reason: mailtrapBlockReason,
    });
  }

  if (providerOrder.length === 0) {
    const reason = blockedMailtrap
      ? `${mailtrapBlockReason} (sin proveedores elegibles)`
      : 'sin proveedores de correo elegibles';
    log.error('No se pudo enviar el correo', {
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
      provider: null,
      fallbackUsed: false,
      failedProviders: blockedMailtrap ? [{ provider: 'mailtrap', reason: mailtrapBlockReason }] : [],
    };
  }

  const failedProviders: EmailProviderFailure[] = [];
  let lastReason = '';
  let anyConfigured = false;

  for (let idx = 0; idx < providerOrder.length; idx += 1) {
    const provider = providerOrder[idx];
    const fallbackUsed = idx > 0;

    if (!isProviderConfigured(provider)) {
      lastReason = missingCredentialReason(provider);
      continue;
    }

    const mgConfig = provider === 'mailgun' ? getMailgunConfig() : null;
    const effectiveFrom =
      provider === 'gmail'
        ? `Refill Store <${resolveGmailUser(config)}>`
        : provider === 'mailgun' && mgConfig
          ? resolveMailgunFrom(from, mgConfig.domain)
          : from;

    const mailOptions = {
      from: effectiveFrom,
      replyTo,
      to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    };

    anyConfigured = true;

    try {
      let messageId: string | null = null;
      if (provider === 'mailgun') {
        const result = await sendViaMailgun(mailOptions);
        messageId = result.messageId;
      } else {
        const transporter = getSmtpTransporter(provider, config);
        if (!transporter) {
          lastReason = missingCredentialReason(provider);
          continue;
        }
        const info = await transporter.sendMail(mailOptions);
        messageId = info?.messageId ?? null;
      }

      console.log(
        `[Email Sent] provider: ${provider} fallbackUsed: ${fallbackUsed} to: ${to} from: ${effectiveFrom} messageId: ${messageId}${
          failedProviders.length > 0
            ? ` failed: ${failedProviders.map((f) => f.provider).join(',')}`
            : ''
        }`
      );
      log.info('Correo enviado', {
        to,
        from: effectiveFrom,
        subject: message.subject,
        messageId,
        provider,
        channel,
        fallbackUsed,
        ...(failedProviders.length > 0 ? { failedProviders } : {}),
      });

      return {
        sent: true,
        reason: null,
        messageId,
        provider,
        fallbackUsed,
        ...(failedProviders.length > 0 ? { failedProviders } : {}),
      };
    } catch (error) {
      const rawReason = error instanceof Error ? error.message : String(error);
      const reason = sanitizeErrorReason(rawReason);
      const status = extractErrorStatus(error);

      if (provider !== 'mailgun') {
        cachedTransporters[provider] = null;
      }

      lastReason = reason;
      failedProviders.push({ provider, reason, status });

      const isQuotaOrServerError =
        status === 429 ||
        (provider === 'mailgun' && status !== null && status >= 500) ||
        (status !== null && status >= 500 && status <= 504);
      const isPermanentRecipientError =
        !isQuotaOrServerError && PERMANENT_RECIPIENT_ERROR_RE.test(reason);

      log.warn('Fallo envío de correo en proveedor', {
        provider,
        channel,
        fallbackUsed,
        to,
        subject: message.subject,
        status,
        reason,
        willFallback: !isPermanentRecipientError && idx < providerOrder.length - 1,
      });

      if (isPermanentRecipientError) {
        console.error(
          `[Email Error] provider: ${provider} to: ${to} from: ${effectiveFrom} error: ${reason}`
        );
        log.error('No se pudo enviar el correo', {
          provider,
          channel,
          to,
          from: effectiveFrom,
          subject: message.subject,
          reason,
          failedProviders,
        });
        return {
          sent: false,
          reason,
          messageId: null,
          provider,
          fallbackUsed,
          failedProviders,
        };
      }
    }
  }

  const finalReason = anyConfigured
    ? lastReason
    : `sin proveedores de correo configurados (${providerOrder.map(missingCredentialReason).join(', ')})`;

  console.error(
    `[Email Error] to: ${to} from: ${from} error: ${finalReason}${
      failedProviders.length > 0
        ? ` failed: ${failedProviders.map((f) => f.provider).join(',')}`
        : ''
    }`
  );
  log.error('No se pudo enviar el correo', {
    channel,
    to,
    from,
    subject: message.subject,
    reason: finalReason,
    ...(failedProviders.length > 0 ? { failedProviders } : {}),
  });

  return {
    sent: false,
    reason: finalReason,
    messageId: null,
    provider: null,
    fallbackUsed: false,
    ...(failedProviders.length > 0 ? { failedProviders } : {}),
  };
}

/** Comprueba conectividad de los proveedores elegibles y configurados, para el panel. */
export async function verifyConnection(): Promise<{
  ok: boolean;
  message: string | null;
  activeProviders: EmailProvider[];
}> {
  const mailtrapAllowed = isMailtrapAllowed();
  const candidates = Array.from(
    new Set<EmailProvider>([
      ...resolveProviderOrder('critical'),
      ...resolveProviderOrder('bulk'),
    ])
  );
  const eligible = candidates.filter((p) => p !== 'mailtrap' || mailtrapAllowed);
  const configured = eligible.filter((p) => isProviderConfigured(p));

  if (configured.length === 0) {
    return {
      ok: false,
      message: `Sin proveedores de correo configurados (${eligible.map(missingCredentialReason).join(', ')}).`,
      activeProviders: [],
    };
  }

  let config: AppConfig | undefined;
  if (configured.includes('gmail')) {
    config = await getConfig().catch(() => undefined);
  }

  const successes: EmailProvider[] = [];
  const failures: string[] = [];

  for (const provider of configured) {
    try {
      if (provider === 'mailgun') {
        await verifyMailgunConnection();
      } else {
        const transporter = getSmtpTransporter(provider, config);
        if (!transporter) continue;
        await transporter.verify();
      }
      successes.push(provider);
    } catch (error) {
      if (provider !== 'mailgun') {
        cachedTransporters[provider] = null;
      }
      const clean = sanitizeErrorReason(error instanceof Error ? error.message : String(error));
      failures.push(`${provider}: ${clean}`);
    }
  }

  if (successes.length > 0) {
    return {
      ok: true,
      message:
        failures.length > 0
          ? `Activos: ${successes.join(', ')}. Alertas: ${failures.join(' | ')}`
          : null,
      activeProviders: successes,
    };
  }

  return {
    ok: false,
    message: `Ningún proveedor de correo aceptó la conexión (${failures.join(' | ')}).`,
    activeProviders: [],
  };
}
