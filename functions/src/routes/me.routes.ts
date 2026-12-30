/** Área privada del usuario: perfil, IDs guardados, notificaciones y soporte. */
import { Router } from 'express';
import { z } from 'zod';
import { FieldValue } from 'firebase-admin/firestore';
import { auth, users, tickets, now } from '../config/firebase';
import { asyncHandler, clientIp, ok, parseBody, parseParams, parseQuery, userAgent } from '../lib/http';
import { failedPrecondition, forbidden, notFound, phoneVerificationRequired } from '../lib/errors';
import { log } from '../lib/logger';
import { requireAuth, currentUser } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import * as usersService from '../services/users';
import * as creatorsService from '../services/creators';
import * as notificationsService from '../services/notifications';
import { deleteAllUserPushTokens } from '../services/pushNotifications';
import * as adminAlerts from '../services/adminAlerts';
import * as emailService from '../services/email';
import * as ordersService from '../services/orders';
import * as catalog from '../services/catalog';
import * as phoneLinkService from '../services/phoneLink';
import { getConfig } from '../services/settings';
import { normalizePhone, normalizeWhatsappPhoneE164 } from '../lib/phone';
import { buildSupportUrl } from '../services/whatsapp';
import type { SavedPlayerId, Ticket, TicketMessage, UserNotification } from '../types/models';

export const meRouter = Router();

meRouter.use(requireAuth);

// ---------------------------------------------------------------------------
// Perfil
// ---------------------------------------------------------------------------

meRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const profile = await usersService.ensureProfile(user, {
      ip: clientIp(req),
      userAgent: userAgent(req),
    });

    const [recentOrders, unread, tierRates] = await Promise.all([
      ordersService.listOrders({ uid: user.uid, limit: 5 }),
      users().doc(user.uid).collection('notifications').where('read', '==', false).count().get(),
      usersService.tierDiscountRates(profile.tier),
    ]);

    ok(res, {
      profile,
      isAdmin: user.isAdmin,
      isStaff: user.isStaff,
      unreadNotifications: unread.data().count,
      recentOrders: recentOrders.map(ordersService.toCustomerOrder),
      tierDiscountPercent: tierRates.directPercent,
      tierOtherProductsDiscountPercent: tierRates.otherPercent,
      isCreator: Boolean((await creatorsService.getCreator(user.uid))?.active),
    });
  })
);

const updateProfileSchema = z.object({
  displayName: z.string().trim().min(2).max(60).optional(),
  phone: z
    .string()
    .trim()
    .refine((value) => value === '' || /^[\d+\s()-]{7,20}$/.test(value), 'Teléfono inválido.')
    .optional()
    .nullable(),
  preferences: z
    .object({
      notifyEmail: z.boolean().optional(),
      notifyOrderUpdates: z.boolean().optional(),
    })
    .optional(),
});

/** Escapa entidades HTML para evitar inyección HTML en correos transaccionales. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

meRouter.patch(
  '/',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const body = parseBody(req, updateProfileSchema);
    const profile = await usersService.ensureProfile(user, {
      ip: clientIp(req),
      userAgent: userAgent(req),
    });

    if (body.phone !== undefined) {
      const incomingTrimmed = body.phone === null ? '' : body.phone.trim();
      const currentRaw = profile.phoneNormalized ?? profile.phone ?? null;
      const hasCurrentPhone = Boolean(currentRaw?.trim()) || profile.phoneVerified === true;

      // Nunca borrar un teléfono existente/verificado desde PATCH /api/me
      // (compatibilidad con apps antiguas que envían phone: null o "").
      if (!incomingTrimmed && hasCurrentPhone) {
        log.info('PATCH /api/me ignoró phone vacío para proteger teléfono existente', {
          uid: user.uid,
          phoneVerified: profile.phoneVerified === true,
        });
      } else {
        const incomingNormalized = incomingTrimmed
          ? (normalizeWhatsappPhoneE164(incomingTrimmed) ?? normalizePhone(incomingTrimmed))
          : null;
        const currentNormalized = currentRaw
          ? (normalizeWhatsappPhoneE164(currentRaw) ?? normalizePhone(currentRaw))
          : null;

        if (incomingNormalized !== currentNormalized) {
          if (profile.phoneVerified === true) {
            throw phoneVerificationRequired(
              'Tu teléfono ya está verificado por WhatsApp. Para cambiarlo, verifica el nuevo número por WhatsApp.'
            );
          }
          const config = await getConfig();
          if (config.features.requireWhatsappPhoneVerification === true) {
            throw phoneVerificationRequired(
              'Para vincular o cambiar tu teléfono, verifícalo enviando el código por WhatsApp.'
            );
          }
          await usersService.updateUserPhoneAtomically(user.uid, incomingTrimmed || null);
        }
      }
    }

    const patch: Record<string, unknown> = { updatedAt: now() };
    if (body.displayName !== undefined) patch.displayName = body.displayName;
    if (body.preferences) {
      patch.preferences = { ...profile.preferences, ...body.preferences };
    }

    if (Object.keys(patch).length > 1) {
      await users().doc(user.uid).set(patch, { merge: true });
    }
    if (body.displayName !== undefined) {
      try {
        await auth.updateUser(user.uid, { displayName: body.displayName });
      } catch (err) {
        log.warn('No se pudo sincronizar displayName en Firebase Auth', {
          uid: user.uid,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    ok(res, { profile: await usersService.getProfile(user.uid) });
  })
);

// ---------------------------------------------------------------------------
// Vinculación inversa de teléfono por WhatsApp
// ---------------------------------------------------------------------------

const phoneLinkStartUidLimit = rateLimit({
  name: 'phone_link_start_uid',
  max: 5,
  windowSeconds: 900,
  keyResolver: (req) => req.user?.uid ?? 'anon',
  message: 'Generaste demasiados códigos de vinculación. Espera 15 minutos e intenta de nuevo.',
});

const phoneLinkStartIpLimit = rateLimit({
  name: 'phone_link_start_ip',
  max: 5,
  windowSeconds: 900,
  keyResolver: (req) => clientIp(req) ?? 'anon',
  message: 'Demasiadas solicitudes de vinculación desde tu red. Espera 15 minutos e intenta de nuevo.',
});

const phoneLinkStatusLimit = rateLimit({
  name: 'phone_link_status_uid',
  max: 60,
  windowSeconds: 60,
  keyResolver: (req) => req.user?.uid ?? 'anon',
  message: 'Demasiadas consultas de estado. Espera unos segundos.',
});

meRouter.post(
  '/phone/link/start',
  phoneLinkStartUidLimit,
  phoneLinkStartIpLimit,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const profile = await usersService.ensureProfile(user, {
      ip: clientIp(req),
      userAgent: userAgent(req),
    });
    usersService.assertNotBanned(profile);
    await usersService.assertEmailVerified(user, profile);

    const challenge = await phoneLinkService.startPhoneLinkChallenge(user.uid);
    ok(res, challenge);
  })
);

meRouter.get(
  '/phone/link/status/:challengeId',
  phoneLinkStatusLimit,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const { challengeId } = parseParams(
      req,
      z.object({ challengeId: z.string().trim().min(1).max(128) })
    );
    const status = await phoneLinkService.getPhoneLinkStatus(user.uid, challengeId);
    ok(res, status);
  })
);

// ---------------------------------------------------------------------------
// IDs de jugador guardados
// ---------------------------------------------------------------------------

meRouter.get(
  '/player-ids',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const snap = await users()
      .doc(user.uid)
      .collection('playerIds')
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get();

    ok(res, {
      playerIds: snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }) as SavedPlayerId),
    });
  })
);

const savePlayerIdSchema = z.object({
  gameId: z.string().min(1),
  playerId: z.string().trim().min(1).max(120),
  /**
   * Campos adicionales del juego (Zone ID…).
   *
   * Las contraseñas NO se guardan aquí: un acceso guardado es una comodidad,
   * y guardar credenciales de la cuenta del jugador para «la próxima vez» es
   * un riesgo que no compensa. El servidor las descarta más abajo.
   */
  playerFields: z.record(z.string().min(1).max(40), z.string().trim().max(120)).optional(),
  label: z.string().trim().min(1).max(40),
  isDefault: z.boolean().default(false),
});

meRouter.post(
  '/player-ids',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const body = parseBody(req, savePlayerIdSchema);
    const collection = users().doc(user.uid).collection('playerIds');

    // Se descartan los campos sensibles antes de guardar nada.
    const game = await catalog.getGame(body.gameId);
    const sensitiveKeys = new Set(
      catalog
        .resolvePlayerFields(game)
        .filter((field) => field.sensitive || field.type === 'password')
        .map((field) => field.key)
    );

    const playerFields = Object.fromEntries(
      Object.entries(body.playerFields ?? {}).filter(([key]) => !sensitiveKeys.has(key))
    );

    // Un mismo ID para un mismo juego no se duplica: se actualiza la etiqueta.
    const existing = await collection
      .where('gameId', '==', body.gameId)
      .where('playerId', '==', body.playerId)
      .limit(1)
      .get();

    if (!existing.empty) {
      await existing.docs[0].ref.set({ label: body.label, playerFields }, { merge: true });
      ok(res, { id: existing.docs[0].id, updated: true });
      return;
    }

    if (body.isDefault) {
      const previous = await collection.where('gameId', '==', body.gameId).get();
      await Promise.all(
        previous.docs.map((doc) => doc.ref.set({ isDefault: false }, { merge: true }))
      );
    }

    const ref = await collection.add({
      gameId: body.gameId,
      playerId: body.playerId,
      playerFields,
      label: body.label,
      isDefault: body.isDefault,
      createdAt: now(),
    });
    ok(res, { id: ref.id, updated: false }, 201);
  })
);

// ---------------------------------------------------------------------------
// Cartera
// ---------------------------------------------------------------------------

meRouter.get(
  '/wallet',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const [profile, transactions, config] = await Promise.all([
      usersService.ensureProfile(user),
      usersService.listWalletTransactions(user.uid, 40),
      getConfig(),
    ]);

    ok(res, {
      balanceUsd: profile.walletBalanceUsd ?? 0,
      enabled: config.checkout.walletEnabled !== false,
      transactions,
    });
  })
);

meRouter.delete(
  '/player-ids/:id',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const { id } = parseParams(req, z.object({ id: z.string().min(1) }));
    await users().doc(user.uid).collection('playerIds').doc(id).delete();
    ok(res, { deleted: true });
  })
);

// ---------------------------------------------------------------------------
// Notificaciones
// ---------------------------------------------------------------------------

meRouter.get(
  '/notifications',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const snap = await users()
      .doc(user.uid)
      .collection('notifications')
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get();

    ok(res, {
      notifications: snap.docs.map(
        (doc) => ({ id: doc.id, ...doc.data() }) as UserNotification
      ),
    });
  })
);

meRouter.patch(
  '/notifications/:id/read',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const { id } = parseParams(
      req,
      z.object({ id: z.string().trim().min(1).max(128) })
    );
    const result = await notificationsService.markOneRead(user.uid, id);
    ok(res, { id, ...result });
  })
);

meRouter.post(
  '/notifications/read-all',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const count = await notificationsService.markAllRead(user.uid);
    ok(res, { marked: count });
  })
);

// ---------------------------------------------------------------------------
// Referidos
// ---------------------------------------------------------------------------

meRouter.post(
  '/referral',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const { code } = parseBody(req, z.object({ code: z.string().trim().min(4).max(20) }));

    const config = await getConfig();
    if (!config.features.referralsEnabled) {
      throw forbidden('El programa de referidos está desactivado.');
    }

    await usersService.applyReferral(user.uid, code);
    ok(res, { applied: true, profile: await usersService.getProfile(user.uid) });
  })
);

// ---------------------------------------------------------------------------
// Soporte
// ---------------------------------------------------------------------------

meRouter.get(
  '/tickets',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const snap = await tickets()
      .where('uid', '==', user.uid)
      .orderBy('updatedAt', 'desc')
      .limit(30)
      .get();

    ok(res, { tickets: snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }) as Ticket) });
  })
);

const createTicketSchema = z.object({
  subject: z.string().trim().min(4).max(120),
  message: z.string().trim().min(4).max(2000),
  orderId: z.string().optional().nullable(),
});

meRouter.post(
  '/tickets',
  rateLimit({ name: 'ticket_create', max: 5, windowSeconds: 900 }),
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const body = parseBody(req, createTicketSchema);
    const profile = await usersService.ensureProfile(user, {
      ip: clientIp(req),
      userAgent: userAgent(req),
    });
    const timestamp = now();

    const ref = await tickets().add({
      uid: user.uid,
      userEmail: profile.email,
      userName: profile.displayName,
      subject: body.subject,
      orderId: body.orderId ?? null,
      status: 'open',
      lastMessagePreview: body.message.slice(0, 120),
      unreadForStaff: true,
      unreadForUser: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    await ref.collection('messages').add({
      body: body.message,
      authorUid: user.uid,
      authorName: profile.displayName,
      fromStaff: false,
      createdAt: timestamp,
    });

    const customerEmail = (profile.email || user.email || '').trim();
    const ticketUrl = `https://recargasrefillstore.com/soporte/${ref.id}`;

    await Promise.allSettled([
      adminAlerts.alert({
        kind: 'new_ticket',
        severity: 'warning',
        title: 'Nueva consulta de soporte',
        body: [
          `${profile.displayName ?? profile.email ?? 'Un cliente'}: ${body.subject}`,
          '',
          body.message.slice(0, 300),
        ].join('\n'),
        // Directo a la conversación, no a la lista.
        link: `/admin/soporte/${ref.id}`,
        data: { ticketId: ref.id, uid: user.uid, orderId: body.orderId ?? null },
      }),
      customerEmail
        ? emailService.send({
            to: customerEmail,
            from: emailService.SUPPORT_FROM,
            replyTo: emailService.DEFAULT_REPLY_TO,
            subject: `Recibimos tu ticket de soporte · ${body.subject}`,
            text: `Hola ${profile.displayName || 'Jugador'},\n\nHemos recibido tu consulta de soporte ("${body.subject}").\n\nMensaje:\n${body.message}\n\nNuestro equipo te responderá pronto. Puedes revisar el estado aquí: ${ticketUrl}\n\nEquipo de Soporte · Refill Store`,
            html: `<div style="font-family:sans-serif;background:#0b0f19;color:#e5e7eb;padding:24px;border-radius:12px;max-width:540px;margin:0 auto;"><h2 style="color:#fff;margin-top:0;">Recibimos tu consulta de soporte</h2><p>Hola <strong>${escapeHtml(profile.displayName || 'Jugador')}</strong>,</p><p>Tu ticket <strong>${escapeHtml(body.subject)}</strong> fue registrado y nuestro equipo lo revisará en breve.</p><div style="background:#111827;padding:14px;border-radius:8px;border:1px solid #374151;margin:16px 0;white-space:pre-wrap;">${escapeHtml(body.message)}</div><p><a href="${ticketUrl}" style="display:inline-block;padding:12px 24px;background:#e2373b;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Ver mi ticket</a></p></div>`,
          })
        : Promise.resolve(),
    ]);

    ok(res, { id: ref.id }, 201);
  })
);

meRouter.get(
  '/tickets/:ticketId',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const { ticketId } = parseParams(req, z.object({ ticketId: z.string().min(1) }));

    const snap = await tickets().doc(ticketId).get();
    if (!snap.exists) throw notFound('Ticket no encontrado.');

    const ticket = { id: snap.id, ...snap.data() } as Ticket;
    if (ticket.uid !== user.uid && !user.isStaff) throw forbidden('Ese ticket no es tuyo.');

    const messages = await snap.ref.collection('messages').orderBy('createdAt', 'asc').get();

    if (ticket.unreadForUser && ticket.uid === user.uid) {
      await snap.ref.set({ unreadForUser: false }, { merge: true });
    }

    ok(res, {
      ticket,
      messages: messages.docs.map((doc) => ({ id: doc.id, ...doc.data() }) as TicketMessage),
    });
  })
);

meRouter.post(
  '/tickets/:ticketId/messages',
  rateLimit({ name: 'ticket_message', max: 30, windowSeconds: 600 }),
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const { ticketId } = parseParams(req, z.object({ ticketId: z.string().min(1) }));
    const { body } = parseBody(req, z.object({ body: z.string().trim().min(1).max(2000) }));

    const ref = tickets().doc(ticketId);
    const snap = await ref.get();
    if (!snap.exists) throw notFound('Ticket no encontrado.');

    const ticket = { id: snap.id, ...snap.data() } as Ticket;
    if (ticket.uid !== user.uid && !user.isStaff) throw forbidden('Ese ticket no es tuyo.');

    const profile = await usersService.ensureProfile(user, {
      ip: clientIp(req),
      userAgent: userAgent(req),
    });
    const fromStaff = user.isStaff && ticket.uid !== user.uid;

    await ref.collection('messages').add({
      body,
      authorUid: user.uid,
      authorName: profile.displayName,
      fromStaff,
      createdAt: now(),
    });

    await ref.set(
      {
        lastMessagePreview: body.slice(0, 120),
        status: 'open',
        unreadForStaff: !fromStaff,
        unreadForUser: fromStaff,
        updatedAt: now(),
      },
      { merge: true }
    );

    if (fromStaff) {
      const ownerProfile = !ticket.userEmail
        ? await usersService.getProfileOrNull(ticket.uid)
        : null;
      const recipientEmail = (ticket.userEmail || ownerProfile?.email || '').trim();
      const ticketUrl = `https://recargasrefillstore.com/soporte/${ticketId}`;

      await Promise.allSettled([
        notificationsService.notify({
          uid: ticket.uid,
          title: 'Respondimos tu consulta',
          body: body.slice(0, 100),
          type: 'system',
          link: `/soporte/${ticketId}`,
        }),
        recipientEmail
          ? emailService.send({
              to: recipientEmail,
              from: emailService.SUPPORT_FROM,
              replyTo: emailService.DEFAULT_REPLY_TO,
              subject: `Nueva respuesta de soporte · ${ticket.subject}`,
              text: `Hola ${ticket.userName || 'Jugador'},\n\nNuestro equipo de soporte respondió a tu consulta "${ticket.subject}":\n\n${body}\n\nPuedes ver la conversación y responder aquí: ${ticketUrl}\n\nEquipo de Soporte · Refill Store`,
              html: `<div style="font-family:sans-serif;background:#0b0f19;color:#e5e7eb;padding:24px;border-radius:12px;max-width:540px;margin:0 auto;"><h2 style="color:#fff;margin-top:0;">Respondimos tu consulta de soporte</h2><p>Hola <strong>${escapeHtml(ticket.userName || 'Jugador')}</strong>,</p><p>Tienes una nueva respuesta en tu ticket <strong>${escapeHtml(ticket.subject)}</strong>:</p><div style="background:#111827;padding:14px;border-radius:8px;border:1px solid #374151;margin:16px 0;white-space:pre-wrap;">${escapeHtml(body)}</div><p><a href="${ticketUrl}" style="display:inline-block;padding:12px 24px;background:#e2373b;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Ver conversación</a></p></div>`,
            })
          : Promise.resolve(),
      ]);
    } else {
      await adminAlerts.alert({
        kind: 'ticket_reply',
        severity: 'info',
        title: `Respuesta del cliente · ${ticket.subject}`,
        body: `${profile.displayName ?? profile.email ?? 'Un cliente'}: ${body.slice(0, 300)}`,
        link: `/admin/soporte/${ticketId}`,
        data: { ticketId, uid: user.uid },
      });
    }

    ok(res, { sent: true }, 201);
  })
);

/** Enlace de WhatsApp de soporte, opcionalmente con contexto de una orden. */
meRouter.get(
  '/support-link',
  asyncHandler(async (req, res) => {
    const config = await getConfig();
    const orderCode = typeof req.query.orderCode === 'string' ? req.query.orderCode : undefined;
    ok(res, { url: buildSupportUrl(config.whatsapp.supportNumber, { orderCode }) });
  })
);

/** Borrado de cuenta a petición del usuario (anonimiza, no destruye órdenes). */
meRouter.post(
  '/close-account',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    await usersService
      .updateUserPhoneAtomically(user.uid, null, { allowVerifiedChange: true })
      .catch(() => undefined);
    await deleteAllUserPushTokens(user.uid).catch((error) => {
      log.warn('No se pudieron eliminar tokens FCM al cerrar cuenta', {
        uid: user.uid,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    await users().doc(user.uid).set(
      {
        displayName: 'Cuenta cerrada',
        phone: null,
        phoneNormalized: null,
        photoURL: null,
        banned: true,
        bannedReason: 'Cierre solicitado por el usuario',
        closedAt: now(),
        preferences: { notifyEmail: false, notifyOrderUpdates: false },
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    ok(res, { closed: true });
  })
);

// ---------------------------------------------------------------------------
// Creador de contenido
// ---------------------------------------------------------------------------

/**
 * Sólo responde a quien es creador activo.
 *
 * Se comprueba contra el documento, no contra un claim del token: ser creador
 * no es un rol, y así activar o desactivar a alguien surte efecto de inmediato
 * sin obligarle a volver a entrar.
 */
async function requireOwnCreator(uid: string) {
  const creator = await creatorsService.getCreator(uid);
  if (!creator || !creator.active) {
    throw failedPrecondition('Tu cuenta no tiene el programa de creadores activo.');
  }
  return creator;
}

/** Resumen del creador: su código, sus condiciones y sus métricas. */
meRouter.get(
  '/creator',
  asyncHandler(async (req, res) => {
    const creator = await requireOwnCreator(currentUser(req).uid);
    ok(res, {
      creator: {
        code: creator.code,
        active: creator.active,
        commissionPercent: creator.commissionPercent,
        discountPercent: creator.discountPercent,
        stats: creator.stats,
      },
    });
  })
);

/** Libro de comisiones del creador, paginado. */
meRouter.get(
  '/creator/commissions',
  asyncHandler(async (req, res) => {
    const uid = currentUser(req).uid;
    await requireOwnCreator(uid);

    const query = parseQuery(
      req,
      z.object({
        limit: z.coerce.number().int().min(1).max(50).default(20),
        cursor: z.string().max(400).optional(),
        status: z.enum(['pending', 'paid', 'reverted']).optional(),
      })
    );

    const page = await creatorsService.listCommissions(uid, query);
    ok(res, { commissions: page.items, nextCursor: page.nextCursor, total: page.total });
  })
);
