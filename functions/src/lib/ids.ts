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
 * Normaliza una referencia bancaria: sólo dígitos y sin ceros a la izquierda
 * (para que `"0000123456"` y `"123456"` colisionen en la misma clave canónica).
 * Los clientes suelen pegarla con espacios, guiones o el prefijo "Ref.".
 */
export function normalizeReference(raw: string, allowLetters = false): string {
  if (allowLetters) return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const digits = raw.replace(/\D/g, '');
  return digits.replace(/^0+(?=\d)/, '');
}

const RESERVED_TEST_DOMAINS = new Set(['example.com', 'example.org', 'example.net', 'localhost']);
const RESERVED_TEST_TLDS = ['.example', '.invalid', '.test', '.localhost'];

/**
 * Detecta correos de dominios reservados RFC 2606 / pruebas (`@example.com`,
 * `@example.org`, `@example.net`, `.invalid`, `.test`) para bloquear cuentas
 * basura y evitar rebotes SMTP.
 */
export function isReservedTestEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const trimmed = email.trim().toLowerCase();
  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === trimmed.length - 1) return false;
  const domain = trimmed.slice(atIndex + 1).replace(/\.+$/, '');
  if (!domain) return false;
  if (RESERVED_TEST_DOMAINS.has(domain)) return true;
  for (const reserved of RESERVED_TEST_DOMAINS) {
    if (domain.endsWith(`.${reserved}`)) return true;
  }
  return RESERVED_TEST_TLDS.some((tld) => domain.endsWith(tld));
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
