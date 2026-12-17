/** Generadores de identificadores legibles. */
import { randomBytes, randomInt } from 'node:crypto';

/** Sin I, O, 0, 1 para que nadie se confunda dictando un código por teléfono. */
const SAFE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function randomFromAlphabet(length: number, alphabet: string): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[randomInt(0, alphabet.length)];
  }
  return out;
}

/** Código de orden que ve el cliente: `RF-8K3M2Q`. */
export function generateOrderCode(): string {
  return `RF-${randomFromAlphabet(6, SAFE_ALPHABET)}`;
}

/** Código de referido personal: `REF-J7K2M9`. */
export function generateReferralCode(): string {
  return `REF-${randomFromAlphabet(6, SAFE_ALPHABET)}`;
}

/**
 * Código de creador sugerido: `CR-8K3M2Q`.
 *
 * Sólo es el valor inicial: el administrador casi siempre lo cambia por el
 * nombre del creador, que es lo que su audiencia va a escribir.
 */
export function generateCreatorCode(): string {
  return `CR-${randomFromAlphabet(6, SAFE_ALPHABET)}`;
}

/**
 * Normaliza un código de creador escrito a mano.
 *
 * Mayúsculas y sin espacios porque es lo que el cliente teclea desde un vídeo:
 * comparar en minúsculas o con espacios sueltos haría fallar atribuciones
 * legítimas.
 */
export function normalizeCreatorCode(input: string): string {
  return input.trim().toUpperCase().replace(/\s+/g, '');
}

/** Token opaco para operaciones internas. */
export function generateToken(bytes = 24): string {
  return randomBytes(bytes).toString('hex');
}

/**
 * Limpia una referencia ingresada por el cliente preservando ceros a la izquierda:
 * sólo dígitos (o alfanumérico en mayúsculas si `allowLetters` es true).
 * Úsala para validar la longitud ingresada antes de canonizar con `normalizeReference`.
 */
export function cleanReferenceInput(raw: string, allowLetters = false): string {
  if (allowLetters) return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return raw.replace(/\D/g, '');
}

/**
 * Normaliza una referencia bancaria: sólo dígitos y sin ceros a la izquierda
 * (para que `"0000123456"` y `"123456"` colisionen en la misma clave canónica).
 * Los clientes suelen pegarla con espacios, guiones o el prefijo "Ref.".
 */
export function normalizeReference(raw: string, allowLetters = false): string {
  const cleaned = cleanReferenceInput(raw, allowLetters);
  if (allowLetters) return cleaned;
  return cleaned.replace(/^0+(?=\d)/, '');
}

/**
 * Variantes con las que una referencia puede aparecer en Firestore.
 *
 * Los clientes y el bot de WhatsApp escriben la misma referencia con ceros a
 * la izquierda distintos (`8359388903`, `08359388903`, `008359388903`). Los
 * candados y las búsquedas deben cubrir todas para que dos órdenes no puedan
 * consumir el mismo pago usando una variante diferente.
 */
export function buildReferenceLookupVariants(rawRef: string, allowLetters = false): string[] {
  const cleanRef = normalizeReference(rawRef, allowLetters);
  if (!cleanRef) return [];
  const rawDigits = allowLetters
    ? rawRef.toUpperCase().replace(/[^A-Z0-9]/g, '')
    : rawRef.replace(/\D/g, '');
  const variants = new Set<string>([cleanRef]);
  if (rawDigits) variants.add(rawDigits);
  if (cleanRef.length < 12) {
    for (const length of [10, 11, 12]) {
      variants.add(cleanRef.padStart(length, '0'));
    }
  }
  return [...variants];
}

const RESERVED_TEST_DOMAINS = new Set(['example.com', 'example.org', 'example.net', 'localhost']);
const RESERVED_TEST_TLDS = ['.example', '.invalid', '.test', '.localhost'];
export const DISPOSABLE_EMAIL_DOMAINS = new Set([
  'mailinator.com',
  '9k3r.com',
  'guerrillamail.com',
  'yopmail.com',
  'tempmail.com',
  '10minutemail.com',
  'sharklasers.com',
  'trashmail.com',
  'dispostable.com',
  'temp-mail.org',
  'euploading.com',
]);

export function extractEmailDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === trimmed.length - 1) return null;
  const domain = trimmed.slice(atIndex + 1).replace(/\.+$/, '');
  return domain || null;
}

/**
 * Detecta correos de cuentas de servicio GCP/Firebase (`*.gserviceaccount.com`)
 * usados para automatización o bypass de registro.
 */
export function isServiceAccountEmail(email: string | null | undefined): boolean {
  const domain = extractEmailDomain(email);
  if (!domain) return false;
  return domain === 'gserviceaccount.com' || domain.endsWith('.gserviceaccount.com');
}

/**
 * Detecta subdireccionamiento con `+` en la parte local (`user+tag@dominio.com`).
 */
export function hasEmailPlusAlias(email: string | null | undefined): boolean {
  if (!email) return false;
  const trimmed = email.trim().toLowerCase();
  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex <= 0) return false;
  return trimmed.slice(0, atIndex).includes('+');
}

/**
 * Normaliza un correo para detectar alias duplicados de Gmail/Googlemail
 * (ignorando puntos y `+tag` en la parte local).
 */
export function canonicalizeEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === trimmed.length - 1) return null;
  let local = trimmed.slice(0, atIndex);
  let domain = trimmed.slice(atIndex + 1).replace(/\.+$/, '');
  if (!local || !domain) return null;

  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    domain = 'gmail.com';
    const plusIdx = local.indexOf('+');
    if (plusIdx !== -1) local = local.slice(0, plusIdx);
    local = local.replace(/\./g, '');
    if (!local) return null;
  }

  return `${local}@${domain}`;
}

/**
 * Detecta correos de dominios reservados RFC 2606 / pruebas (`@example.com`,
 * `@example.org`, `@example.net`, `.invalid`, `.test`) para bloquear cuentas
 * basura y evitar rebotes SMTP.
 */
export function isReservedTestEmail(email: string | null | undefined): boolean {
  const domain = extractEmailDomain(email);
  if (!domain) return false;
  if (RESERVED_TEST_DOMAINS.has(domain)) return true;
  for (const reserved of RESERVED_TEST_DOMAINS) {
    if (domain.endsWith(`.${reserved}`)) return true;
  }
  return RESERVED_TEST_TLDS.some((tld) => domain.endsWith(tld));
}

/** Detecta dominios de correo desechable/temporal conocidos. */
export function isDisposableEmail(email: string | null | undefined): boolean {
  const domain = extractEmailDomain(email);
  if (!domain) return false;
  if (DISPOSABLE_EMAIL_DOMAINS.has(domain)) return true;
  for (const disposable of DISPOSABLE_EMAIL_DOMAINS) {
    if (domain.endsWith(`.${disposable}`)) return true;
  }
  return false;
}

/** Bloqueo directo de dominios de prueba RFC 2606, correos desechables o cuentas de servicio. */
export function isBlockedEmailDomain(email: string | null | undefined): boolean {
  return isReservedTestEmail(email) || isDisposableEmail(email) || isServiceAccountEmail(email);
}

const OWN_RESERVED_DOMAINS = new Set(['recargasrefillstore.com']);

/**
 * Detecta intentos de registro público usando el dominio oficial de Refill Store
 * (o sus subdominios) para evitar suplantación (`soporte+admin@...`).
 */
export function isOwnReservedEmail(email: string | null | undefined): boolean {
  const domain = extractEmailDomain(email);
  if (!domain) return false;
  if (OWN_RESERVED_DOMAINS.has(domain)) return true;
  for (const own of OWN_RESERVED_DOMAINS) {
    if (domain.endsWith(`.${own}`)) return true;
  }
  return false;
}

/** Verifica si el correo pertenece exactamente a `@gmail.com`. */
export function isGmailEmail(email: string | null | undefined): boolean {
  return extractEmailDomain(email) === 'gmail.com';
}

/** Slug apto para ID de documento. */
export function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}
