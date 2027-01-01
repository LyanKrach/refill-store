/**
 * Parámetros y secretos de la API.
 *
 * Los API keys de Pabilo y Central One se guardan en Google Secret Manager mediante
 * `defineSecret`. Nunca llegan al bundle del frontend ni al repositorio.
 *
 *   firebase functions:secrets:set PABILO_API_KEY
 *   firebase functions:secrets:set PABILO_USER_BANK_ID
 *   firebase functions:secrets:set CENTRAL_ONE_API_KEY
 *
 * Para los emuladores basta con `functions/.secret.local` (ignorado por git).
 *
 * Lo que NO es secreto (URLs base, orígenes permitidos) se resuelve con
 * `process.env` y un valor por defecto, en lugar de `defineString`: los
 * parámetros declarados hacen que el emulador pida confirmación por consola en
 * cada arranque, lo que rompe cualquier flujo no interactivo.
 */
import { defineSecret } from 'firebase-functions/params';

// --- Secretos ---------------------------------------------------------------

export const PABILO_API_KEY = defineSecret('PABILO_API_KEY');
export const PABILO_USER_BANK_ID = defineSecret('PABILO_USER_BANK_ID');
/** Cuenta de Pabilo asociada a Binance Pay; se usa sólo al verificar ese método. */
export const PABILO_BINANCE_USER_BANK_ID = defineSecret('PABILO_BINANCE_USER_BANK_ID');
/** Credencial de Gemini; se usa únicamente desde Cloud Functions. */
export const GEMINI_API_KEY = defineSecret('GEMINI_API_KEY');

/** API key de Central One (`co_live_…`). Nunca llega al navegador. */
export const CENTRAL_ONE_API_KEY = defineSecret('CENTRAL_ONE_API_KEY');

/** API key del microservicio de perfiles enriquecidos de Free Fire. */
export const FF_PROFILE_API_KEY = defineSecret('FF_PROFILE_API_KEY');

/**
 * Secreto HMAC de los avisos de Central One (`X-CentralOne-Signature`).
 *
 * El portal lo muestra una sola vez, al registrar la URL del webhook. Como
 * `firebase deploy` falla si un secreto declarado no existe, hasta tenerlo se
 * guarda `PENDIENTE`; `centralOneWebhookSecret()` lo trata como «sin
 * configurar» y la ruta responde 503 en vez de aceptar avisos sin firmar.
 *
 *   firebase functions:secrets:set CENTRAL_ONE_WEBHOOK_SECRET
 */
export const CENTRAL_ONE_WEBHOOK_SECRET = defineSecret('CENTRAL_ONE_WEBHOOK_SECRET');

/**
 * Token del bot de Telegram que avisa al equipo (despachos fallidos, tickets,
 * saldo bajo). Opcional: sin él los avisos siguen quedando en el panel.
 *
 *   firebase functions:secrets:set TELEGRAM_BOT_TOKEN
 */
export const TELEGRAM_BOT_TOKEN = defineSecret('TELEGRAM_BOT_TOKEN');

/**
 * Token del bot de Telegram para atención al cliente y administración rápida.
 *
 *   firebase functions:secrets:set TELEGRAM_SUPPORT_BOT_TOKEN
 */
export const TELEGRAM_SUPPORT_BOT_TOKEN = defineSecret('TELEGRAM_SUPPORT_BOT_TOKEN');

/**
 * Secreto obligatorio para validar el header `X-Telegram-Bot-Api-Secret-Token`
 * en `POST /api/webhooks/telegram/support` (configurado al registrar `setWebhook`).
 *
 *   firebase functions:secrets:set TELEGRAM_SUPPORT_WEBHOOK_SECRET
 */
export const TELEGRAM_SUPPORT_WEBHOOK_SECRET = defineSecret('TELEGRAM_SUPPORT_WEBHOOK_SECRET');

/**
 * API Key de Resend para enviar correos transaccionales vía SMTP (`smtp.resend.com`).
 *
 *   firebase functions:secrets:set RESEND_API_KEY
 */
export const RESEND_API_KEY = defineSecret('RESEND_API_KEY');

/**
 * API Key de Mailgun para envío HTTP transaccional (`POST /v3/{domain}/messages`).
 * Valores no secretos con default seguro en `mailgunDomain()` / `mailgunBaseUrl()`.
 *
 *   firebase functions:secrets:set MAILGUN_API_KEY --project refill-e254f
 */
export const MAILGUN_API_KEY = defineSecret('MAILGUN_API_KEY');

/**
 * Token/Password SMTP de Mailtrap (`live.smtp.mailtrap.io`).
 * En producción solo permite `live.smtp.mailtrap.io` (hosts sandbox quedan bloqueados).
 * Fuera de producción requiere `MAILTRAP_ENABLED=true`.
 *
 *   firebase functions:secrets:set MAILTRAP_SMTP_PASS
 */
export const MAILTRAP_SMTP_PASS = defineSecret('MAILTRAP_SMTP_PASS');

/**
 * Contraseña de aplicación de Gmail (`smtp.gmail.com:465`) usada como fallback.
 * Usuario SMTP configurable vía `GMAIL_USER` (por defecto `soporterefillstore@gmail.com`).
 *
 *   firebase functions:secrets:set GMAIL_APP_PASSWORD
 */
export const GMAIL_APP_PASSWORD = defineSecret('GMAIL_APP_PASSWORD');

/**
 * Clave compartida para `POST /api/orders/sync-whatsapp` desde RefillBot.
 * Vive en Secret Manager; el mismo valor va en `SYNC_SECRET_KEY` del .env del bot.
 */
export const SYNC_SECRET_KEY = defineSecret('SYNC_SECRET_KEY');

/**
 * Secreto compartido para `POST /api/webhooks/whatsapp-link` desde RefillBot.
 * Vive en Secret Manager; el mismo valor va en `WHATSAPP_LINK_WEBHOOK_SECRET` del .env del bot.
 *
 *   firebase functions:secrets:set WHATSAPP_LINK_WEBHOOK_SECRET
 */
export const WHATSAPP_LINK_WEBHOOK_SECRET = defineSecret('WHATSAPP_LINK_WEBHOOK_SECRET');

/**
 * API key Server-to-Server para `/api/bot/*` desde `refillbot-pro`.
 * Vive en Secret Manager; el mismo valor va en `BOT_API_KEY` del .env del bot.
 *
 *   firebase functions:secrets:set BOT_API_KEY --project refill-e254f
 */
export const BOT_API_KEY = defineSecret('BOT_API_KEY');

/** Todos los secretos que necesita la función `api`. */
export const API_SECRETS = [
  PABILO_API_KEY,
  PABILO_USER_BANK_ID,
  PABILO_BINANCE_USER_BANK_ID,
  GEMINI_API_KEY,
  CENTRAL_ONE_API_KEY,
  CENTRAL_ONE_WEBHOOK_SECRET,
  FF_PROFILE_API_KEY,
  TELEGRAM_BOT_TOKEN,
  RESEND_API_KEY,
  MAILGUN_API_KEY,
  MAILTRAP_SMTP_PASS,
  GMAIL_APP_PASSWORD,
  SYNC_SECRET_KEY,
  WHATSAPP_LINK_WEBHOOK_SECRET,
  BOT_API_KEY,
  TELEGRAM_SUPPORT_BOT_TOKEN,
  TELEGRAM_SUPPORT_WEBHOOK_SECRET,
];

// --- Configuración no secreta ----------------------------------------------

const fromEnv = (name: string, fallback: string): string => {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : fallback;
};

export const pabiloBaseUrl = () => fromEnv('PABILO_BASE_URL', 'https://api.pabilo.app');

/** Dominio verificado en Mailgun (no secreto). */
export const mailgunDomain = () =>
  fromEnv('MAILGUN_DOMAIN', 'soporte.recargasrefillstore.com');

/** URL base de la API HTTP de Mailgun (US por defecto; EU: `https://api.eu.mailgun.net`). */
export const mailgunBaseUrl = () =>
  fromEnv('MAILGUN_BASE_URL', 'https://api.mailgun.net');

/** Token para el segundo bot de Telegram (Soporte al cliente y administración rápida). */
export const telegramSupportBotToken = (): string => {
  try {
    const fromSecret = TELEGRAM_SUPPORT_BOT_TOKEN.value().trim();
    if (fromSecret) return fromSecret;
  } catch {
    // Fuera de Cloud Functions el secreto no está enlazado.
  }
  return fromEnv('TELEGRAM_SUPPORT_BOT_TOKEN', '');
};

/** Secreto del webhook del bot de soporte de Telegram (`X-Telegram-Bot-Api-Secret-Token`). */
export const telegramSupportWebhookSecret = (): string | null => {
  let raw = '';
  try {
    raw = TELEGRAM_SUPPORT_WEBHOOK_SECRET.value().trim();
  } catch {
    // Fuera de Cloud Functions el secreto no está enlazado.
  }
  if (!raw) raw = fromEnv('TELEGRAM_SUPPORT_WEBHOOK_SECRET', '');
  if (SECRET_PLACEHOLDERS.has(raw.toUpperCase())) return null;
  return raw;
};

/** Clave compartida para el endpoint `POST /api/orders/sync-whatsapp` desde RefillBot. */
export const syncSecretKey = (): string => {
  try {
    const fromSecret = SYNC_SECRET_KEY.value().trim();
    if (fromSecret) return fromSecret;
  } catch {
    // Fuera de Cloud Functions el secreto no esta enlazado.
  }
  return fromEnv('SYNC_SECRET_KEY', '');
};

/**
 * Secreto compartido para el webhook `POST /api/webhooks/whatsapp-link` desde RefillBot.
 * Devuelve `null` si no está configurado o contiene un marcador placeholder.
 */
export const whatsappLinkWebhookSecret = (): string | null => {
  let raw = '';
  try {
    raw = WHATSAPP_LINK_WEBHOOK_SECRET.value().trim();
  } catch {
    // Fuera de Cloud Functions el secreto no está enlazado.
  }
  if (!raw) raw = fromEnv('WHATSAPP_LINK_WEBHOOK_SECRET', '');
  if (isPlaceholder(raw)) return null;
  return raw;
};

/**
 * API key Server-to-Server para los endpoints `/api/bot/*` consumidos por `refillbot-pro`.
 * Devuelve `null` si no está configurada o contiene un marcador placeholder.
 */
export const botApiKey = (): string | null => {
  let raw = '';
  try {
    raw = BOT_API_KEY.value().trim();
  } catch {
    // Fuera de Cloud Functions el secreto no está enlazado.
  }
  if (!raw) raw = fromEnv('BOT_API_KEY', '');
  if (isPlaceholder(raw)) return null;
  return raw;
};

/** Base v1 de Central One. */
export const centralOneBaseUrl = () =>
  fromEnv('CENTRAL_ONE_BASE_URL', 'https://portal.centraloneglobal.com/api/v1');

/**
 * URL del portal web de Central One usada para detectar su pantalla de mantenimiento.
 * Se deriva automáticamente del origen de `CENTRAL_ONE_BASE_URL` salvo que se
 * sobrescriba con `CENTRAL_ONE_PORTAL_URL`.
 */
export const centralOnePortalUrl = () => {
  const override = fromEnv('CENTRAL_ONE_PORTAL_URL', '');
  if (override) return override.replace(/\/+$/, '');
  try {
    return new URL(centralOneBaseUrl()).origin;
  } catch {
    return 'https://portal.centraloneglobal.com';
  }
};

/**
 * Valores que se guardan como marcador cuando el secreto real aún no existe.
 * Confundirlos con una clave haría llamadas condenadas a fallar (o, en el
 * webhook, firmar con un secreto que cualquiera puede adivinar).
 */
const SECRET_PLACEHOLDERS = new Set(['', 'PENDIENTE', 'CAMBIAME', 'TODO']);

const isPlaceholder = (value: string): boolean =>
  SECRET_PLACEHOLDERS.has(value.trim().toUpperCase());

/** Clave de autenticación para Central One API v1. `''` si falta o es un marcador. */
export const centralOneApiKey = (): string => {
  try {
    const fromSecret = CENTRAL_ONE_API_KEY.value().trim();
    if (fromSecret && !isPlaceholder(fromSecret)) return fromSecret;
  } catch {
    // Fuera de Cloud Functions el secreto no está enlazado.
  }
  const fromProcess = fromEnv('CENTRAL_ONE_API_KEY', '');
  return isPlaceholder(fromProcess) ? '' : fromProcess;
};

/**
 * Secreto de firma del webhook de Central One, o `null` si no está configurado
 * (vacío o `PENDIENTE`). La ruta del webhook responde 503 con `null`.
 */
export const centralOneWebhookSecret = (): string | null => {
  try {
    const fromSecret = CENTRAL_ONE_WEBHOOK_SECRET.value().trim();
    if (fromSecret && !isPlaceholder(fromSecret)) return fromSecret;
  } catch {
    // Fuera de Cloud Functions el secreto no está enlazado.
  }
  const fromProcess = fromEnv('CENTRAL_ONE_WEBHOOK_SECRET', '');
  return isPlaceholder(fromProcess) ? null : fromProcess;
};

/** Fuente pública para refrescar la tasa BCV cuando `rate.source = auto`. */
export const rateSourceUrl = () =>
  fromEnv('RATE_SOURCE_URL', 'https://pydolarve.org/api/v2/tipo-cambio?currency=usd');

/** Modelo de respuestas cortas del asistente de soporte. */
export const geminiModel = () => fromEnv('GEMINI_MODEL', 'gemini-3.5-flash-lite');

/** Modelo multimodal rápido para lectura de comprobantes de pago con Gemini Vision. */
export const geminiVisionModel = () => fromEnv('GEMINI_VISION_MODEL', 'gemini-3.5-flash-lite');

/** Web API Key de Firebase (pública de proyecto) usada por `/auth/login-phone` con Identity Toolkit. */
export const firebaseWebApiKey = () => fromEnv('WEB_API_KEY', '');

const DEFAULT_ORIGINS = [
  // Dominio personalizado de producción.
  'https://recargasrefillstore.com',
  // Hosting de Firebase, por si se despliega también ahí.
  'https://refill-e254f.web.app',
  'https://refill-e254f.firebaseapp.com',
  // Desarrollo local.
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://localhost:5080',
  'http://localhost:5174',
  'http://localhost:5175',
].join(',');

/** Orígenes permitidos para CORS, separados por coma. */
export function parseAllowedOrigins(): string[] {
  return fromEnv('ALLOWED_ORIGINS', DEFAULT_ORIGINS)
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export const REGION = 'us-central1';

export const DEFAULT_PASSKEY_RP_ID = 'recargasrefillstore.com';
export const DEFAULT_PASSKEY_RP_NAME = 'Refill Store';

const DEFAULT_PASSKEY_WEB_ORIGINS = [
  'https://recargasrefillstore.com',
  'https://refill-e254f.web.app',
];

const LOCAL_DEV_PASSKEY_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://localhost:5080',
];

/**
 * Orígenes Android permitidos (`android:apk-key-hash:<base64url(sha256)>`).
 * Incluye los 3 certificados oficiales de `com.refillstore.app` (Play Store
 * producción, upload/release local y debug local) más cualquier valor extra en
 * `PASSKEY_ANDROID_APK_KEY_HASHES` o `PASSKEY_EXPECTED_ORIGINS`.
 */
const DEFAULT_ANDROID_APK_KEY_HASHES: string[] = [
  // Play Store (producción): 4F:13:33:77:...:7C:7C
  'TxMzd6mkssRfNKvHf5XR5n4a8QTSJdn2X-B2P8BufHw',
  // Clave de carga (release local): E6:06:A0:03:...:EE:F2
  '5gagA2X8qAw4b9tFr1uIxHnEkEgO8nOyR-qAJ9Gn7vI',
  // Debug local: 25:57:52:01:...:A2:CE
  'JVdSAUyVk5CmYmoZfwq_RNhmNf98TCEpW-XYQO12os4',
];

/** RP ID para WebAuthn/Passkeys (configurable por env para `localhost` en dev). */
export function passkeyRpId(): string {
  return fromEnv('PASSKEY_RP_ID', DEFAULT_PASSKEY_RP_ID);
}

/** Nombre visible del Relying Party en prompts biométricos. */
export function passkeyRpName(): string {
  return fromEnv('PASSKEY_RP_NAME', DEFAULT_PASSKEY_RP_NAME);
}

/** Convierte una entrada de hash APK en origen `android:apk-key-hash:<base64url>`. */
export function normalizeAndroidOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('android:apk-key-hash:')) {
    return trimmed.length > 'android:apk-key-hash:'.length ? trimmed : null;
  }
  if (/^[A-Za-z0-9_-]{43,44}$/.test(trimmed)) {
    return `android:apk-key-hash:${trimmed}`;
  }
  return null;
}

/**
 * Orígenes esperados para `verifyRegistrationResponse` / `verifyAuthenticationResponse`.
 * Incluye siempre los orígenes web de producción, los orígenes Android configurados
 * y `localhost` únicamente cuando se ejecuta en emulador o con `PASSKEY_RP_ID=localhost`.
 */
export function passkeyExpectedOrigins(): string[] {
  const origins = new Set<string>(DEFAULT_PASSKEY_WEB_ORIGINS);

  const extraRaw = process.env.PASSKEY_EXPECTED_ORIGINS ?? '';
  for (const item of extraRaw.split(',')) {
    const clean = item.trim();
    if (clean) origins.add(clean);
  }

  const apkHashesRaw = process.env.PASSKEY_ANDROID_APK_KEY_HASHES ?? '';
  for (const item of [...DEFAULT_ANDROID_APK_KEY_HASHES, ...apkHashesRaw.split(',')]) {
    const androidOrigin = normalizeAndroidOrigin(item);
    if (androidOrigin) origins.add(androidOrigin);
  }

  const rpId = passkeyRpId();
  if (isEmulator() || rpId === 'localhost' || rpId === '127.0.0.1') {
    for (const devOrigin of LOCAL_DEV_PASSKEY_ORIGINS) {
      origins.add(devOrigin);
    }
  }

  return Array.from(origins);
}

/** `true` cuando corremos dentro del emulador de Functions. */
export function isEmulator(): boolean {
  return process.env.FUNCTIONS_EMULATOR === 'true';
}
