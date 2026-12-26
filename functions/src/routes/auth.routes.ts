import { createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { firebaseWebApiKey } from '../config/env';
import { auth, users } from '../config/firebase';
import { failedPrecondition, invalidArgument, providerError, unauthenticated } from '../lib/errors';
import { asyncHandler, clientIp, ok, parseBody, userAgent } from '../lib/http';
import { log } from '../lib/logger';
import { getPhoneLookupVariants, maskEmail, normalizePhone, normalizeWhatsappPhoneE164 } from '../lib/phone';
import { currentUser, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import { sendVerificationEmail } from '../services/emailVerification';
import { sendPasswordReset } from '../services/passwordReset';
import { submitRegistrationRequest } from '../services/registrationRequests';
import * as usersService from '../services/users';

export const authRouter = Router();

const resolvePhoneSchema = z.object({
  phone: z.string().trim().min(5).max(30),
});

const resolvePhoneIp = rateLimit({
  name: 'resolve_phone_ip',
  max: 6,
  windowSeconds: 900,
  keyResolver: (req) => clientIp(req) ?? 'anon',
  message: 'Demasiadas consultas de teléfono. Espera unos minutos.',
});

const resolvePhoneTarget = rateLimit({
  name: 'resolve_phone_target',
  max: 4,
  windowSeconds: 900,
  keyResolver: (req) => {
    const raw = typeof req.body?.phone === 'string' ? req.body.phone : '';
    const normalized = normalizePhone(raw) || raw.trim();
    return createHash('sha256').update(normalized).digest('hex').slice(0, 32);
  },
  message: 'Demasiadas consultas para este número. Espera unos minutos.',
});

async function findUserByPhone(rawPhone: string): Promise<{ uid: string; data: FirebaseFirestore.DocumentData } | null> {
  const normalized = normalizeWhatsappPhoneE164(rawPhone) ?? normalizePhone(rawPhone);
  if (!normalized) return null;

  let snap = await users().where('phoneNormalized', '==', normalized).limit(1).get();
  if (snap.empty) {
    const variants = getPhoneLookupVariants(normalized);
    if (variants.length > 0) {
      snap = await users().where('phone', 'in', variants.slice(0, 10)).limit(1).get();
    } else {
      snap = await users().where('phone', '==', normalized).limit(1).get();
    }
  }
  if (snap.empty && normalized.startsWith('+58')) {
    const local = '0' + normalized.slice(3);
    snap = await users().where('phone', '==', local).limit(1).get();
  }
  if (snap.empty) return null;
  return { uid: snap.docs[0].id, data: snap.docs[0].data() };
}

export async function verifyPasswordWithIdentityToolkit(
  email: string,
  password: string,
  fetchFn: typeof fetch = fetch
): Promise<{ localId: string } | null> {
  const apiKey = firebaseWebApiKey();
  if (!apiKey) {
    throw providerError('Inicio de sesión por teléfono no disponible temporalmente.');
  }

  const endpoint = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`;
  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
  } catch (error) {
    log.warn('Fallo de red validando credenciales en Identity Toolkit', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw providerError('No pudimos validar tus credenciales en este momento. Intenta de nuevo.');
  }

  if (!response.ok) return null;
  const payload = (await response.json().catch(() => null)) as { localId?: unknown } | null;
  const localId = typeof payload?.localId === 'string' ? payload.localId.trim() : '';
  return localId ? { localId } : null;
}

authRouter.post(
  '/resolve-phone',
  resolvePhoneIp,
  resolvePhoneTarget,
  asyncHandler(async (req, res) => {
    const { phone } = parseBody(req, resolvePhoneSchema);
    const match = await findUserByPhone(phone);
    if (!match) {
      ok(res, { exists: false, maskedEmail: null });
      return;
    }

    const email = typeof match.data.email === 'string' ? match.data.email.trim() : '';
    if (!email) {
      ok(res, { exists: false, maskedEmail: null });
      return;
    }

    // Seguridad A-2: jamás exponer el correo en texto plano sin autenticación.
    ok(res, {
      exists: true,
      maskedEmail: maskEmail(email),
    });
  })
);

const loginPhoneSchema = z.object({
  phone: z.string().trim().min(5).max(30),
  password: z.string().min(1).max(128),
});

const loginPhoneIp = rateLimit({
  name: 'login_phone_ip',
  max: 10,
  windowSeconds: 900,
  keyResolver: (req) => clientIp(req) ?? 'anon',
  message: 'Demasiados intentos de inicio de sesión. Espera unos minutos.',
});

const loginPhoneTarget = rateLimit({
  name: 'login_phone_target',
  max: 5,
  windowSeconds: 900,
  keyResolver: (req) => {
    const raw = typeof req.body?.phone === 'string' ? req.body.phone : '';
    const normalized = normalizeWhatsappPhoneE164(raw) ?? normalizePhone(raw) ?? raw.trim();
    return createHash('sha256').update(normalized).digest('hex').slice(0, 32);
  },
  message: 'Demasiados intentos para este número. Espera unos minutos.',
});

authRouter.post(
  '/login-phone',
  loginPhoneIp,
  loginPhoneTarget,
  asyncHandler(async (req, res) => {
    const { phone, password } = parseBody(req, loginPhoneSchema);
    const invalidCreds = () => unauthenticated('Credenciales inválidas.');

    const match = await findUserByPhone(phone);
    if (!match || match.data.banned === true) {
      throw invalidCreds();
    }

    const docEmail = typeof match.data.email === 'string' ? match.data.email.trim() : '';
    let authUser;
    try {
      authUser = await auth.getUser(match.uid);
    } catch {
      throw invalidCreds();
    }
    if (authUser.disabled === true) {
      throw invalidCreds();
    }

    const email = (authUser.email ?? docEmail).trim();
    if (!email) {
      throw invalidCreds();
    }

    const verified = await verifyPasswordWithIdentityToolkit(email, password);
    if (!verified || verified.localId !== match.uid) {
      throw invalidCreds();
    }

    const customToken = await auth.createCustomToken(match.uid);
    ok(res, { customToken });
  })
);

const requestSchema = z.object({
  email: z.string().trim().max(254).optional(),
  phone: z.string().trim().max(30).optional(),
  identifier: z.string().trim().max(254).optional(),
  client: z.enum(['app', 'web']).default('web'),
});

const byIp = rateLimit({
  name: 'password_reset_ip',
  max: 10,
  windowSeconds: 900,
  keyResolver: (req) => clientIp(req) ?? 'anon',
  message: 'Se hicieron muchas solicitudes. Espera un rato e intenta de nuevo.',
});

const byEmail = rateLimit({
  name: 'password_reset_email',
  max: 3,
  windowSeconds: 3600,
  keyResolver: (req) => {
    const raw =
      typeof req.body?.email === 'string' && req.body.email.trim()
        ? req.body.email.trim().toLowerCase()
        : typeof req.body?.identifier === 'string' && req.body.identifier.trim()
          ? req.body.identifier.trim().toLowerCase()
          : typeof req.body?.phone === 'string' && req.body.phone.trim()
            ? (normalizePhone(req.body.phone) || req.body.phone.trim())
            : '';
    return createHash('sha256').update(raw).digest('hex').slice(0, 32);
  },
  message: 'Ya se enviaron varios enlaces a ese correo. Revisa tu bandeja o intenta más tarde.',
});

authRouter.post(
  '/password-reset',
  byIp,
  byEmail,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, requestSchema);
    let targetEmail: string | null = null;

    const input = (body.identifier || body.email || '').trim();

    if (input.includes('@')) {
      targetEmail = input;
    } else {
      const phoneInput = (body.phone || input).trim();
      const normalized = normalizePhone(phoneInput);
      if (normalized) {
        let snap = await users().where('phone', '==', normalized).limit(1).get();
        if (snap.empty && normalized.startsWith('+58')) {
          const local = '0' + normalized.slice(3);
          snap = await users().where('phone', '==', local).limit(1).get();
        }
        if (!snap.empty) {
          targetEmail = snap.docs[0].data().email || null;
        }
      }
    }

    if (targetEmail) {
      try {
        await sendPasswordReset(targetEmail, body.client, req.get('origin'));
      } catch (error) {
        log.warn('Solicitud de restablecimiento no completada', {
          reason: error instanceof Error ? error.message : 'error desconocido',
        });
      }
    }

    ok(res, {
      message: 'Si la cuenta existe, recibirás instrucciones para restablecer la contraseña.',
    });
  })
);

const requestRegistrationSchema = z.object({
  email: z.string().trim().email('Correo electrónico inválido.').max(254),
  displayName: z.string().trim().min(2, 'Nombre demasiado corto.').max(60).optional(),
  phone: z.string().trim().max(30).optional().nullable(),
});

const registrationRequestByIp = rateLimit({
  name: 'registration_request_ip',
  max: 3,
  windowSeconds: 3600,
  keyResolver: (req) => clientIp(req) ?? 'anon',
  message: 'Demasiadas solicitudes de registro desde esta conexión. Intenta más tarde.',
});

authRouter.post(
  '/request-registration',
  registrationRequestByIp,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, requestRegistrationSchema);
    const request = await submitRegistrationRequest({
      email: body.email,
      displayName: body.displayName ?? null,
      phone: body.phone ?? null,
      ip: clientIp(req),
      userAgent: userAgent(req),
    });

    ok(
      res,
      {
        requestId: request.id,
        status: request.status,
        message:
          'Las cuentas que no son @gmail.com requieren aprobación del administrador. Te avisaremos por correo cuando sea aprobada.',
      },
      201
    );
  })
);

const verificationEmailByUid = rateLimit({
  name: 'verify_email_uid',
  max: 3,
  windowSeconds: 1800,
  keyResolver: (req) => req.user?.uid ?? clientIp(req) ?? 'anon',
  message: 'Ya enviamos varios correos de verificación. Revisa tu bandeja o espera unos minutos.',
});

const verificationEmailByIp = rateLimit({
  name: 'verify_email_ip',
  max: 3,
  windowSeconds: 1800,
  keyResolver: (req) => clientIp(req) ?? 'anon',
  message: 'Demasiados envíos de verificación desde esta conexión. Espera unos minutos.',
});

authRouter.post(
  '/send-verification-email',
  requireAuth,
  verificationEmailByUid,
  verificationEmailByIp,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    if (!user.email) {
      throw invalidArgument('Tu cuenta no tiene un correo electrónico asociado.');
    }

    const profile = await usersService.ensureProfile(user, {
      ip: clientIp(req),
      userAgent: userAgent(req),
    });

    if (user.emailVerified === true || profile.requireEmailVerification !== true) {
      throw failedPrecondition('Tu correo electrónico ya está verificado.');
    }

    const authRecord = await auth.getUser(user.uid).catch(() => null);
    if (authRecord?.emailVerified === true) {
      await users()
        .doc(user.uid)
        .set({ requireEmailVerification: false }, { merge: true })
        .catch(() => undefined);
      throw failedPrecondition('Tu correo electrónico ya está verificado.');
    }

    const result = await sendVerificationEmail(user.email, req.get('origin'));
    if (!result.sent) {
      throw providerError(
        'No pudimos enviar el correo de verificación en este momento. Intenta de nuevo en unos minutos.'
      );
    }

    ok(res, {
      sent: true,
      message: 'Correo de verificación enviado. Revisa tu bandeja o carpeta de spam.',
    });
  })
);
