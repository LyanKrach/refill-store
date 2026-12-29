/** Rutas de registro/baja de tokens FCM del usuario autenticado. */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, ok, parseBody, parseParams } from '../lib/http';
import { invalidArgument } from '../lib/errors';
import { currentUser, requireAuth } from '../middleware/auth';
import { markOneRead } from '../services/notifications';
import { registerPushToken, unregisterPushToken } from '../services/pushNotifications';

export const notificationsRouter = Router();

const tokenStringSchema = z.string().trim().min(20).max(4096);

const registerPushTokenSchema = z.object({
  token: tokenStringSchema,
  platform: z.enum(['android', 'ios', 'web']),
  appVersion: z.string().trim().max(40).optional().nullable(),
});

notificationsRouter.post(
  '/push-token',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const body = parseBody(req, registerPushTokenSchema);
    const result = await registerPushToken(user.uid, {
      token: body.token,
      platform: body.platform,
      appVersion: body.appVersion ?? null,
    });
    ok(res, { id: result.id, enabled: result.enabled });
  })
);

notificationsRouter.post(
  '/push-token/unregister',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const body = parseBody(req, z.object({ token: tokenStringSchema }));
    const result = await unregisterPushToken(user.uid, body.token);
    ok(res, { id: result.id, removed: result.removed });
  })
);

notificationsRouter.delete(
  '/push-token',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    // @deprecated: fallback temporal a req.query.token solo para compatibilidad con app 1.6.0+31.
    const rawToken =
      typeof req.body?.token === 'string'
        ? req.body.token
        : typeof req.query?.token === 'string'
          ? req.query.token
          : '';
    const parsed = tokenStringSchema.safeParse(rawToken);
    if (!parsed.success) {
      throw invalidArgument('El token FCM no es válido.', {
        fields: { token: parsed.error.issues[0]?.message ?? 'Token inválido.' },
      });
    }
    const result = await unregisterPushToken(user.uid, parsed.data);
    ok(res, { id: result.id, removed: result.removed });
  })
);

notificationsRouter.patch(
  '/:id/read',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const { id } = parseParams(
      req,
      z.object({ id: z.string().trim().min(1).max(128) })
    );
    const result = await markOneRead(user.uid, id);
    ok(res, { id, ...result });
  })
);
