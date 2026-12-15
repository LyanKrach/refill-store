/**
 * Utilidades para normalización y validación de números telefónicos.
 */

/**
 * Normaliza teléfonos venezolanos e internacionales a formato estándar E.164.
 * Ejemplos:
 *  - '04121234567' -> '+584121234567'
 *  - '4121234567'  -> '+584121234567'
 *  - '0412-123.45.67' -> '+584121234567'
 *  - '+584121234567' -> '+584121234567'
 *  - '584121234567'  -> '+584121234567'
 *  - '+1 305 555 1234' -> '+13055551234'
 */
export function normalizePhone(raw: string | null | undefined): string {
  if (!raw) return '';
  let cleaned = raw.trim();
  if (cleaned.startsWith('00')) {
    cleaned = '+' + cleaned.slice(2);
  }
  const hasPlus = cleaned.startsWith('+');
  const digits = cleaned.replace(/\D/g, '');
  if (!digits) return '';

  // Si ya tiene el código de Venezuela (58)
  if (digits.startsWith('58')) {
    if (digits.length >= 11 && digits.length <= 13) {
      return `+${digits}`;
    }
  }

  // Número venezolano con cero inicial (ej. 04121234567, 0414..., 0424..., 0416..., 0426..., 0212...)
  if (digits.startsWith('0') && digits.length === 11) {
    return `+58${digits.slice(1)}`;
  }

  // Número venezolano sin cero inicial (ej. 4121234567, 4141234567, 424..., 416..., 426...)
  if (digits.length === 10 && (digits.startsWith('4') || digits.startsWith('2'))) {
    return `+58${digits}`;
  }

  // Si tenía prefijo internacional explícito con +
  if (hasPlus) {
    return `+${digits}`;
  }

  // Si son 11 dígitos y empieza con 1 (US / Canadá)
  if (digits.length === 11 && digits.startsWith('1')) {
    return `+${digits}`;
  }

  // Por defecto, si tiene 10 dígitos y no tenía +, asumimos Venezuela
  if (digits.length === 10) {
    return `+58${digits}`;
  }

  return `+${digits}`;
}

export function isLidIdentifier(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return /@lid\b/i.test(String(raw).trim());
}

/**
 * Normaliza un teléfono o JID de WhatsApp (`@s.whatsapp.net`, `@c.us`) a E.164 canónico.
 * Rechaza explícitamente valores vacíos, `@lid`, grupos (`@g.us`) o cadenas sin dígitos válidos.
 */
export function normalizeWhatsappPhoneE164(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = String(raw).trim();
  if (!cleaned || isLidIdentifier(cleaned)) return null;

  if (cleaned.includes('@')) {
    const atIdx = cleaned.indexOf('@');
    const domain = cleaned.slice(atIdx).toLowerCase();
    if (domain !== '@s.whatsapp.net' && domain !== '@c.us') {
      return null;
    }
    cleaned = cleaned.slice(0, atIdx).trim();
  }

  if (!cleaned) return null;
  if (cleaned.startsWith('00')) {
    cleaned = '+' + cleaned.slice(2);
  }
  const hasPlus = cleaned.startsWith('+');
  const digits = cleaned.replace(/\D/g, '');
  if (!digits || digits.length < 7 || digits.length > 15) return null;

  let e164 = '';
  if (digits.startsWith('58') && digits.length === 12) {
    e164 = `+${digits}`;
  } else if (digits.startsWith('0') && digits.length === 11 && (digits[1] === '4' || digits[1] === '2')) {
    e164 = `+58${digits.slice(1)}`;
  } else if (digits.length === 10 && (digits.startsWith('4') || digits.startsWith('2'))) {
    e164 = `+58${digits}`;
  } else if (hasPlus) {
    e164 = `+${digits}`;
  } else if (digits.length === 11 && digits.startsWith('1')) {
    e164 = `+${digits}`;
  } else if (digits.length === 10) {
    e164 = `+58${digits}`;
  } else if (!digits.startsWith('0')) {
    e164 = `+${digits}`;
  } else {
    return null;
  }

  return /^\+[1-9]\d{7,14}$/.test(e164) ? e164 : null;
}

/**
 * Genera las variantes de búsqueda para encontrar usuarios/órdenes legacy
 * cuyos teléfonos no estén normalizados a E.164 aún.
 */
export function getPhoneLookupVariants(raw: string | null | undefined): string[] {
  const e164 = normalizeWhatsappPhoneE164(raw);
  if (!e164) return [];

  if (e164.startsWith('+58') && e164.length === 13) {
    const national = e164.slice(3);
    return Array.from(new Set([e164, `58${national}`, `0${national}`, national]));
  }

  const digits = e164.slice(1);
  return Array.from(new Set([e164, digits]));
}

export function isGuestWhatsappOrder(
  order:
    | {
        uid?: string | null;
        userId?: string | null;
        isGuestWhatsapp?: boolean;
        customerSource?: string | null;
        origen?: string | null;
        canal?: string | null;
      }
    | null
    | undefined
): boolean {
  if (!order) return false;
  if (order.isGuestWhatsapp === true || order.customerSource === 'whatsapp_guest') return true;
  if (!order.uid || order.uid.startsWith('whatsapp:')) return true;
  const isWa = order.origen === 'WHATSAPP' || order.canal === 'WHATSAPP';
  return isWa && order.userId === null;
}

export function isValidPhone(raw: string | null | undefined): boolean {
  const normalized = normalizePhone(raw);
  return /^\+[1-9]\d{7,14}$/.test(normalized);
}

export function isPhoneInput(value: string | null | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (trimmed.includes('@')) return false;
  const digits = trimmed.replace(/\D/g, '');
  return digits.length >= 7 && /^[\d+\s().-]+$/.test(trimmed);
}

export function maskEmail(email: string | null | undefined): string {
  if (!email || !email.includes('@')) return '***';
  const [user, domain] = email.split('@');
  if (!user || !domain) return '***';
  if (user.length <= 2) {
    return `${user[0]}***@${domain}`;
  }
  return `${user.slice(0, 2)}***@${domain}`;
}
