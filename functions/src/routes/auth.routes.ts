import { createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { users } from '../config/firebase';
import { asyncHandler, clientIp, ok, parseBody, userAgent } from '../lib/http';
import { log } from '../lib/logger';
import { maskEmail, normalizePhone } from '../lib/phone';
import { rateLimit } from '../middleware/rateLimit';
import { sendPasswordReset } from '../services/passwordReset';
import { submitRegistrationRequest } from '../services/registrationRequests';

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

authRouter.post(
  '/resolve-phone',
  resolvePhoneIp,
  resolvePhoneTarget,
  asyncHandler(async (req, res) => {
    const { phone } = parseBody(req, resolvePhoneSchema);
    const normalized = normalizePhone(phone);
    if (!normalized) {
      ok(res, { exists: false, email: null, maskedEmail: null });
      return;
    }

    let snap = await users().where('phone', '==', normalized).limit(1).get();

    if (snap.empty && normalized.startsWith('+58')) {
      const local = '0' + normalized.slice(3);
      snap = await users().where('phone', '==', local).limit(1).get();
    }

    if (snap.empty) {
      ok(res, { exists: false, email: null, maskedEmail: null });
      return;
    }

    const userData = snap.docs[0].data();
    const email = userData.email || null;
    if (!email) {
      ok(res, { exists: false, email: null, maskedEmail: null });
      return;
    }

    ok(res, {
      exists: true,
      email,
      maskedEmail: maskEmail(email),
    });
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
