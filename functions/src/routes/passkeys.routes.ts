/**
 * Rutas de Llaves de acceso (Passkeys / FIDO2 / WebAuthn).
 * Montado bajo `/api/auth/passkeys` (y `/auth/passkeys`).
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, clientIp, ok, parseBody, parseParams, userAgent } from '../lib/http';
import { currentUser, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import * as passkeys from '../services/passkeys';

export const passkeysRouter = Router();

const registerVerifySchema = z.object({
  challengeId: z.string().trim().min(10).max(128),
  label: z.string().trim().max(60).optional().nullable(),
  response: z.record(z.unknown()),
});

const loginOptionsSchema = z.object({
  email: z.string().trim().email().max(254).optional().nullable(),
});

const loginVerifySchema = z.object({
  challengeId: z.string().trim().min(10).max(128),
  response: z.record(z.unknown()),
});

const credentialIdParamsSchema = z.object({
  credentialId: z.string().trim().min(8).max(1024),
});

const passkeyLoginOptionsRateLimit = rateLimit({
  name: 'passkey_login_options_ip',
  max: 20,
  windowSeconds: 300,
  keyResolver: (req) => clientIp(req) ?? 'anon',
  message: 'Demasiadas solicitudes de acceso. Espera unos minutos.',
});

const passkeyLoginVerifyRateLimit = rateLimit({
  name: 'passkey_login_verify_ip',
  max: 15,
  windowSeconds: 300,
  keyResolver: (req) => clientIp(req) ?? 'anon',
  message: 'Demasiados intentos de inicio de sesión. Espera unos minutos.',
});

const passkeyRegisterRateLimit = rateLimit({
  name: 'passkey_register_uid',
  max: 12,
  windowSeconds: 600,
  keyResolver: (req) => req.user?.uid ?? clientIp(req) ?? 'anon',
  message: 'Demasiados intentos para registrar llaves de acceso. Intenta más tarde.',
});

// --- Registro (requiere sesión iniciada) ---

passkeysRouter.post(
  '/register/options',
  requireAuth,
  passkeyRegisterRateLimit,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const result = await passkeys.createRegistrationOptions({
      uid: user.uid,
      email: user.email,
      displayName: user.displayName,
    });
    ok(res, result);
  })
);

passkeysRouter.post(
  '/register/verify',
  requireAuth,
  passkeyRegisterRateLimit,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const body = parseBody(req, registerVerifySchema);
    const created = await passkeys.verifyAndSaveRegistration({
      uid: user.uid,
      email: user.email,
      challengeId: body.challengeId,
      response: body.response as unknown as Parameters<
        typeof passkeys.verifyAndSaveRegistration
      >[0]['response'],
      label: body.label ?? null,
      userAgent: userAgent(req),
      ip: clientIp(req),
    });
    ok(res, { passkey: created }, 201);
  })
);

// --- Gestión de llaves propias (requiere sesión iniciada) ---

passkeysRouter.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const items = await passkeys.listUserPasskeys(user.uid);
    ok(res, { items });
  })
);

passkeysRouter.delete(
  '/:credentialId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const { credentialId } = parseParams(req, credentialIdParamsSchema);
    const result = await passkeys.deleteUserPasskey({
      uid: user.uid,
      email: user.email,
      credentialId,
      ip: clientIp(req),
    });
    ok(res, result);
  })
);

// --- Inicio de sesión (público + rate-limit) ---

passkeysRouter.post(
  '/login/options',
  passkeyLoginOptionsRateLimit,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, loginOptionsSchema);
    const result = await passkeys.createLoginOptions({
      email: body.email ?? null,
    });
    ok(res, result);
  })
);

passkeysRouter.post(
  '/login/verify',
  passkeyLoginVerifyRateLimit,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, loginVerifySchema);
    const result = await passkeys.verifyLoginAndMintToken({
      challengeId: body.challengeId,
      response: body.response as unknown as Parameters<
        typeof passkeys.verifyLoginAndMintToken
      >[0]['response'],
      ip: clientIp(req),
    });
    ok(res, result);
  })
);
