import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  WebAuthnError,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { api, ApiError } from '@/lib/api';

export interface PasskeyItem {
  id: string;
  label: string;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
  createdAt: unknown;
  lastUsedAt: unknown | null;
}

export function supportsPasskeys(): boolean {
  try {
    return typeof window !== 'undefined' && browserSupportsWebAuthn();
  } catch {
    return false;
  }
}

export function isPasskeyCancellation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: string }).name ?? '';
  const code = (error as { code?: string }).code ?? '';
  const msg = error instanceof Error ? error.message : '';
  return (
    name === 'NotAllowedError' ||
    name === 'AbortError' ||
    code === 'ERROR_CEREMONY_ABORTED' ||
    /cancel|abort|not allowed/i.test(msg)
  );
}

export function passkeyErrorMessage(error: unknown, fallback = 'No pudimos completar la verificación biométrica.'): string {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return error.message || 'No encontramos una llave de acceso válida para esta cuenta.';
    }
    if (error.status === 409) {
      return error.message || 'El intento expiró o la llave ya está registrada. Vuelve a intentar.';
    }
    if (error.status === 429) {
      return error.message || 'Demasiados intentos seguidos. Espera unos minutos.';
    }
    return error.message || fallback;
  }

  if (error instanceof WebAuthnError) {
    if (error.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') {
      return 'Este dispositivo ya tiene una llave registrada para tu cuenta.';
    }
    if (error.code === 'ERROR_AUTO_REGISTER_USER_VERIFICATION_FAILURE') {
      return 'No se pudo confirmar tu huella, Face ID o PIN.';
    }
    if (error.code === 'ERROR_INVALID_DOMAIN') {
      return 'Este dominio no coincide con la configuración de llaves de acceso.';
    }
    return fallback;
  }

  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

export async function registerPasskeyOnDevice(label?: string): Promise<PasskeyItem> {
  const { challengeId, options } = await api.post<{
    challengeId: string;
    options: PublicKeyCredentialCreationOptionsJSON;
  }>('/auth/passkeys/register/options', {});

  const response = await startRegistration({ optionsJSON: options });

  const result = await api.post<{ passkey: PasskeyItem }>('/auth/passkeys/register/verify', {
    challengeId,
    label: label?.trim() || undefined,
    response,
  });

  return result.passkey;
}

export async function authenticateWithPasskey(email?: string): Promise<string> {
  const cleanEmail = email?.trim() ?? '';
  const body =
    cleanEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)
      ? { email: cleanEmail.toLowerCase() }
      : {};

  const { challengeId, options } = await api.post<{
    challengeId: string;
    options: PublicKeyCredentialRequestOptionsJSON;
  }>('/auth/passkeys/login/options', body, { anonymous: true });

  const response = await startAuthentication({ optionsJSON: options });

  const verified = await api.post<{ customToken: string }>(
    '/auth/passkeys/login/verify',
    { challengeId, response },
    { anonymous: true }
  );

  return verified.customToken;
}
