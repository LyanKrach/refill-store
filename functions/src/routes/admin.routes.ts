/**
 * Panel de administración.
 *
 * Todo aquí exige rol staff; las operaciones que mueven dinero o permisos
 * exigen además rol admin. Cada acción sensible queda en la bitácora.
 */
import { Router } from 'express';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { getMessaging } from 'firebase-admin/messaging';
import { getStorage } from 'firebase-admin/storage';
import {
  auth,
  games,
  products,
  users,
  tickets,
  orders,
  coupons,
  now,
  privateCentralOneConfigDoc,
  providerSync,
  Timestamp,
} from '../config/firebase';
import { centralOneWebhookSecret } from '../config/env';
import { asyncHandler, clientIp, ok, parseBody, parseParams, parseQuery } from '../lib/http';
import { PAGE_LIMIT, paginate } from '../lib/pagination';
import { failedPrecondition, invalidArgument, notFound, providerError } from '../lib/errors';
import {
  normalizeNonDirectPricing,
  resolveNonDirectProfitUsd,
  resolveProductPriceWithRule,
  round,
} from '../lib/money';
import { slugify } from '../lib/ids';
import { normalizeExtraCurrencies } from '../lib/currencyVisual';
import type { NonDirectPricingRule, ProductPricingMode } from '../types/models';
import {
  MAX_DISCOUNT_PERCENT,
  TIER_ORDER,
  appliesNonDirectTieredPricing,
  isStreamingOrAiProduct,
  normalizeLadder,
} from '../lib/tiers';
import { requireAuth, requireStaff, requireAdmin, currentUser } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import * as ordersService from '../services/orders';
import * as usersService from '../services/users';
import * as registrationRequestsService from '../services/registrationRequests';
import * as catalog from '../services/catalog';
import * as couponsService from '../services/coupons';
import * as creatorsService from '../services/creators';
import * as statsService from '../services/stats';
import * as rateService from '../services/rate';
import * as audit from '../services/audit';
import * as notificationsService from '../services/notifications';
import * as pushNotifications from '../services/pushNotifications';
import * as pabilo from '../services/pabilo';
import * as adminPaymentVerifier from '../services/adminPaymentVerifier';
import * as bankContingency from '../services/bankContingency';
import * as centralOne from '../services/centralOne';
import * as providersService from '../services/providers';
import { checkOrderProviderStatus, orderDeliveryDoc } from '../services/dispatch';
import { enqueueCentralOneSync, recordDeletedGame, unrecordDeletedGame } from '../services/centralOneCatalogSync';
import { checkCentralOneMaintenance } from '../services/centralOneMonitor';
import { listEvents } from '../services/orderEvents';
import { getConfig, updateConfig } from '../services/settings';
import { isEffectiveMaintenanceActive } from '../lib/maintenance';
import * as settings from '../services/settings';
import * as bankLedgerService from '../services/bankLedger';
import * as accountInventoryService from '../services/accountInventory';
import * as bcvRatesService from '../services/bcvRates';
import { seedCatalog } from '../seed/catalog.seed';
import * as alertsService from '../services/adminAlerts';
import * as emailService from '../services/email';
import * as orderEmailsService from '../services/orderEmails';
import * as modalsService from '../services/modals';
import * as chatbotService from '../services/chatbot';
import * as reviewsService from '../services/reviews';
import { renderOrderEmail } from '../services/emailTemplates';
import { CENTRAL_ONE_WEBHOOK_URL } from './webhooks.routes';
import {
  getPhoneLookupVariants,
  isGuestWhatsappOrder,
  normalizeWhatsappPhoneE164,
} from '../lib/phone';
import { getWhatsappGuestStatsForOrder } from '../services/whatsappSync';
import { DEFAULT_PLAYER_FIELD } from '../types/models';
import type {
  CentralOneStatus,
  Coupon,
  DispatchCall,
  Order,
  ProviderSync,
  Ticket,
  UserProfile,
} from '../types/models';

export const adminRouter = Router();

function isValidPushTarget(value: string): boolean {
  if (!value) return true;
  if (value.startsWith('/') && !value.startsWith('//')) return true;

  const lower = value.toLowerCase();
  if (
    !lower.startsWith('https://') &&
    !lower.startsWith('http://') &&
    !lower.startsWith('market://') &&
    !lower.startsWith('whatsapp://') &&
    !lower.startsWith('tg://')
  ) {
    return false;
  }

  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
    if (parsed.protocol === 'market:' || parsed.protocol === 'whatsapp:' || parsed.protocol === 'tg:') {
      const prefix = `${parsed.protocol}//`;
      return value.length > prefix.length && Boolean(parsed.hostname || parsed.pathname || parsed.search);
    }
    return false;
  } catch {
    return false;
  }
}

const pushSchema = z.object({
  title: z.string().trim().min(3).max(60),
  body: z.string().trim().min(3).max(220),
  link: z.string().trim().max(500).optional().nullable().refine(
    (value) => !value || isValidPushTarget(value),
    'El enlace debe ser una ruta interna que empiece con / o una URL externa (https://, http://, market://, whatsapp://, tg://).'
  ),
});

adminRouter.post(
  '/push',
  requireAuth,
  requireAdmin,
  rateLimit({ name: 'admin_app_push', max: 5, windowSeconds: 3600 }),
  asyncHandler(async (req, res) => {
    const body = parseBody(req, pushSchema);
    const target = body.link ?? '';
    const messageId = await getMessaging().send({
      topic: 'refill-store-app',
      notification: { title: body.title, body: body.body },
      data: { link: target, route: target, url: target },
      android: {
        priority: 'high',
        notification: {
          channelId: pushNotifications.FCM_ORDERS_CHANNEL_ID,
          color: pushNotifications.FCM_NOTIFICATION_COLOR,
          sound: 'default',
        },
      },
      apns: { payload: { aps: { sound: 'default' } } },
    });

    await audit.record({
      action: 'push.app.sent',
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'push',
      targetId: messageId,
      summary: `Notificación enviada a los usuarios de la app: ${body.title}.`,
      ip: clientIp(req),
    });
    ok(res, { messageId });
  })
);

const adminPushV2Schema = z.object({
  mode: z.enum(['user', 'broadcast']).default('broadcast'),
  target: z.string().trim().max(180).optional().nullable(),
  title: z.string().trim().min(3).max(60),
  body: z.string().trim().min(3).max(220),
  route: z.string().trim().max(500).optional().nullable().refine(
    (value) => !value || isValidPushTarget(value),
    'La ruta debe empezar con / o ser una URL externa válida (https://, http://, market://, whatsapp://, tg://).'
  ),
  link: z.string().trim().max(500).optional().nullable().refine(
    (value) => !value || isValidPushTarget(value),
    'El enlace debe ser una ruta interna que empiece con / o una URL externa (https://, http://, market://, whatsapp://, tg://).'
  ),
});

adminRouter.post(
  '/notifications/push',
  requireAuth,
  requireAdmin,
  rateLimit({ name: 'admin_notifications_push', max: 20, windowSeconds: 3600 }),
  asyncHandler(async (req, res) => {
    const body = parseBody(req, adminPushV2Schema);
    const actor = currentUser(req);
    const destination = body.route?.trim() || body.link?.trim() || null;

    if (body.mode === 'user') {
      const cleanTarget = String(body.target ?? '').trim();
      if (!cleanTarget) {
        throw invalidArgument('Indica el UID, correo o teléfono del cliente.');
      }

      let resolvedUser: {
        uid: string;
        email: string | null;
        displayName: string | null;
        phone: string | null;
      } | null = null;

      if (!cleanTarget.includes('@') && !cleanTarget.startsWith('whatsapp:') && !cleanTarget.includes('/')) {
        const directSnap = await users().doc(cleanTarget).get();
        if (directSnap.exists) {
          const data = directSnap.data() as {
            email?: string | null;
            displayName?: string | null;
            phone?: string | null;
          };
          resolvedUser = {
            uid: directSnap.id,
            email: data.email ?? null,
            displayName: data.displayName ?? null,
            phone: data.phone ?? null,
          };
        }
      }

      if (!resolvedUser) {
        const lookup = await adminPaymentVerifier.lookupCustomer(
          cleanTarget.includes('@') ? { email: cleanTarget } : { phone: cleanTarget }
        );
        if (lookup.found && lookup.user) {
          resolvedUser = {
            uid: lookup.user.uid,
            email: lookup.user.email ?? null,
            displayName: lookup.user.displayName ?? null,
            phone: lookup.user.phone ?? null,
          };
        }
      }

      if (!resolvedUser) {
        throw notFound('No se encontró un cliente con ese UID, correo o teléfono.');
      }

      const notificationId = await notificationsService.notify({
        uid: resolvedUser.uid,
        title: body.title,
        body: body.body,
        type: 'promo',
        link: destination,
      });

      const pushResult = await pushNotifications.sendPushToUser(resolvedUser.uid, {
        title: body.title,
        body: body.body,
        type: 'promo',
        route: destination,
        link: destination,
        notificationId,
      });

      await audit.record({
        action: audit.ACTIONS.PUSH_USER_SENT,
        actorUid: actor.uid,
        actorEmail: actor.email,
        targetType: 'user',
        targetId: resolvedUser.uid,
        summary: `Push enviada al cliente ${resolvedUser.email ?? resolvedUser.uid}: ${body.title}.`,
        data: {
          mode: 'user',
          target: cleanTarget,
          title: body.title,
          route: destination,
          totalTokens: pushResult.totalTokens,
          sentCount: pushResult.sentCount,
          failedCount: pushResult.failedCount,
          cleanedTokens: pushResult.cleanedTokens,
          errorCodes: pushResult.errorCodes ?? {},
        },
        ip: clientIp(req),
      });

      ok(res, {
        mode: 'user',
        targetUser: resolvedUser,
        totalTokens: pushResult.totalTokens,
        sentCount: pushResult.sentCount,
        failedCount: pushResult.failedCount,
        cleanedTokens: pushResult.cleanedTokens,
        errorCodes: pushResult.errorCodes ?? {},
      });
      return;
    }

    const pushResult = await pushNotifications.sendBroadcastPush({
      title: body.title,
      body: body.body,
      type: 'promo',
      route: destination,
      link: destination,
    });

    await audit.record({
      action: audit.ACTIONS.PUSH_BROADCAST_SENT,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'push',
      targetId: 'broadcast',
      summary: `Push broadcast enviada: ${body.title} (${pushResult.sentCount}/${pushResult.totalTokens} tokens).`,
      data: {
        mode: 'broadcast',
        title: body.title,
        route: destination,
        totalTokens: pushResult.totalTokens,
        sentCount: pushResult.sentCount,
        failedCount: pushResult.failedCount,
        cleanedTokens: pushResult.cleanedTokens,
        errorCodes: pushResult.errorCodes ?? {},
      },
      ip: clientIp(req),
    });

    ok(res, {
      mode: 'broadcast',
      totalTokens: pushResult.totalTokens,
      sentCount: pushResult.sentCount,
      failedCount: pushResult.failedCount,
      cleanedTokens: pushResult.cleanedTokens,
      errorCodes: pushResult.errorCodes ?? {},
    });
  })
);

adminRouter.use(requireAuth, requireStaff);

const idParam = z.object({ id: z.string().min(1) });

// ===========================================================================
// Dashboard
// ===========================================================================

adminRouter.get(
  '/overview',
  asyncHandler(async (req, res) => {
    const { days } = parseQuery(
      req,
      z.object({ days: z.coerce.number().int().min(1).max(90).default(30) })
    );

    const [totals, previousTotals, series, counters, config] = await Promise.all([
      statsService.getTotals(days),
      // Periodo anterior del mismo largo, para calcular la variación.
      statsService.getTotals(days * 2),
      statsService.getSeries(days),
      statsService.getLiveCounters(),
      getConfig(),
    ]);

    const previous = {
      revenueUsd: round(previousTotals.revenueUsd - totals.revenueUsd, 2),
      orders: previousTotals.orders - totals.orders,
      profitUsd: round(previousTotals.profitUsd - totals.profitUsd, 2),
    };

    const change = (current: number, before: number) =>
      before > 0 ? round(((current - before) / before) * 100, 1) : current > 0 ? 100 : 0;

    ok(res, {
      days,
      totals,
      counters,
      series,
      trends: {
        revenue: change(totals.revenueUsd, previous.revenueUsd),
        orders: change(totals.orders, previous.orders),
        profit: change(totals.profitUsd, previous.profitUsd),
      },
      rate: config.rate,
      maintenanceMode: isEffectiveMaintenanceActive(config),
    });
  })
);

/**
 * Estado de las integraciones externas.
 *
 * Incluye el saldo de la cuenta de revendedor: si se agota, todas las recargas
 * automáticas empiezan a fallar y hasta ahora no había forma de verlo desde el
 * panel —había que deducirlo de las órdenes rotas—.
 */
adminRouter.get(
  '/providers/status',
  asyncHandler(async (_req, res) => {
    const [coBalance, pabiloHealth] = await Promise.all([
      centralOne.isCentralOneConfigured() ? centralOne.getBalance() : Promise.resolve(null),
      pabilo.checkAccount(),
    ]);

    ok(res, {
      pabilo: pabiloHealth,
      centralone: centralOneStatus(coBalance),
    });
  })
);

// ---------------------------------------------------------------------------
// Proveedores dinámicos (builtIn + colección `providers/`)
// ---------------------------------------------------------------------------

const createProviderSchema = z.object({
  id: z.string().trim().min(2).max(40).optional(),
  name: z.string().trim().min(2).max(60),
  dispatchMode: z.enum(['api_central_one', 'manual']).optional().default('manual'),
  active: z.boolean().optional().default(true),
  notes: z.string().trim().max(300).nullable().optional(),
});

const updateProviderSchema = z.object({
  name: z.string().trim().min(2).max(60).optional(),
  active: z.boolean().optional(),
  notes: z.string().trim().max(300).nullable().optional(),
  dispatchMode: z.enum(['api_central_one', 'manual']).optional(),
});

adminRouter.get(
  '/providers',
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const list = await providersService.listProviders({ forceRefresh: true });
    ok(res, { providers: list });
  })
);

adminRouter.post(
  '/providers',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, createProviderSchema);
    const created = await providersService.createProvider(body);
    await audit.record({
      action: audit.ACTIONS.CONFIG_UPDATED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'provider',
      targetId: created.id,
      summary: `Proveedor personalizado creado: ${created.name} (${created.id}, modo ${created.dispatchMode}).`,
      ip: clientIp(req),
    });
    ok(res, { provider: created }, 201);
  })
);

adminRouter.patch(
  '/providers/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(req, updateProviderSchema);
    const updated = await providersService.updateProvider(id, body);
    await audit.record({
      action: audit.ACTIONS.CONFIG_UPDATED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'provider',
      targetId: updated.id,
      summary: `Proveedor actualizado: ${updated.name} (${updated.id}, activo: ${updated.active}).`,
      data: body,
      ip: clientIp(req),
    });
    ok(res, { provider: updated });
  })
);

adminRouter.delete(
  '/providers/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    await providersService.deleteProvider(id);
    ok(res, { deleted: false });
  })
);

/** Bloque `centralone` del estado: el saldo retenido es lo que está en pedidos en curso. */
function centralOneStatus(
  result: Awaited<ReturnType<typeof centralOne.getBalance>> | null
): CentralOneStatus {
  if (!result) {
    return { configured: false, reachable: false, balanceUsd: null, heldUsd: null, message: 'Sin API key.' };
  }
  if (!result.ok) {
    return { configured: true, reachable: false, balanceUsd: null, heldUsd: null, message: result.message };
  }
  return {
    configured: true,
    reachable: true,
    balanceUsd: result.balance.availableUsd,
    heldUsd: result.balance.heldUsd,
    message: null,
  };
}

/** Fecha guardada (`Timestamp`) en ISO para el panel; `null` si no hay. */
function isoOrNull(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  const toDate = (value as { toDate?: () => Date }).toDate;
  return typeof toDate === 'function' ? toDate.call(value).toISOString() : null;
}

/**
 * Cuenta de Central One para la pantalla de configuración: saldo, el webhook
 * que tiene registrado el portal frente al que esperamos, y sus últimas
 * entregas. Tres llamadas en paralelo que nunca lanzan: si una falla, el panel
 * muestra el resto y el motivo.
 */
adminRouter.get(
  '/providers/centralone/account',
  asyncHandler(async (_req, res) => {
    const configured = centralOne.isCentralOneConfigured();
    const [balance, webhook, deliveries, state] = await Promise.all([
      configured ? centralOne.getBalance() : Promise.resolve(null),
      configured ? centralOne.getWebhook() : Promise.resolve(null),
      configured ? centralOne.listWebhookDeliveries(10) : Promise.resolve(null),
      privateCentralOneConfigDoc().get(),
    ]);
    const missingKey = 'Falta la API key de Central One (CENTRAL_ONE_API_KEY).';

    ok(res, {
      balance: balance?.ok ? balance.balance : null,
      balanceError: !balance ? missingKey : balance.ok ? null : balance.message,
      webhook: {
        expectedUrl: CENTRAL_ONE_WEBHOOK_URL,
        // Sólo si existe, nunca el valor: el secreto no sale de Secret Manager.
        secretConfigured: centralOneWebhookSecret() !== null,
        lastWebhookAt: isoOrNull(state.data()?.lastWebhookAt),
        registered: webhook?.ok ? webhook.webhook : null,
        registeredError: !webhook ? missingKey : webhook.ok ? null : webhook.message,
      },
      deliveries: deliveries?.ok ? deliveries.deliveries : [],
      deliveriesError: !deliveries ? missingKey : deliveries.ok ? null : deliveries.message,
    });
  })
);

/**
 * Pide a Central One que mande un `webhook.test` a la URL registrada. El
 * proveedor permite 5 por hora a toda la cuenta: el límite es global, no por
 * admin, para no gastarlos entre varios.
 */
adminRouter.post(
  '/providers/centralone/webhook/test',
  requireAdmin,
  rateLimit({
    name: 'admin_centralone_webhook_test',
    max: 5,
    windowSeconds: 3600,
    keyResolver: () => 'global',
    message: 'Central One sólo permite 5 avisos de prueba por hora.',
  }),
  asyncHandler(async (req, res) => {
    if (!centralOne.isCentralOneConfigured()) {
      throw failedPrecondition('Falta la API key de Central One (CENTRAL_ONE_API_KEY).');
    }
    const result = await centralOne.testWebhook();
    await audit.record({
      action: audit.ACTIONS.CENTRAL_ONE_WEBHOOK_TESTED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'provider',
      targetId: 'centralone',
      summary: result.ok
        ? 'Aviso de prueba del webhook de Central One solicitado.'
        : `Central One rechazó el aviso de prueba: ${result.message}`,
      ip: clientIp(req),
    });
    if (!result.ok) throw providerError(result.message, { code: result.code });
    ok(res, { ok: true, message: result.message });
  })
);

/** `providerSync/{id}` con las fechas en ISO, como lo pinta el historial. */
function toSyncRun(id: string, data: FirebaseFirestore.DocumentData) {
  return {
    id,
    provider: 'centralone' as const,
    status: data.status as ProviderSync['status'],
    trigger: data.trigger as ProviderSync['trigger'],
    actorUid: (data.actorUid as string | null | undefined) ?? null,
    createdAt: isoOrNull(data.createdAt),
    startedAt: isoOrNull(data.startedAt),
    finishedAt: isoOrNull(data.finishedAt),
    summary: (data.summary as ProviderSync['summary'] | undefined) ?? null,
    error: (data.error as string | null | undefined) ?? null,
  };
}

/**
 * Encola una sincronización del catálogo de Central One (202). No sincroniza
 * aquí: el catálogo son ~5 MB y miles de escrituras, que no caben en los 60 s
 * de una petición de Hosting. Crear el doc dispara `runCentralOneSync`.
 * 409 si ya hay una en cola o corriendo que no esté muerta.
 */
adminRouter.post(
  '/providers/centralone/sync',
  requireAdmin,
  rateLimit({ name: 'admin_centralone_sync', max: 6, windowSeconds: 3600 }),
  asyncHandler(async (req, res) => {
    if (!centralOne.isCentralOneConfigured()) {
      throw failedPrecondition('Falta la API key de Central One (CENTRAL_ONE_API_KEY).');
    }
    const actor = currentUser(req);
    // Comprobar y encolar van juntos en una transacción (compartida con el
    // cron): dos clics o un clic a la vez que el cron no encolan dos syncs.
    const queued = await enqueueCentralOneSync({ trigger: 'admin', actorUid: actor.uid });
    if (!queued.ok) {
      throw failedPrecondition('Ya hay una sincronización de Central One en curso.', { syncId: queued.activeId });
    }
    const ref = { id: queued.id };

    await audit.record({
      action: audit.ACTIONS.CENTRAL_ONE_SYNC_REQUESTED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'catalog',
      targetId: ref.id,
      summary: 'Sincronización del catálogo de Central One solicitada.',
      ip: clientIp(req),
    });

    ok(res, { syncId: ref.id }, 202);
  })
);

/** Últimas 10 sincronizaciones (cron y panel), la más reciente primero. */
adminRouter.get(
  '/providers/centralone/sync/history',
  asyncHandler(async (_req, res) => {
    const snap = await providerSync().orderBy('createdAt', 'desc').limit(10).get();
    ok(res, { items: snap.docs.map((doc) => toSyncRun(doc.id, doc.data())) });
  })
);

/** Top de productos del periodo, resuelto contra el catálogo. */
adminRouter.get(
  '/top-products',
  asyncHandler(async (req, res) => {
    const { days, limit } = parseQuery(
      req,
      z.object({
        days: z.coerce.number().int().min(1).max(90).default(30),
        limit: z.coerce.number().int().min(1).max(20).default(8),
      })
    );

    const totals = await statsService.getTotals(days);
    const catalogProducts = await catalog.listProducts();
    const byId = new Map(catalogProducts.map((product) => [product.id, product]));

    const top = Object.entries(totals.byProduct)
      .map(([productId, value]) => ({
        productId,
        name: byId.get(productId)?.name ?? productId,
        gameId: byId.get(productId)?.gameId ?? null,
        orders: value.orders,
        revenueUsd: round(value.revenueUsd, 2),
        costUsd: round(value.costUsd ?? 0, 2),
        profitUsd: round(value.profitUsd ?? 0, 2),
      }))
      // Se ordena por GANANCIA, no por facturación: lo que interesa saber es
      // qué producto deja más, no cuál mueve más dinero. Un paquete grande
      // factura mucho y deja poco.
      .sort((a, b) => b.profitUsd - a.profitUsd)
      .slice(0, limit);

    ok(res, { products: top, byGame: totals.byGame });
  })
);

// ===========================================================================
// Órdenes
// ===========================================================================

const adminOrdersQuery = z.object({
  limit: z.coerce.number().int().min(PAGE_LIMIT.min).max(PAGE_LIMIT.max).default(PAGE_LIMIT.default),
  cursor: z.string().max(400).optional(),
  status: z.string().optional(),
  gameId: z.string().optional(),
  fulfillment: z.enum(['auto', 'manual']).optional(),
  playerId: z.string().optional(),
  uid: z.string().optional(),
});

adminRouter.get(
  '/orders',
  asyncHandler(async (req, res) => {
    const query = parseQuery(req, adminOrdersQuery);

    const page = await ordersService.listOrdersPage({
      uid: query.uid,
      gameId: query.gameId,
      fulfillment: query.fulfillment,
      playerId: query.playerId,
      status: query.status
        ? (query.status.split(',') as Parameters<typeof ordersService.listOrders>[0]['status'])
        : undefined,
      limit: query.limit,
      cursor: query.cursor,
      withTotal: true,
    });

    ok(res, { orders: page.items, nextCursor: page.nextCursor, total: page.total });
  })
);

/** Búsqueda por código de orden, ID de jugador, referencia o teléfono. */
adminRouter.get(
  '/orders/search',
  asyncHandler(async (req, res) => {
    const { q } = parseQuery(req, z.object({ q: z.string().trim().min(3).max(40) }));
    const term = q.trim();
    const normalizedPhone = normalizeWhatsappPhoneE164(term);
    const phoneVariants = getPhoneLookupVariants(term).slice(0, 10);

    const queries: Array<Promise<FirebaseFirestore.QuerySnapshot>> = [
      orders().where('code', '==', term.toUpperCase()).limit(10).get(),
      orders().where('playerId', '==', term).orderBy('createdAt', 'desc').limit(10).get(),
      orders()
        .where('payment.reference', '==', term.replace(/\D/g, ''))
        .limit(10)
        .get(),
    ];
    if (normalizedPhone) {
      queries.push(
        orders().where('customerPhoneNormalized', '==', normalizedPhone).limit(20).get()
      );
    }
    if (phoneVariants.length > 0) {
      queries.push(orders().where('clienteContacto', 'in', phoneVariants).limit(20).get());
    }

    const snapshots = await Promise.all(queries.map((p) => p.catch(() => null)));

    const found = new Map<string, Order>();
    for (const snap of snapshots) {
      if (!snap) continue;
      snap.docs.forEach((doc) => found.set(doc.id, { id: doc.id, ...doc.data() } as Order));
    }

    ok(res, { orders: Array.from(found.values()) });
  })
);

adminRouter.get(
  '/orders/:id',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const [order, events] = await Promise.all([ordersService.getOrder(id), listEvents(id)]);
    const isGuest = isGuestWhatsappOrder(order);
    const [profile, guestCustomerStats, game, delivery] = await Promise.all([
      isGuest ? Promise.resolve(null) : usersService.getProfileOrNull(order.uid),
      isGuest ? getWhatsappGuestStatsForOrder(order) : Promise.resolve(null),
      catalog.getGame(order.gameId).catch(() => null),
      orderDeliveryDoc(id)
        .get()
        .catch(() => null),
    ]);
    // El despacho guarda los códigos de cada llamada aparte del doc de la orden
    // (el cliente puede leer la orden entera); el panel los ve aquí.
    const callCodes = (delivery?.data()?.callCodes ?? {}) as Record<string, string[]>;
    if (order.dispatch?.calls?.length && Object.keys(callCodes).length > 0) {
      order.dispatch.calls = order.dispatch.calls.map((call) =>
        call.deliveredCodes?.length || !callCodes[String(call.index)]?.length
          ? call
          : { ...call, deliveredCodes: callCodes[String(call.index)] }
      );
    }

    ok(res, {
      order,
      events,
      customer: profile,
      guestCustomerStats,
      // Sin esto, una orden de Mobile Legends mostraría `zoneId: 2345` con la
      // clave interna en lugar de «Zone ID».
      playerFieldLabels:
        order.orderType === 'steam_gift'
          ? [
              { key: 'steamFriendCode', label: 'Código de Amigo Steam', sensitive: false },
              { key: 'steamAppId', label: 'AppID Steam', sensitive: false },
            ]
          : game
            ? catalog.resolvePlayerFields(game).map((field) => ({
                key: field.key,
                label: field.label,
                sensitive: field.sensitive,
              }))
            : [],
    });
  })
);

adminRouter.post(
  '/orders/:id/check-provider-status',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const result = await checkOrderProviderStatus(id, currentUser(req).uid);
    ok(res, result);
  })
);

adminRouter.post(
  '/orders/:id/retry',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const order = await ordersService.retryDispatch(currentUser(req), id);
    ok(res, { order });
  })
);

adminRouter.post(
  '/orders/:id/retry-call',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const { callIndex } = parseBody(req, z.object({ callIndex: z.number().int().min(0) }));
    const result = await ordersService.retryDispatchCall(currentUser(req), id, callIndex);
    ok(res, result);
  })
);

adminRouter.post(
  '/orders/:id/complete',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const { note, itemId } = parseBody(
      req,
      z.object({
        note: z.string().trim().max(300).optional(),
        itemId: z.string().trim().min(1).max(40).optional(),
      })
    );
    const order = itemId
      ? await ordersService.completeCartItem(currentUser(req), id, itemId, note ?? null)
      : await ordersService.markCompleted(currentUser(req), id, note ?? null);
    ok(res, { order });
  })
);

adminRouter.post(
  '/orders/:id/items/:itemId/complete',
  asyncHandler(async (req, res) => {
    const { id, itemId } = parseParams(
      req,
      z.object({ id: z.string().min(1), itemId: z.string().trim().min(1).max(40) })
    );
    const { note } = parseBody(req, z.object({ note: z.string().trim().max(300).optional() }));
    const order = await ordersService.completeCartItem(currentUser(req), id, itemId, note ?? null);
    ok(res, { order });
  })
);

adminRouter.post(
  '/orders/:id/refund',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(
      req,
      z.object({
        toWallet: z.boolean().default(true),
        note: z.string().trim().max(300).optional(),
      })
    );
    const order = await ordersService.refundOrder(
      id,
      body.note ?? 'Reembolsado por el administrador',
      {
        actor: currentUser(req),
        toWallet: body.toWallet,
      }
    );
    ok(res, { order });
  })
);

adminRouter.post(
  '/orders/:id/note',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const { note } = parseBody(req, z.object({ note: z.string().trim().max(1000) }));
    const order = await ordersService.setAdminNote(currentUser(req), id, note);
    ok(res, { order });
  })
);

adminRouter.post(
  '/orders/:id/send-test-email',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(
      req,
      z.object({
        toEmail: z
          .string()
          .trim()
          .email('Debes indicar un correo electrónico válido.')
          .max(160),
        template: z
          .enum(['auto', 'gift_card_code', 'payment_verified', 'delivered', 'dispatch_failed'])
          .default('auto'),
      })
    );
    const result = await orderEmailsService.sendTestOrderEmail({
      orderId: id,
      toEmail: body.toEmail,
      template: body.template,
    });
    if (!result.sent) {
      res.status(502).json({
        ok: false,
        error: {
          code: 'EMAIL_SEND_FAILED',
          message: result.reason ?? 'No se pudo enviar el correo de prueba.',
        },
      });
      return;
    }
    await audit.record({
      action: audit.ACTIONS.CONFIG_UPDATED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'order',
      targetId: id,
      summary: `Correo de prueba (${result.templateUsed}) enviado a ${body.toEmail} sin alterar la orden.`,
      ip: clientIp(req),
    });
    ok(res, {
      sent: true,
      toEmail: body.toEmail,
      templateUsed: result.templateUsed,
      subject: result.subject,
      messageId: result.messageId,
    });
  })
);

/** Neutraliza fórmulas de hoja de cálculo y escapa caracteres CSV. */
export function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Exportación CSV del periodo indicado. */
adminRouter.get(
  '/orders/export/csv',
  asyncHandler(async (req, res) => {
    const { limit } = parseQuery(
      req,
      z.object({ limit: z.coerce.number().int().min(1).max(2000).default(500) })
    );

    const list = await ordersService.listOrders({ limit });
    const header = [
      'codigo',
      'fecha',
      'estado',
      'juego',
      'producto',
      'modalidad',
      'id_jugador',
      'cliente',
      'referencia',
      'total_usd',
      'total_bs',
      'tasa',
      'costo_usd',
      'utilidad_usd',
    ].join(',');

    const rows = list.map((order) =>
      [
        order.code,
        order.createdAt.toDate().toISOString(),
        order.status,
        order.gameName,
        order.productName,
        order.fulfillment,
        order.playerId,
        order.user?.email ?? order.customerPhoneNormalized ?? order.clienteContacto ?? '',
        order.payment.reference ?? '',
        order.pricing.totalUsd,
        order.pricing.totalBs,
        order.pricing.rate,
        order.pricing.costUsd,
        order.pricing.profitUsd,
      ]
        .map(escapeCsvCell)
        .join(',')
    );

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="ordenes-refill-store.csv"');
    // BOM para que Excel abra los acentos correctamente.
    res.send(`\uFEFF${[header, ...rows].join('\n')}`);
  })
);

// ===========================================================================
// Catálogo — juegos
// ===========================================================================

adminRouter.get(
  '/games',
  asyncHandler(async (_req, res) => {
    const list = await catalog.listGames();
    ok(res, { games: list.map(catalog.toPublicGame) });
  })
);

/**
 * Un campo del formulario de compra.
 *
 * El proveedor sólo acepta dos identificadores (`player_id` y `player_id2`),
 * así que ese es el techo de campos que pueden viajar al API; los demás se
 * admiten con `providerField: null` para las entregas manuales (correo y clave
 * de Roblox o CoD, que las gestiona una persona).
 */
const playerFieldSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, 'La clave del campo sólo admite letras, números y guion bajo.'),
  // Topes holgados: la sync de Central One genera etiquetas con el texto del
  // proveedor y, en las listas cerradas, un patrón `^(a|b|…)$` con todas las
  // opciones. Con los topes viejos (40/200) un juego así no se podía guardar
  // desde el panel ni para activarlo, y la sync regenera el patrón cada hora.
  label: z.string().trim().min(1).max(80),
  pattern: z.string().trim().min(1).max(8000),
  help: z.string().trim().max(200).default(''),
  placeholder: z.string().trim().max(60).default(''),
  // `select` lo crea la sincronización de Central One para los campos que el
  // proveedor declara como lista cerrada (servidor, región…).
  type: z.enum(['text', 'number', 'email', 'password', 'select']).default('text'),
  options: z
    .array(z.object({ value: z.string().trim().min(1).max(200), label: z.string().trim().min(1).max(200) }))
    .max(500)
    .optional(),
  providerField: z.enum(['player_id', 'player_id2']).nullable().default(null),
  required: z.boolean().default(true),
  sensitive: z.boolean().default(false),
});

const extraCurrencySchema = z.object({
  key: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(40),
  imageUrl: z.string().trim().max(500).nullable().optional(),
  emoji: z.string().trim().max(12).nullable().optional(),
  keywords: z.array(z.string().trim().max(40)).max(12).optional(),
});

const gameSchema = z.object({
  name: z.string().trim().min(2).max(120),
  shortName: z.string().trim().min(2).max(120).optional(),
  apiGameId: z.union([z.coerce.number().int(), z.string().trim().min(1).max(100)]),
  apiGameType: z.string().trim().min(1).max(40),
  provider: z.string().trim().min(2).max(40).optional(),
  providerFamily: z.enum(['topup', 'gift_card', 'game_key', 'streaming', 'ia']).optional(),
  loyaltyDiscountGroup: z.enum(['direct_game', 'other']).nullable().optional(),
  requiresPlayerData: z.boolean().optional(),
  currencyLabel: z.string().trim().min(1).max(30),
  currencyIcon: z.string().trim().max(8).optional(),
  currencyIconUrl: z.string().trim().max(500).optional(),
  extraCurrencies: z.array(extraCurrencySchema).max(12).optional(),
  // Vacío sólo para gift cards y keys, que no piden datos del jugador.
  // Central One puede pedir más de tres datos (la sync no los recorta).
  playerFields: z.array(playerFieldSchema).max(10).optional(),
  validatesPlayerId: z.boolean().optional(),
  playerIdLabel: z.string().trim().min(2).max(80).optional(),
  playerIdPattern: z.string().trim().min(2).max(8000).optional(),
  playerIdHelp: z.string().trim().max(200).optional(),
  howToFindId: z.array(z.string().max(200)).max(6).optional(),
  logoUrl: z.string().trim().max(500).optional(),
  coverUrl: z.string().trim().max(500).optional(),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  accentColorSecondary: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  active: z.boolean().optional(),
  sortOrder: z.coerce.number().int().min(0).max(999).optional(),
});

/** Un patrón de ID mal escrito rompería el checkout: se valida al guardar. */
function assertValidPattern(pattern?: string) {
  if (!pattern) return;
  try {
    new RegExp(pattern);
  } catch {
    throw invalidArgument('El patrón de validación del ID no es una expresión regular válida.');
  }
}

type PlayerFieldInput = z.infer<typeof playerFieldSchema>;

/**
 * Valida la lista de campos de un juego.
 *
 * Tres reglas que, de saltárselas, dejan el juego imposible de despachar:
 * exactamente un campo tiene que ser `player_id`, no puede haber dos con la
 * misma clave, y cada patrón tiene que compilar.
 */
function assertValidPlayerFields(fields?: PlayerFieldInput[]) {
  if (!fields || fields.length === 0) return;

  const keys = new Set<string>();
  let primaries = 0;
  let secondaries = 0;

  for (const field of fields) {
    if (keys.has(field.key)) {
      throw invalidArgument(`Hay dos campos con la clave «${field.key}».`);
    }
    keys.add(field.key);
    assertValidPattern(field.pattern);
    // Un `select` sin opciones dejaría al comprador sin nada que elegir.
    if (field.type === 'select' && (!field.options || field.options.length === 0)) {
      throw invalidArgument(`El campo «${field.key}» es una lista y necesita al menos una opción.`);
    }

    if (field.providerField === 'player_id') primaries += 1;
    if (field.providerField === 'player_id2') secondaries += 1;
  }

  if (primaries !== 1) {
    throw invalidArgument(
      'Exactamente un campo debe enviarse como «player_id»: es el identificador principal que exige el proveedor.'
    );
  }
  if (secondaries > 1) {
    throw invalidArgument('El proveedor sólo admite un campo «player_id2» (Zone ID).');
  }
}

/**
 * Mantiene sincronizados los campos sueltos heredados con `playerFields[0]`.
 *
 * Todavía hay pantallas y órdenes viejas que leen `playerIdLabel`; si sólo se
 * actualizara la lista nueva, esas mostrarían la etiqueta anterior.
 */
function legacyIdFields(fields?: PlayerFieldInput[]): Record<string, unknown> {
  const primary = fields?.find((field) => field.providerField === 'player_id') ?? fields?.[0];
  if (!primary) return {};

  return {
    playerIdLabel: primary.label,
    playerIdPattern: primary.pattern,
    playerIdHelp: primary.help,
  };
}

adminRouter.post(
  '/games',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, gameSchema.extend({ id: z.string().trim().max(40).optional() }));
    assertValidPattern(body.playerIdPattern);
    assertValidPlayerFields(body.playerFields);

    const requestedProvider = body.provider ?? 'manual';
    const { storageId: provider, provider: resolvedProvider } =
      await providersService.assertActiveProvider(requestedProvider);
    const isCentralOne = providersService.isCentralOneProvider(provider);
    const providerFamily = body.providerFamily ?? 'topup';
    // Central One sólo vende recargas y gift cards: no hay keys de juego.
    if (isCentralOne && providerFamily === 'game_key') {
      throw invalidArgument('Central One no vende keys de juego: usa recarga o gift card.');
    }
    const requiresPlayerData = body.requiresPlayerData ?? (providerFamily !== 'gift_card' && providerFamily !== 'game_key');
    if (requiresPlayerData && body.playerFields?.length === 0) {
      throw invalidArgument('Agrega al menos un dato que se le pida al comprador.');
    }

    // Los juegos de Central One usan prefijo `co-<familia>-` para las consultas
    // indexadas; los manuales/personalizados conservan un slug limpio.
    const slug = slugify(body.id || body.name);
    const prefix = isCentralOne ? `co-${providerFamily}-` : '';
    const id = prefix && !slug.startsWith(prefix) ? `${prefix}${slug}` : slug;
    const existing = await games().doc(id).get();
    if (existing.exists) throw failedPrecondition('Ya existe un juego con ese identificador.');

    const playerFields = !requiresPlayerData ? [] : body.playerFields ?? [
      {
        ...DEFAULT_PLAYER_FIELD,
        label: body.playerIdLabel ?? DEFAULT_PLAYER_FIELD.label,
        pattern: body.playerIdPattern ?? DEFAULT_PLAYER_FIELD.pattern,
        help: body.playerIdHelp ?? DEFAULT_PLAYER_FIELD.help,
      },
    ];

    const timestamp = now();
    await games().doc(id).set({
      name: body.name,
      shortName: body.shortName ?? body.name,
      apiGameId: body.apiGameId,
      apiGameType: body.apiGameType,
      provider,
      providerFamily,
      requiresPlayerData,
      manual: true,
      productCount: 0,
      minPriceUsd: null,
      currencyLabel: body.currencyLabel,
      currencyIcon: body.currencyIcon ?? '🎮',
      currencyIconUrl: body.currencyIconUrl ?? '',
      extraCurrencies: body.extraCurrencies
        ? normalizeExtraCurrencies(body.extraCurrencies, { onDuplicate: 'throw' })
        : [],
      playerFields,
      // Sólo Free Fire valida el ID contra el juego; el resto acepta cualquier
      // número. Se asume lo conservador y la tienda pedirá confirmarlo.
      validatesPlayerId: body.validatesPlayerId ?? false,
      ...legacyIdFields(playerFields),
      howToFindId: body.howToFindId ?? [],
      logoUrl: body.logoUrl ?? '',
      coverUrl: body.coverUrl ?? '',
      accentColor: body.accentColor ?? '#7C3AED',
      accentColorSecondary: body.accentColorSecondary ?? '#22D3EE',
      active: body.active ?? true,
      sortOrder: body.sortOrder ?? 99,
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    await audit.record({
      action: audit.ACTIONS.GAME_CREATED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'game',
      targetId: id,
      summary: `Juego creado manualmente: ${body.name} (${resolvedProvider.id}/${providerFamily}).`,
      ip: clientIp(req),
    });

    await unrecordDeletedGame(id);
    catalog.invalidateCatalogCache();
    ok(res, { game: await catalog.getGame(id) }, 201);
  })
);

adminRouter.patch(
  '/games/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(req, gameSchema.omit({ providerFamily: true }).partial());
    assertValidPattern(body.playerIdPattern);
    assertValidPlayerFields(body.playerFields);

    const current = await catalog.getGame(id);
    const patch: Record<string, unknown> = { ...body };
    if (body.extraCurrencies !== undefined) {
      patch.extraCurrencies = normalizeExtraCurrencies(body.extraCurrencies, { onDuplicate: 'throw' });
    }
    if (body.provider !== undefined) {
      const requestedCanonical = providersService.normalizeProviderId(body.provider);
      const currentCanonical = providersService.normalizeProviderId(current.provider);
      if (requestedCanonical !== currentCanonical) {
        if (current.providerSyncedAt) {
          throw failedPrecondition('No se puede cambiar el proveedor de un juego sincronizado automáticamente.');
        }
        const { storageId } = await providersService.assertActiveProvider(body.provider);
        patch.provider = storageId;
      } else {
        delete patch.provider;
      }
    }
    // Encender o apagar a mano es una decisión del admin que manda sobre el
    // motivo con que lo ocultó la sincronización: sin borrar `hiddenReason`,
    // la próxima sync podría volver a mostrar un juego que el admin apagó.
    const adminToggled = body.active !== undefined && body.active !== current.active;
    await games()
      .doc(id)
      .set(
        {
          ...patch,
          ...legacyIdFields(body.playerFields),
          ...(adminToggled ? { hiddenReason: null } : {}),
          updatedAt: now(),
        },
        // `merge` fusiona mapas pero REEMPLAZA arrays, que es justo lo que hace
        // falta: quitar un campo del juego tiene que quitarlo de verdad.
        { merge: true }
      );

    await audit.record({
      action: audit.ACTIONS.GAME_UPDATED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'game',
      targetId: id,
      summary: `Juego actualizado: ${id}.`,
      data: body,
      ip: clientIp(req),
    });

    catalog.invalidateCatalogCache();
    ok(res, { game: await catalog.getGame(id) });
  })
);

adminRouter.delete(
  '/games/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);

    const result = await catalog.deleteGameCascade(id);
    await recordDeletedGame(id);

    await audit.record({
      action: audit.ACTIONS.GAME_DELETED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'game',
      targetId: id,
      summary: `Juego eliminado: ${result.gameName} (${result.deletedProducts} paquetes eliminados).`,
      data: {
        gameId: id,
        gameName: result.gameName,
        deletedProductsCount: result.deletedProducts,
      },
      ip: clientIp(req),
    });

    ok(res, { deleted: true, deletedProducts: result.deletedProducts });
  })
);

// ===========================================================================
// Catálogo — productos
// ===========================================================================

/**
 * Catálogo del panel.
 *
 * No lleva cursor a propósito: es un catálogo acotado —hoy 63 productos, y cada
 * juego ronda la docena— que la pantalla ordena y filtra en el navegador. Partirlo
 * en páginas rompería ese filtrado sin ahorrar nada apreciable. El tope existe
 * como red de seguridad por si algún día crece de verdad.
 */
adminRouter.get(
  '/products',
  asyncHandler(async (req, res) => {
    const { gameId, limit } = parseQuery(
      req,
      z.object({
        gameId: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(500).default(300),
      })
    );

    const products = await catalog.listProducts({ gameId });
    ok(res, {
      products: products.slice(0, limit),
      total: products.length,
      truncated: products.length > limit,
    });
  })
);

/** Claves que pide Central One (`player_id`, `server_id`…), tal como las nombra su catálogo. */
const targetFieldsSchema = z.array(z.string().trim().min(1).max(60)).max(10);

const productSchema = z.object({
  gameId: z.string().min(1),
  sku: z.string().trim().min(2).max(40),
  // Nombre y descripción de las ofertas de Central One salen tal cual del
  // proveedor: con topes más cortos no se podían editar desde el panel.
  name: z.string().trim().min(2).max(160),
  description: z.string().trim().max(2000).optional(),
  fulfillment: z.enum(['auto', 'manual']),
  kind: z.enum(['package', 'combo', 'special', 'level_up']),
  provider: z.string().trim().min(2).max(40).optional(),
  manualFlow: z.enum(['notify', 'whatsapp', 'phone']).optional(),
  amount: z.coerce.number().int().min(0),
  bonus: z.coerce.number().int().min(0),
  costUsd: z.coerce.number().min(0).max(10_000),
  priceUsd: z.coerce.number().min(0.01).max(10_000),
  pricingMode: z.enum(['markup_pct', 'fixed_profit_usd', 'non_direct_tiered_profit']).optional(),
  fixedProfitUsd: z.coerce.number().min(0).max(10_000).nullable().optional(),
  loyaltyDiscountGroup: z.enum(['direct_game', 'other']).nullable().optional(),
  compareAtUsd: z.coerce.number().min(0).max(10_000).nullable().optional(),
  calls: z
    .array(
      z.object({
        // Los IDs de oferta pueden ser numéricos o alfanuméricos.
        packageId: z.union([z.coerce.number().int(), z.string().trim().min(1).max(120)]),
        quantity: z.coerce.number().int().min(1).max(10),
        // Permite sacar un paquete suelto de otra «tienda» del proveedor.
        providerGameId: z
          .union([z.coerce.number().int(), z.string().trim().min(1).max(100)])
          .nullable()
          .optional(),
        provider: z.string().trim().min(2).max(40).optional(),
        // Claves de `target_payload` de Central One; `[]` = gift card.
        targetFields: targetFieldsSchema.optional(),
      })
    )
    .max(10)
    .optional(),
  targetFields: targetFieldsSchema.optional(),
  // `false` explícito libera un precio fijado a mano (D6).
  priceLocked: z.boolean().optional(),
  // Ofertas de la sync de Central One: apagar/encender a mano de forma
  // explícita, aunque `active` no cambie (una agotada que el admin quiere
  // dejar apagada para siempre).
  adminDisabled: z.boolean().optional(),
  imageUrl: z.string().trim().max(500).optional(),
  badge: z.string().trim().max(20).nullable().optional(),
  active: z.boolean().optional(),
  featured: z.boolean().optional(),
  // La sync ordena las recargas por cantidad (22.500 Robux → 22500).
  sortOrder: z.coerce.number().int().min(0).max(9_999_999).optional(),
  stock: z.coerce.number().int().min(0).nullable().optional(),
  deliveryEtaMinutes: z.coerce.number().int().min(1).max(1440).optional(),
});

/** Un producto automático sin llamadas configuradas no se puede despachar. */
function assertCallsConsistent(input: {
  fulfillment: 'auto' | 'manual' | 'instant_inventory';
  calls?: Array<{ packageId: number | string; quantity: number }>;
}) {
  if (input.fulfillment === 'auto' && (!input.calls || input.calls.length === 0)) {
    throw invalidArgument(
      'Un producto automático necesita al menos una llamada al proveedor (package_id).'
    );
  }
}

adminRouter.post(
  '/products',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, productSchema.extend({ id: z.string().trim().max(60).optional() }));

    let resolvedProviderStorageId: string | undefined;
    if (body.provider !== undefined) {
      const checked = await providersService.assertActiveProvider(body.provider);
      resolvedProviderStorageId = checked.storageId;
    }

    const effectiveProductFulfillment: 'auto' | 'manual' =
      resolvedProviderStorageId !== undefined &&
      !providersService.isCentralOneProvider(resolvedProviderStorageId) &&
      (await providersService.resolveDispatchMode(resolvedProviderStorageId)) === 'manual'
        ? 'manual'
        : body.fulfillment;

    assertCallsConsistent({
      fulfillment: effectiveProductFulfillment,
      calls: body.calls,
    });

    const normalizedCalls = body.calls
      ? await Promise.all(
          body.calls.map(async (call) => {
            if (call.provider === undefined) return call;
            const checked = await providersService.assertActiveProvider(call.provider);
            return { ...call, provider: checked.storageId };
          })
        )
      : [];

    const game = await catalog.getGame(body.gameId);
    const config = await getConfig();
    const productCtx = {
      gameId: body.gameId,
      fulfillment: effectiveProductFulfillment,
      loyaltyDiscountGroup: body.loyaltyDiscountGroup ?? null,
    };
    const isManualStreamingOrAi = isStreamingOrAiProduct(game, productCtx);
    const appliesTiered = appliesNonDirectTieredPricing(game, productCtx);
    const nonDirectRule = normalizeNonDirectPricing(config.nonDirectPricing);
    const requestedPriceUsd = round(body.priceUsd, 2);
    const requestedCostUsd = round(body.costUsd, 4);
    const resolvedPrice = resolveProductPriceWithRule({
      costUsd: body.costUsd,
      marginPercent: config.pricing.defaultMarginPercent,
      roundToUsd: config.pricing.roundToUsd,
      pricingMode: body.pricingMode,
      fixedProfitUsd: body.fixedProfitUsd,
      priceLocked: body.priceLocked === true,
      isDirectGame: !appliesTiered,
      nonDirectPricing: nonDirectRule,
    });
    const explicitNonDirectOverride =
      !isManualStreamingOrAi &&
      appliesTiered &&
      nonDirectRule.enabled &&
      body.pricingMode !== 'non_direct_tiered_profit' &&
      !(body.pricingMode === 'fixed_profit_usd' && (body.fixedProfitUsd ?? 0) > 0 && body.priceLocked === true) &&
      requestedPriceUsd !== resolvedPrice.priceUsd;

    let finalPriceUsd: number;
    let finalPricingMode: ProductPricingMode | undefined;
    let finalFixedProfitUsd: number | null | undefined =
      body.fixedProfitUsd !== undefined
        ? body.fixedProfitUsd === null
          ? null
          : round(body.fixedProfitUsd, 4)
        : undefined;
    let finalPriceLocked: boolean | undefined;

    if (isManualStreamingOrAi || explicitNonDirectOverride) {
      finalPriceUsd = requestedPriceUsd;
      finalPricingMode = 'fixed_profit_usd';
      finalFixedProfitUsd = requestedCostUsd > 0 ? round(requestedPriceUsd - requestedCostUsd, 4) : null;
      finalPriceLocked = true;
    } else if (
      resolvedPrice.pricingModeUsed === 'fixed_profit_usd' ||
      resolvedPrice.pricingModeUsed === 'non_direct_tiered_profit'
    ) {
      finalPriceUsd = resolvedPrice.priceUsd;
      finalPricingMode = body.pricingMode ?? resolvedPrice.pricingModeUsed;
    } else {
      finalPriceUsd = requestedPriceUsd;
      finalPricingMode = body.pricingMode;
    }

    const id = slugify(body.id || body.sku);
    const existing = await products().doc(id).get();
    if (existing.exists) throw failedPrecondition('Ya existe un producto con ese identificador.');

    // `targetFields` vive también a nivel de producto (ver `Product.targetFields`).
    const targetFields = body.targetFields ?? body.calls?.find((call) => call.targetFields)?.targetFields;

    const timestamp = now();
    await products().doc(id).set({
      gameId: body.gameId,
      sku: body.sku,
      name: body.name,
      description: body.description ?? '',
      fulfillment: effectiveProductFulfillment,
      manualFlow: body.manualFlow ?? 'notify',
      kind: body.kind,
      ...(resolvedProviderStorageId ? { provider: resolvedProviderStorageId } : {}),
      ...(targetFields !== undefined ? { targetFields } : {}),
      amount: body.amount,
      bonus: body.bonus,
      costUsd: requestedCostUsd,
      priceUsd: finalPriceUsd,
      ...(finalPricingMode !== undefined ? { pricingMode: finalPricingMode } : {}),
      ...(finalFixedProfitUsd !== undefined ? { fixedProfitUsd: finalFixedProfitUsd } : {}),
      ...(finalPriceLocked !== undefined ? { priceLocked: finalPriceLocked } : {}),
      ...(body.loyaltyDiscountGroup !== undefined
        ? { loyaltyDiscountGroup: body.loyaltyDiscountGroup }
        : {}),
      compareAtUsd: body.compareAtUsd ?? null,
      calls: normalizedCalls,
      imageUrl: body.imageUrl ?? '',
      badge: body.badge ?? null,
      active: body.active ?? true,
      featured: body.featured ?? false,
      sortOrder: body.sortOrder ?? 99,
      stock: body.stock ?? null,
      deliveryEtaMinutes: body.deliveryEtaMinutes ?? (body.fulfillment === 'auto' ? 2 : 15),
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    await audit.record({
      action: audit.ACTIONS.PRODUCT_CREATED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'product',
      targetId: id,
      summary: `Producto creado: ${body.name}.`,
      ip: clientIp(req),
    });
    await catalog.refreshManualGameSummary(body.gameId);
    catalog.invalidateCatalogCache();

    ok(res, { product: await catalog.getProduct(id) }, 201);
  })
);

adminRouter.patch(
  '/products/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(req, productSchema.partial());
    const current = await catalog.getProduct(id);

    const patch: Record<string, unknown> = { ...body, updatedAt: now() };
    if (body.provider !== undefined) {
      const requestedCanonical = providersService.normalizeProviderId(body.provider);
      const currentCanonical = providersService.normalizeProviderId(current.provider);
      if (requestedCanonical !== currentCanonical) {
        const checked = await providersService.assertActiveProvider(body.provider);
        patch.provider = checked.storageId;
        if (
          !providersService.isCentralOneProvider(checked.storageId) &&
          (await providersService.resolveDispatchMode(checked.storageId)) === 'manual'
        ) {
          patch.fulfillment = 'manual';
        }
      } else {
        delete patch.provider;
      }
    }
    if (body.calls) {
      const normalizedCalls = await Promise.all(
        body.calls.map(async (call) => {
          if (call.provider === undefined) return call;
          const checked = await providersService.assertActiveProvider(call.provider);
          return { ...call, provider: checked.storageId };
        })
      );
      patch.calls = preserveCallProviderData(normalizedCalls, current.calls ?? []);
    }
    // Verifica consistencia después de resolver el modo del proveedor.
    assertCallsConsistent({
      fulfillment: (patch.fulfillment as 'auto' | 'manual' | undefined) ?? body.fulfillment ?? current.fulfillment,
      calls: (patch.calls as DispatchCall[] | undefined) ?? current.calls,
    });
    if (body.costUsd !== undefined) patch.costUsd = round(body.costUsd, 4);
    if (body.priceUsd !== undefined) patch.priceUsd = round(body.priceUsd, 2);
    if (body.fixedProfitUsd !== undefined) {
      patch.fixedProfitUsd = body.fixedProfitUsd === null ? null : round(body.fixedProfitUsd, 4);
    }
    const nextPricingMode: ProductPricingMode = body.pricingMode ?? current.pricingMode ?? 'markup_pct';
    const nextFixedProfit =
      body.fixedProfitUsd !== undefined ? body.fixedProfitUsd : (current.fixedProfitUsd ?? null);
    const effectiveCostForFixed = round(body.costUsd ?? current.costUsd, 4);
    const decisions = centralOneAdminDecisions(current, body);
    const nextPriceLocked =
      decisions.priceLocked !== undefined ? decisions.priceLocked : current.priceLocked === true;
    const targetGame = await catalog.getGame(body.gameId ?? current.gameId);
    const configForPrice = await getConfig();
    const productCtx = {
      gameId: targetGame.id,
      fulfillment: body.fulfillment ?? current.fulfillment,
      requiresDeliveryEmail: current.requiresDeliveryEmail,
      loyaltyDiscountGroup:
        body.loyaltyDiscountGroup !== undefined
          ? body.loyaltyDiscountGroup
          : (current.loyaltyDiscountGroup ?? null),
    };
    const isManualStreamingOrAi = isStreamingOrAiProduct(targetGame, productCtx);
    const appliesTiered = appliesNonDirectTieredPricing(targetGame, productCtx);
    const nonDirectRule = normalizeNonDirectPricing(configForPrice.nonDirectPricing);
    const requestedPriceUsd = body.priceUsd !== undefined ? round(body.priceUsd, 2) : undefined;
    const explicitPriceChanged =
      requestedPriceUsd !== undefined && requestedPriceUsd !== round(current.priceUsd, 2);
    let explicitPriceLock: boolean | undefined;

    if (isManualStreamingOrAi) {
      const finalPriceUsd = requestedPriceUsd ?? round(current.priceUsd, 2);
      patch.priceUsd = finalPriceUsd;
      patch.pricingMode = 'fixed_profit_usd';
      patch.fixedProfitUsd =
        effectiveCostForFixed > 0 ? round(finalPriceUsd - effectiveCostForFixed, 4) : null;
      explicitPriceLock = true;
    } else if (
      appliesTiered &&
      nonDirectRule.enabled &&
      explicitPriceChanged &&
      body.pricingMode !== 'non_direct_tiered_profit' &&
      decisions.priceLocked !== false
    ) {
      // En no-directos con regla por tramos (ej. Gift Cards), un cambio explícito de
      // `priceUsd` se respeta y se convierte en override bloqueado `fixed_profit_usd`.
      patch.priceUsd = requestedPriceUsd;
      patch.pricingMode = 'fixed_profit_usd';
      patch.fixedProfitUsd =
        effectiveCostForFixed > 0 ? round(requestedPriceUsd - effectiveCostForFixed, 4) : null;
      explicitPriceLock = true;
    } else if (
      body.costUsd !== undefined ||
      body.pricingMode !== undefined ||
      body.fixedProfitUsd !== undefined ||
      body.loyaltyDiscountGroup !== undefined ||
      decisions.priceLocked === false
    ) {
      const unlockedMode: ProductPricingMode =
        decisions.priceLocked === false && body.pricingMode === undefined && appliesTiered && nonDirectRule.enabled
          ? 'non_direct_tiered_profit'
          : nextPricingMode;
      const unlockedFixedProfit =
        decisions.priceLocked === false && body.fixedProfitUsd === undefined ? null : nextFixedProfit;
      const ruleResult = resolveProductPriceWithRule({
        costUsd: effectiveCostForFixed,
        marginPercent: configForPrice.pricing.defaultMarginPercent,
        roundToUsd: configForPrice.pricing.roundToUsd,
        pricingMode: unlockedMode,
        fixedProfitUsd: unlockedFixedProfit,
        priceLocked: nextPriceLocked === true,
        isDirectGame: !appliesTiered,
        nonDirectPricing: nonDirectRule,
      });
      if (
        ruleResult.pricingModeUsed === 'fixed_profit_usd' ||
        ruleResult.pricingModeUsed === 'non_direct_tiered_profit'
      ) {
        patch.priceUsd = ruleResult.priceUsd;
        patch.pricingMode = ruleResult.pricingModeUsed;
        if (decisions.priceLocked === false && ruleResult.pricingModeUsed === 'non_direct_tiered_profit') {
          patch.fixedProfitUsd = null;
        }
      } else if (decisions.priceLocked === false && effectiveCostForFixed > 0) {
        patch.priceUsd = ruleResult.priceUsd;
      }
    }
    // `priceLocked`/`adminDisabled` sólo los escribe la regla de abajo, nunca
    // el cuerpo tal cual.
    delete patch.priceLocked;
    delete patch.adminDisabled;
    Object.assign(patch, decisions);
    if (explicitPriceLock !== undefined) {
      patch.priceLocked = explicitPriceLock;
    }

    await products().doc(id).set(patch, { merge: true });
    if (decisions.adminDisabled !== undefined) {
      centralOne.invalidateLiveCatalogStockCache();
    }

    await audit.record({
      action: audit.ACTIONS.PRODUCT_UPDATED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'product',
      targetId: id,
      summary: `Producto actualizado: ${current.name}.`,
      data: body,
      ip: clientIp(req),
    });
    await catalog.refreshManualGameSummary(current.gameId);
    if (body.gameId && body.gameId !== current.gameId) await catalog.refreshManualGameSummary(body.gameId);
    catalog.invalidateCatalogCache();

    ok(res, { product: await catalog.getProduct(id) });
  })
);

/**
 * El formulario del panel no conoce `provider` ni `targetFields` de las
 * llamadas y `merge` REEMPLAZA arrays: sin esto, una edición de precio dejaría
 * una oferta de Central One sin saber qué datos mandar. Se recuperan de la
 * llamada guardada con el mismo `packageId` cuando el cuerpo no los trae.
 */
function preserveCallProviderData(
  incoming: Array<Partial<DispatchCall> & { packageId: number | string; quantity: number }>,
  existing: DispatchCall[]
): DispatchCall[] {
  const byPackage = new Map(existing.map((call) => [String(call.packageId), call]));
  return incoming.map((call) => {
    const previous = byPackage.get(String(call.packageId));
    const merged: DispatchCall = { ...call } as DispatchCall;
    if (merged.provider === undefined && previous?.provider !== undefined) merged.provider = previous.provider;
    if (merged.targetFields === undefined && previous?.targetFields !== undefined) {
      merged.targetFields = previous.targetFields;
    }
    if (merged.providerGameId === undefined && previous?.providerGameId !== undefined) {
      merged.providerGameId = previous.providerGameId;
    }
    return merged;
  });
}

/**
 * Decisiones del admin sobre una oferta que mantiene la sincronización de
 * Central One (D6). La sync recalcula `active` y `priceUsd` cada hora, así que
 * escribirlos sin más se perdería en la siguiente pasada:
 *  - Cambiar `active` fija `adminDisabled = !active`. Encender no fuerza la
 *    venta: queda activa sólo si el proveedor la tiene (no retirada y con
 *    stock); si no, se enciende sola cuando vuelva.
 *  - Cambiar `priceUsd` fija `priceLocked`; `priceLocked: false` lo libera.
 *
 * Sólo cuentan los CAMBIOS: el formulario manda todos los campos en cada
 * guardado, y repetir `active: false` de una oferta agotada no puede
 * convertirse en «apagada por el admin». Para fijar esa decisión sobre una
 * oferta que ya está apagada (agotada o pausada en Central One) el panel manda
 * `adminDisabled` explícito, que manda sobre `active`.
 */
export function centralOneAdminDecisions(
  current: Pick<
    Awaited<ReturnType<typeof catalog.getProduct>>,
    'provider' | 'providerSyncedAt' | 'active' | 'adminDisabled' | 'providerRemoved' | 'stock' | 'priceUsd'
  >,
  body: { active?: boolean; priceUsd?: number; priceLocked?: boolean; stock?: number | null; adminDisabled?: boolean }
): Record<string, unknown> {
  // Fuera de la sync, `adminDisabled`/`priceLocked` no significan nada.
  if (current.provider !== 'centralone' || !current.providerSyncedAt) return {};

  const decisions: Record<string, unknown> = {};
  const stock = body.stock !== undefined ? body.stock : current.stock;
  const providerAvailable = current.providerRemoved !== true && (stock === null || stock > 0);

  if (body.adminDisabled !== undefined) {
    decisions.adminDisabled = body.adminDisabled;
    // Encender no fuerza la venta: queda activa sólo si el proveedor la tiene.
    decisions.active = body.adminDisabled ? false : providerAvailable;
    if (!body.adminDisabled) {
      decisions.providerPausedUntil = null;
      decisions.providerPauseReason = null;
      decisions.consecutiveDispatchFailures = 0;
    }
  } else if (body.active !== undefined && body.active !== current.active) {
    decisions.adminDisabled = !body.active;
    if (body.active) {
      decisions.active = providerAvailable;
      decisions.providerPausedUntil = null;
      decisions.providerPauseReason = null;
      decisions.consecutiveDispatchFailures = 0;
    }
  }

  const priceChanged = body.priceUsd !== undefined && round(body.priceUsd, 2) !== round(current.priceUsd, 2);
  if (body.priceLocked === false) decisions.priceLocked = false;
  else if (body.priceLocked === true || priceChanged) decisions.priceLocked = true;
  return decisions;
}

adminRouter.delete(
  '/products/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const product = await catalog.getProduct(id);
    await products().doc(id).delete();

    await audit.record({
      action: audit.ACTIONS.PRODUCT_DELETED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'product',
      targetId: id,
      summary: `Producto eliminado: ${product.name}.`,
      ip: clientIp(req),
    });
    await catalog.refreshManualGameSummary(product.gameId);
    catalog.invalidateCatalogCache();

    ok(res, { deleted: true });
  })
);

/** Recalcula precios en masa a partir del costo y un margen. */
adminRouter.post(
  '/products/reprice',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(
      req,
      z.object({
        marginPercent: z.coerce.number().min(0).max(500),
        gameId: z.string().optional(),
        productIds: z.array(z.string()).max(200).optional(),
        dryRun: z.boolean().default(false),
      })
    );

    const config = await getConfig();

    if (body.dryRun) {
      const [list, allGames] = await Promise.all([
        catalog.listProducts({ gameId: body.gameId }),
        catalog.listGames(),
      ]);
      const gameMap = new Map(allGames.map((g) => [g.id, g]));
      const nonDirectRule = normalizeNonDirectPricing(config.nonDirectPricing);
      const target = body.productIds?.length
        ? list.filter((product) => body.productIds!.includes(product.id))
        : list;

      ok(res, {
        dryRun: true,
        changes: target.map((product) => {
          const game = gameMap.get(product.gameId);
          return {
            id: product.id,
            name: product.name,
            from: product.priceUsd,
            to: isStreamingOrAiProduct(game, product)
              ? product.priceUsd
              : resolveProductPriceWithRule({
                  costUsd: product.costUsd,
                  marginPercent: body.marginPercent,
                  roundToUsd: config.pricing.roundToUsd,
                  pricingMode: product.pricingMode,
                  fixedProfitUsd: product.fixedProfitUsd,
                  priceLocked: product.priceLocked === true,
                  isDirectGame: !appliesNonDirectTieredPricing(game, product),
                  nonDirectPricing: nonDirectRule,
                }).priceUsd,
          };
        }),
      });
      return;
    }

    const result = await catalog.repriceProducts({
      marginPercent: body.marginPercent,
      roundToUsd: config.pricing.roundToUsd,
      gameId: body.gameId,
      onlyIds: body.productIds,
    });

    await audit.record({
      action: audit.ACTIONS.PRODUCTS_REPRICED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'product',
      targetId: body.gameId ?? 'all',
      summary: `Recalculados ${result.updated} precios con margen ${body.marginPercent}%.`,
      ip: clientIp(req),
    });

    ok(res, result);
  })
);

/** Siembra o actualiza el catálogo del documento de especificaciones. */
adminRouter.post(
  '/catalog/seed',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { overwritePrices } = parseBody(
      req,
      z.object({ overwritePrices: z.boolean().default(false) })
    );

    const result = await seedCatalog({ overwritePrices });

    await audit.record({
      action: audit.ACTIONS.CATALOG_SEEDED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'catalog',
      targetId: 'seed',
      summary: `Catálogo sembrado: ${result.productsCreated} nuevos, ${result.productsUpdated} actualizados.`,
      ip: clientIp(req),
    });

    ok(res, result);
  })
);

// ===========================================================================
// Cuenta del administrador
// ===========================================================================

/** Ventana tras iniciar sesión en la que se permite cambiar el correo de acceso. */
const RECENT_LOGIN_SECONDS = 15 * 60;

/**
 * Cambia el correo con el que entra el propio administrador.
 *
 * Es el correo al que Firebase manda los enlaces de restablecimiento: si no es
 * un buzón real, la cuenta queda sin forma de recuperarse. Se exige un inicio
 * de sesión reciente porque, con una sesión olvidada abierta, cambiar el correo
 * y luego pedir un restablecimiento bastaría para quedarse con la cuenta.
 */
adminRouter.post(
  '/account/email',
  requireAdmin,
  rateLimit({ name: 'admin_email_change', max: 5, windowSeconds: 3600, keyResolver: (req) => currentUser(req).uid }),
  asyncHandler(async (req, res) => {
    const { email } = parseBody(req, z.object({ email: z.string().trim().toLowerCase().email().max(254) }));
    const user = currentUser(req);

    if (Date.now() / 1000 - user.authTime > RECENT_LOGIN_SECONDS) {
      throw failedPrecondition(
        'Por seguridad, cierra sesión y vuelve a entrar antes de cambiar el correo del administrador.'
      );
    }
    if (email === user.email?.toLowerCase()) {
      throw invalidArgument('Ese ya es el correo de tu cuenta.');
    }

    try {
      await auth.updateUser(user.uid, { email, emailVerified: false });
    } catch (error) {
      if ((error as { code?: string }).code === 'auth/email-already-exists') {
        throw failedPrecondition('Ese correo ya pertenece a otra cuenta de la tienda.');
      }
      throw error;
    }
    await users().doc(user.uid).set({ email, updatedAt: now() }, { merge: true });

    await audit.record({
      action: audit.ACTIONS.ADMIN_EMAIL_CHANGED,
      actorUid: user.uid,
      actorEmail: user.email,
      targetType: 'user',
      targetId: user.uid,
      summary: `Correo del administrador cambiado de ${user.email ?? '(sin correo)'} a ${email}.`,
      ip: clientIp(req),
    });

    ok(res, { email });
  })
);

// ===========================================================================
// Usuarios
// ===========================================================================

adminRouter.get(
  '/users',
  asyncHandler(async (req, res) => {
    const query = parseQuery(
      req,
      z.object({
        limit: z.coerce.number().int().min(PAGE_LIMIT.min).max(PAGE_LIMIT.max).default(PAGE_LIMIT.default),
        cursor: z.string().max(400).optional(),
        role: z.enum(['user', 'staff', 'admin']).optional(),
        search: z.string().trim().max(80).optional(),
        sort: z.enum(['recent', 'spent', 'orders']).default('recent'),
      })
    );

    // Todos los perfiles tienen `stats` (lo rellena `ensureProfile`), así que
    // ordenar por un campo de ahí no deja a nadie fuera: `orderBy` omite los
    // documentos que no tienen el campo por el que se ordena.
    const ORDER_FIELD = {
      recent: 'createdAt',
      spent: 'stats.totalSpentUsd',
      orders: 'stats.completedOrders',
    } as const;

    if (query.search) {
      const term = query.search.toLowerCase();
      // Firestore no hace búsqueda parcial: se busca por igualdad de correo,
      // teléfono (normalizado o variantes legacy) y UID; si no hay resultado,
      // se filtra un lote reciente en memoria. La búsqueda no se pagina:
      // devuelve las coincidencias más recientes y ya.
      const byEmail = await users().where('email', '==', term).limit(5).get();
      if (!byEmail.empty) {
        ok(res, {
          users: byEmail.docs.map((doc) => ({ uid: doc.id, ...doc.data() }) as UserProfile),
          nextCursor: null,
        });
        return;
      }

      const normalizedSearch = normalizeWhatsappPhoneE164(query.search);
      if (normalizedSearch) {
        const byPhoneNorm = await users()
          .where('phoneNormalized', '==', normalizedSearch)
          .limit(5)
          .get();
        if (!byPhoneNorm.empty) {
          ok(res, {
            users: byPhoneNorm.docs.map((doc) => ({ uid: doc.id, ...doc.data() }) as UserProfile),
            nextCursor: null,
          });
          return;
        }

        const variants = getPhoneLookupVariants(query.search).slice(0, 10);
        if (variants.length > 0) {
          const byPhoneLegacy = await users()
            .where('phone', 'in', variants)
            .limit(5)
            .get();
          if (!byPhoneLegacy.empty) {
            ok(res, {
              users: byPhoneLegacy.docs.map((doc) => ({ uid: doc.id, ...doc.data() }) as UserProfile),
              nextCursor: null,
            });
            return;
          }
        }
      }

      if (query.search.length >= 20 && !query.search.includes(' ') && !query.search.includes('@')) {
        const byUid = await users().doc(query.search).get();
        if (byUid.exists) {
          ok(res, {
            users: [{ uid: byUid.id, ...byUid.data() } as UserProfile],
            nextCursor: null,
          });
          return;
        }
      }

      const termDigits = query.search.replace(/\D/g, '');
      const termDigitsVe =
        termDigits.startsWith('0') && termDigits.length >= 4
          ? '58' + termDigits.slice(1)
          : '';

      const recent = await users().orderBy('createdAt', 'desc').limit(300).get();
      const filtered = recent.docs
        .map((doc) => ({ uid: doc.id, ...doc.data() }) as UserProfile)
        .filter((profile) => {
          if (
            profile.uid.toLowerCase().includes(term) ||
            profile.email?.toLowerCase().includes(term) ||
            profile.displayName?.toLowerCase().includes(term) ||
            profile.referralCode?.toLowerCase().includes(term) ||
            profile.phone?.toLowerCase().includes(term) ||
            profile.phoneNormalized?.toLowerCase().includes(term)
          ) {
            return true;
          }
          if (termDigits.length >= 3) {
            const phoneDigits = profile.phone?.replace(/\D/g, '') ?? '';
            const normDigits = profile.phoneNormalized?.replace(/\D/g, '') ?? '';
            if (
              phoneDigits.includes(termDigits) ||
              normDigits.includes(termDigits) ||
              (termDigitsVe &&
                (phoneDigits.includes(termDigitsVe) || normDigits.includes(termDigitsVe)))
            ) {
              return true;
            }
          }
          return false;
        })
        .slice(0, query.limit);

      ok(res, { users: filtered, nextCursor: null });
      return;
    }

    const base = query.role ? users().where('role', '==', query.role) : users();
    const page = await paginate(
      base,
      {
        orderBy: ORDER_FIELD[query.sort],
        limit: query.limit,
        cursor: query.cursor,
        withTotal: true,
      },
      (id, data) => ({ uid: id, ...data }) as UserProfile
    );

    ok(res, { users: page.items, nextCursor: page.nextCursor, total: page.total });
  })
);

function extractValidOrderPhone(order: Order): string | null {
  const candidates = [
    order.customerPhoneNormalized,
    order.contactPhone,
    order.customerPhone,
    order.clienteContacto,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeWhatsappPhoneE164(candidate);
    if (normalized) return normalized;
  }
  return null;
}

function isWhatsappOrder(order: Order): boolean {
  return (
    order.canal === 'WHATSAPP' ||
    order.origen === 'WHATSAPP' ||
    Boolean(order.code?.startsWith('WA-')) ||
    order.id.startsWith('wa_')
  );
}

/**
 * Extrae el teléfono válido más reciente de las órdenes del usuario
 * (priorizando órdenes de WhatsApp) sin modificar `users/{uid}`.
 */
function inferOrderPhone(userOrders: Order[]): string | null {
  let fallbackPhone: string | null = null;
  for (const order of userOrders) {
    const phone = extractValidOrderPhone(order);
    if (!phone) continue;
    if (isWhatsappOrder(order)) return phone;
    if (!fallbackPhone) fallbackPhone = phone;
  }
  return fallbackPhone;
}

adminRouter.get(
  '/users/:id',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const [profile, userOrders] = await Promise.all([
      usersService.getProfile(id),
      ordersService.listOrders({ uid: id, limit: 25 }),
    ]);
    const hasProfilePhone = Boolean(profile.phoneNormalized?.trim() || profile.phone?.trim());
    const inferredOrderPhone = hasProfilePhone ? null : inferOrderPhone(userOrders);
    ok(res, { profile, orders: userOrders, inferredOrderPhone });
  })
);

adminRouter.post(
  '/users/:id/role',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const { role } = parseBody(req, z.object({ role: z.enum(['user', 'staff', 'admin']) }));
    const actor = currentUser(req);

    if (id === actor.uid && role !== 'admin') {
      throw failedPrecondition('No puedes quitarte a ti mismo el rol de administrador.');
    }

    await usersService.setRole(id, role);
    await audit.record({
      action: audit.ACTIONS.USER_ROLE_CHANGED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'user',
      targetId: id,
      summary: `Rol cambiado a ${role}.`,
      ip: clientIp(req),
    });

    ok(res, { profile: await usersService.getProfile(id) });
  })
);

adminRouter.post(
  '/users/:id/ban',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(
      req,
      z.object({ banned: z.boolean(), reason: z.string().trim().max(200).optional() })
    );
    const actor = currentUser(req);

    if (id === actor.uid) throw failedPrecondition('No puedes bloquear tu propia cuenta.');

    await usersService.setBanned(id, body.banned, body.reason ?? null);
    await audit.record({
      action: body.banned ? audit.ACTIONS.USER_BANNED : audit.ACTIONS.USER_UNBANNED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'user',
      targetId: id,
      summary: body.banned ? `Usuario bloqueado: ${body.reason ?? 'sin motivo'}.` : 'Usuario desbloqueado.',
      ip: clientIp(req),
    });

    ok(res, { profile: await usersService.getProfile(id) });
  })
);

/** Movimientos de la cartera de un usuario, para auditar de dónde sale su saldo. */
adminRouter.get(
  '/users/:id/wallet',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const [profile, transactions] = await Promise.all([
      usersService.getProfile(id),
      usersService.listWalletTransactions(id, 50),
    ]);
    ok(res, { balanceUsd: profile.walletBalanceUsd ?? 0, transactions });
  })
);

adminRouter.post(
  '/users/:id/wallet',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(
      req,
      z.object({
        deltaUsd: z.coerce.number().min(-10_000).max(10_000),
        reason: z.string().trim().max(200),
      })
    );

    const actor = currentUser(req);
    const balance = await usersService.adjustWallet(id, body.deltaUsd, {
      reason: body.reason,
      actorUid: actor.uid,
    });

    await Promise.all([
      audit.record({
        action: audit.ACTIONS.USER_WALLET_ADJUSTED,
        actorUid: actor.uid,
        actorEmail: actor.email,
        targetType: 'user',
        targetId: id,
        summary: `Saldo ajustado en $${body.deltaUsd.toFixed(2)}: ${body.reason}`,
        ip: clientIp(req),
      }),
      notificationsService.notify({
        uid: id,
        title: body.deltaUsd >= 0 ? 'Saldo acreditado' : 'Saldo ajustado',
        body: `${body.deltaUsd >= 0 ? '+' : ''}$${body.deltaUsd.toFixed(2)} — ${body.reason}`,
        type: 'system',
      }),
    ]);

    ok(res, { walletBalanceUsd: balance });
  })
);

/** Envía una notificación puntual a un usuario. */
adminRouter.post(
  '/users/:id/notify',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(
      req,
      z.object({
        title: z.string().trim().min(2).max(80),
        body: z.string().trim().min(2).max(300),
        link: z.string().trim().max(200).optional(),
      })
    );

    await notificationsService.notify({
      uid: id,
      title: body.title,
      body: body.body,
      link: body.link ?? null,
      type: 'system',
    });

    ok(res, { sent: true });
  })
);

// ===========================================================================
// Solicitudes de registro (cuentas no @gmail.com)
// ===========================================================================

adminRouter.get(
  '/registration-requests',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const query = parseQuery(
      req,
      z.object({
        status: z.enum(['pending', 'approved', 'rejected', 'all']).default('pending'),
      })
    );
    const result = await registrationRequestsService.listRegistrationRequests({
      status: query.status,
    });
    ok(res, result);
  })
);

adminRouter.post(
  '/registration-requests/:id/approve',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const admin = currentUser(req);
    const result = await registrationRequestsService.approveRegistrationRequest(
      id,
      admin,
      clientIp(req)
    );
    ok(res, result);
  })
);

adminRouter.post(
  '/registration-requests/:id/reject',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(
      req,
      z.object({
        blockIp: z.boolean().default(false),
      })
    );
    const admin = currentUser(req);
    const result = await registrationRequestsService.rejectRegistrationRequest(
      id,
      admin,
      { blockIp: body.blockIp },
      clientIp(req)
    );
    ok(res, result);
  })
);

// ===========================================================================
// Avisos al equipo
// ===========================================================================

adminRouter.get(
  '/alerts',
  asyncHandler(async (req, res) => {
    const query = parseQuery(
      req,
      z.object({
        limit: z.coerce.number().int().min(PAGE_LIMIT.min).max(PAGE_LIMIT.max).default(PAGE_LIMIT.default),
        cursor: z.string().max(400).optional(),
        onlyUnread: z.coerce.boolean().default(false),
      })
    );

    const [page, unread] = await Promise.all([
      alertsService.listAlerts({
        limit: query.limit,
        cursor: query.cursor,
        onlyUnread: query.onlyUnread,
      }),
      alertsService.countUnread(),
    ]);

    ok(res, {
      alerts: page.items,
      nextCursor: page.nextCursor,
      total: page.total,
      unread,
    });
  })
);

adminRouter.post(
  '/alerts/read-all',
  asyncHandler(async (_req, res) => {
    ok(res, { marked: await alertsService.markAllRead() });
  })
);

adminRouter.post(
  '/alerts/:id/read',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    await alertsService.markRead(id);
    ok(res, { read: true });
  })
);

/** Chats a los que el bot de Telegram puede escribir, para no buscarlos a mano. */
adminRouter.get(
  '/alerts/telegram/chats',
  requireAdmin,
  asyncHandler(async (_req, res) => {
    ok(res, await alertsService.detectTelegramChats());
  })
);

/**
 * Envía un aviso de prueba por los canales configurados.
 *
 * Es la única forma razonable de comprobar que el chat de Telegram y el webhook
 * están bien puestos sin tener que provocar un despacho fallido de verdad.
 */
adminRouter.post(
  '/alerts/test',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const actor = currentUser(req);

    await alertsService.alert({
      kind: 'test',
      severity: 'info',
      title: 'Aviso de prueba',
      body: `Si lees esto, los avisos de Refill Store funcionan. Enviado por ${actor.email ?? actor.uid}.`,
      link: '/admin',
    });

    // Se relee para poder decirle al panel por qué canales salió de verdad.
    const { items } = await alertsService.listAlerts({ limit: 1 });
    ok(res, { sent: true, delivery: items[0]?.delivery ?? null });
  })
);

// ===========================================================================
// Correo al cliente
// ===========================================================================

/**
 * Envía una factura de prueba con una orden real.
 *
 * Con una orden de verdad, y no con datos inventados, porque lo que suele
 * fallar en un correo son justamente los casos raros: un combo, un cupón, un
 * pago cubierto con saldo. Se manda a quien lo pide, nunca al cliente.
 */
adminRouter.post(
  '/email/test',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(
      req,
      z.object({
        kind: z.enum(['payment_verified', 'delivered', 'dispatch_failed']).default('delivered'),
        orderId: z.string().trim().optional(),
        to: z.string().trim().email().optional(),
      })
    );

    const actor = currentUser(req);
    const targetEmail = body.to || actor.email;
    if (!targetEmail) throw failedPrecondition('Tu usuario no tiene correo al que enviar.');

    const conexion = await emailService.verifyConnection();
    if (!conexion.ok) throw failedPrecondition(conexion.message ?? 'Ningún proveedor de correo aceptó la conexión.');

    const order = body.orderId
      ? await ordersService.getOrder(body.orderId)
      : (await ordersService.listOrders({ status: 'completed', limit: 1 }))[0];

    if (!order) {
      throw failedPrecondition(
        'No hay ninguna orden completada todavía. Indica el ID de una orden para la prueba.'
      );
    }

    const [config, game] = await Promise.all([
      getConfig(),
      catalog.getGame(order.gameId).catch(() => null),
    ]);

    const rendered = renderOrderEmail(
      body.kind,
      order,
      config,
      game ? catalog.resolvePlayerFields(game) : []
    );

    const result = await emailService.send({
      to: targetEmail,
      from: emailService.SALES_FROM,
      replyTo: emailService.DEFAULT_REPLY_TO,
      subject: `[PRUEBA] ${rendered.subject}`,
      html: rendered.html,
      text: rendered.text,
    });

    if (!result.sent) throw failedPrecondition(result.reason ?? 'No se pudo enviar el correo.');

    ok(res, { sent: true, to: targetEmail, orderCode: order.code, messageId: result.messageId });
  })
);

/** Estado del envío de correo, para el panel. */
adminRouter.get(
  '/email/status',
  asyncHandler(async (_req, res) => {
    const [config, conexion] = await Promise.all([getConfig(), emailService.verifyConnection()]);

    ok(res, {
      enabled: config.email?.enabled !== false,
      configured: emailService.isEmailConfigured(),
      fromAddress: config.email?.fromAddress ?? '',
      reachable: conexion.ok,
      message: conexion.message,
      activeProviders: conexion.activeProviders,
    });
  })
);

// ===========================================================================
// Configuración
// ===========================================================================

const chatbotProfileSchema = z.object({
  enabled: z.boolean(),
  name: z.string().trim().min(1).max(60),
  avatarUrl: z.string().trim().max(500),
  welcomeMessage: z.string().trim().min(1).max(500),
});

const chatbotAdminConfigSchema = z.object({
  chatbot: chatbotProfileSchema,
  supportBot: chatbotProfileSchema.extend({
    instructions: z.string().trim().max(10_000),
  }),
});

adminRouter.get(
  '/chatbot/config',
  requireAuth,
  requireAdmin,
  asyncHandler(async (_req, res) => {
    ok(res, await chatbotService.getAdminChatbotSettings());
  })
);

adminRouter.patch(
  '/chatbot/config',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, chatbotAdminConfigSchema);
    const actor = currentUser(req);
    const config = await chatbotService.saveAdminChatbotConfig(body, actor.uid);

    await audit.record({
      action: audit.ACTIONS.CONFIG_UPDATED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'chatbot',
      targetId: 'dual-assistant',
      summary: 'Configuración de los asistentes de recargas y preguntas actualizada.',
      ip: clientIp(req),
    });

    ok(res, { config });
  })
);

async function loadAdminConfigWithCheckTimestamp() {
  const [config, coPrivateSnap] = await Promise.all([
    getConfig({ fresh: true }),
    privateCentralOneConfigDoc().get().catch(() => null),
  ]);
  const lastChecked = coPrivateSnap?.data()?.maintenanceLastCheckedAt;
  if (lastChecked) {
    const privateMs = typeof lastChecked.toMillis === 'function' ? lastChecked.toMillis() : 0;
    const publicChecked = config.centralOneMaintenance?.lastCheckedAt as
      | { toMillis?: () => number }
      | null
      | undefined;
    const publicMs =
      publicChecked && typeof publicChecked.toMillis === 'function' ? publicChecked.toMillis() : 0;
    if (privateMs > publicMs) {
      return {
        ...config,
        centralOneMaintenance: {
          ...config.centralOneMaintenance,
          lastCheckedAt: lastChecked,
        },
      };
    }
  }
  return config;
}

adminRouter.get(
  '/config',
  asyncHandler(async (_req, res) => {
    ok(res, { config: await loadAdminConfigWithCheckTimestamp() });
  })
);

const configPatchSchema = z.object({
  storeName: z.string().trim().min(2).max(60).optional(),
  tagline: z.string().trim().max(120).optional(),
  bank: z
    .object({
      code: z.string().trim().max(8),
      name: z.string().trim().max(60),
      idNumber: z.string().trim().max(30),
      phone: z.string().trim().max(30),
      holder: z.string().trim().max(60),
    })
    .partial()
    .optional(),
  transfer: z
    .object({
      enabled: z.boolean(),
      code: z.string().trim().max(8),
      name: z.string().trim().max(60),
      idNumber: z.string().trim().max(30),
      holder: z.string().trim().max(60),
      // 20 dígitos en Venezuela; se deja margen por si se escribe con espacios.
      accountNumber: z.string().trim().max(30),
      accountType: z.enum(['corriente', 'ahorro']),
    })
    .partial()
    .optional(),
  binancePay: z.object({ enabled: z.boolean(), payId: z.string().trim().max(80) }).partial().optional(),
  whatsapp: z
    .object({
      adminNumber: z.string().trim().regex(/^\d{7,20}$/),
      supportNumber: z.string().trim().regex(/^\d{7,20}$/),
    })
    .partial()
    .optional(),
  checkout: z
    .object({
      referenceMinLength: z.coerce.number().int().min(1).max(30),
      referenceMaxLength: z.coerce.number().int().min(1).max(40),
      orderExpiryMinutes: z.coerce.number().int().min(5).max(1440),
      amountTolerancePercent: z.coerce.number().min(0).max(10),
      maxVerifyAttempts: z.coerce.number().int().min(1).max(20),
      maxOpenOrdersPerUser: z.coerce.number().int().min(1).max(20),
      walletEnabled: z.boolean(),
    })
    .partial()
    .optional(),
  email: z
    .object({
      enabled: z.boolean(),
      fromAddress: z.string().trim().email().max(120),
      fromName: z.string().trim().max(60),
      replyTo: z.string().trim().email().max(120),
      onPaymentVerified: z.boolean(),
      onDelivered: z.boolean(),
      onDispatchFailed: z.boolean(),
    })
    .partial()
    .optional(),
  alerts: z
    .object({
      enabled: z.boolean(),
      telegramChatId: z.string().trim().max(40),
      webhookUrl: z.string().trim().max(400),
      notifyOnDispatchFailed: z.boolean(),
      notifyOnManualOrder: z.boolean(),
      notifyOnNewTicket: z.boolean(),
      notifyOnPaymentRejected: z.boolean(),
      lowBalanceThresholdUsd: z.coerce.number().min(0).max(10_000),
    })
    .partial()
    .optional(),
  features: z
    .object({
      maintenanceMode: z.boolean(),
      autoSyncCentralOneMaintenance: z.boolean(),
      maintenanceMessage: z.string().trim().max(200),
      autoDispatchEnabled: z.boolean(),
      manualProductsEnabled: z.boolean(),
      couponsEnabled: z.boolean(),
      referralsEnabled: z.boolean(),
      requireWhatsappPhoneVerification: z.boolean(),
    })
    .partial()
    .optional(),
  announcement: z
    .object({
      enabled: z.boolean(),
      text: z.string().trim().max(200),
      type: z.enum(['info', 'success', 'warning']),
      notices: z.array(z.object({
        id: z.string().trim().min(1).max(80),
        text: z.string().trim().min(1).max(200),
        highlightText: z.string().trim().max(120).optional(),
        badge: z.string().trim().max(100).optional(),
        badgeUrl: z.string().trim().max(1000).optional(),
        icon: z.string().trim().max(1000).optional(),
        iconUrl: z.string().trim().max(1000).optional(),
        linkUrl: z.string().trim().max(500).refine(
          (value) => !value || /^\/(?!\/)/.test(value) || /^#[a-zA-Z0-9_-]+$/.test(value) || /^https:\/\/[^\s]+$/i.test(value),
          'El enlace debe ser una ruta interna o una URL HTTPS.'
        ).optional(),
        linkText: z.string().trim().max(60).optional(),
        scrollTarget: z
          .string()
          .trim()
          .max(80)
          .transform((value) => value.replace(/^#+/, '').trim())
          .refine(
            (value) => !value || /^[a-zA-Z0-9_-]+$/.test(value),
            'El ID de scroll sólo admite letras, números, guion y guion bajo.'
          )
          .optional(),
        active: z.boolean(),
      })).max(20),
      intervalSeconds: z.coerce.number().int().min(2).max(60),
    })
    .partial()
    .optional(),
  pricing: z
    .object({
      defaultMarginPercent: z.coerce.number().min(0).max(500),
      roundToUsd: z.coerce.number().min(0.01).max(1),
      roundToBs: z.coerce.number().min(0.01).max(100),
    })
    .partial()
    .optional(),
  telegramSupportBotUsername: z
    .string()
    .trim()
    .max(80)
    .transform((val) => val.replace(/^@/, ''))
    .optional(),
  supportChannelMode: z.enum(['both', 'whatsapp', 'telegram']).optional(),
  contact: z
    .object({
      email: z.string().trim().max(120),
      instagram: z.string().trim().max(80),
      telegram: z.string().trim().max(80),
    })
    .partial()
    .optional(),
  chatbot: z
    .object({
      enabled: z.boolean(),
      name: z.string().trim().max(60),
      avatarUrl: z.string().trim().max(500),
      welcomeMessage: z.string().trim().max(500),
    })
    .partial()
    .optional(),
});

adminRouter.patch(
  '/config',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, configPatchSchema);
    const current = await getConfig({ fresh: true });

    // Mezcla campo a campo para no borrar sub-claves que no vinieron.
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined) continue;
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        patch[key] = { ...(current as unknown as Record<string, object>)[key], ...value };
      } else {
        patch[key] = value;
      }
    }

    // Si el administrador modificó el interruptor de mantenimiento manualmente,
    // registramos el origen como 'manual' para el banner de staff y la bitácora.
    if (body.features && body.features.maintenanceMode !== undefined) {
      patch.features = {
        ...(patch.features as Record<string, unknown>),
        maintenanceSource: 'manual',
      };
    }

    // Activar la transferencia sin cuenta le mostraría al cliente un método que
    // no puede usar, y el dinero acabaría en cualquier parte menos donde toca.
    const transferPatch = patch.transfer as { enabled?: boolean; accountNumber?: string } | undefined;
    if (transferPatch?.enabled && !String(transferPatch.accountNumber ?? '').trim()) {
      throw invalidArgument(
        'Para activar la transferencia hace falta el número de cuenta.'
      );
    }

    const binancePatch = patch.binancePay as { enabled?: boolean; payId?: string } | undefined;
    if (binancePatch?.enabled && !String(binancePatch.payId ?? '').trim()) {
      throw invalidArgument('Para activar Binance Pay hace falta el ID de recepción.');
    }

    const actor = currentUser(req);
    const config = await updateConfig(patch, actor.uid);

    await audit.record({
      action: audit.ACTIONS.CONFIG_UPDATED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'config',
      targetId: 'app',
      summary: `Configuración actualizada: ${Object.keys(patch).join(', ')}.`,
      data: patch,
      ip: clientIp(req),
    });

    ok(res, { config });
  })
);

adminRouter.post(
  '/maintenance/check-central-one',
  requireAdmin,
  rateLimit({ name: 'admin_maintenance_check_co', max: 20, windowSeconds: 300 }),
  asyncHandler(async (req, res) => {
    const actor = currentUser(req);
    const result = await checkCentralOneMaintenance({
      forceOverride: true,
      actorUid: actor.uid,
      actorEmail: actor.email,
      ip: clientIp(req),
    });
    const config = await loadAdminConfigWithCheckTimestamp();
    ok(res, { ...result, config });
  })
);

// --- Tasa ---

adminRouter.post(
  '/config/rate',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(
      req,
      z.object({ value: z.coerce.number().positive().max(1_000_000) })
    );
    const actor = currentUser(req);
    const result = await rateService.setManualRate(body.value, actor.uid);

    await audit.record({
      action: audit.ACTIONS.RATE_UPDATED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'config',
      targetId: 'rate',
      summary: `Tasa cambiada de ${result.previous} a ${result.current} Bs/USD.`,
      ip: clientIp(req),
    });

    ok(res, result);
  })
);

adminRouter.post(
  '/config/rate/auto',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(
      req,
      z.object({
        autoRefresh: z.boolean(),
        markupPercent: z.coerce.number().min(-50).max(200).optional(),
      })
    );

    const current = await getConfig({ fresh: true });
    const config = await updateConfig(
      {
        rate: {
          ...current.rate,
          autoRefresh: body.autoRefresh,
          markupPercent: body.markupPercent ?? current.rate.markupPercent,
        },
      },
      currentUser(req).uid
    );

    ok(res, { rate: config.rate });
  })
);

adminRouter.post(
  '/config/rate/refresh',
  requireAdmin,
  asyncHandler(async (_req, res) => {
    ok(res, await rateService.refreshAutoRate(true));
  })
);

adminRouter.get(
  '/config/rate/history',
  asyncHandler(async (_req, res) => {
    ok(res, { history: await rateService.history(50) });
  })
);

// ===========================================================================
// Cupones
// ===========================================================================

adminRouter.get(
  '/coupons',
  asyncHandler(async (_req, res) => {
    ok(res, { coupons: await couponsService.list() });
  })
);

const couponSchema = z.object({
  code: z
    .string()
    .trim()
    .min(3)
    .max(24)
    .regex(/^[A-Za-z0-9_-]+$/, 'El código sólo admite letras, números, guion y guion bajo.'),
  description: z.string().trim().max(160).optional(),
  type: z.enum(['percent', 'fixed']),
  value: z.coerce.number().positive().max(10_000),
  minOrderUsd: z.coerce.number().min(0).max(10_000).default(0),
  maxDiscountUsd: z.coerce.number().min(0).max(10_000).nullable().optional(),
  usageLimit: z.coerce.number().int().min(1).max(100_000).nullable().optional(),
  perUserLimit: z.coerce.number().int().min(0).max(100).default(1),
  validFromMillis: z.coerce.number().int().nullable().optional(),
  validUntilMillis: z.coerce.number().int().nullable().optional(),
  gameIds: z.array(z.string()).max(20).default([]),
  productIds: z.array(z.string()).max(100).default([]),
  audience: z.enum(['web', 'app', 'both']).default('both'),
  active: z.boolean().default(true),
});

adminRouter.post(
  '/coupons',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, couponSchema);
    const code = body.code.toUpperCase();

    if (body.type === 'percent' && body.value > 100) {
      throw invalidArgument('Un descuento porcentual no puede superar el 100%.');
    }

    const existing = await coupons().doc(code).get();
    if (existing.exists) throw failedPrecondition('Ya existe un cupón con ese código.');

    await coupons()
      .doc(code)
      .set({
        description: body.description ?? '',
        type: body.type,
        value: body.value,
        minOrderUsd: body.minOrderUsd,
        maxDiscountUsd: body.maxDiscountUsd ?? null,
        usageLimit: body.usageLimit ?? null,
        usageCount: 0,
        perUserLimit: body.perUserLimit,
        validFrom: body.validFromMillis ? Timestamp.fromMillis(body.validFromMillis) : null,
        validUntil: body.validUntilMillis ? Timestamp.fromMillis(body.validUntilMillis) : null,
        gameIds: body.gameIds,
        productIds: body.productIds,
        audience: body.audience,
        active: body.active,
        createdAt: now(),
        createdBy: currentUser(req).uid,
      });

    await audit.record({
      action: audit.ACTIONS.COUPON_CREATED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'coupon',
      targetId: code,
      summary: `Cupón creado: ${code}.`,
      ip: clientIp(req),
    });

    ok(res, { code }, 201);
  })
);

adminRouter.patch(
  '/coupons/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(req, couponSchema.partial().omit({ code: true }));

    const code = id.toUpperCase();
    const snap = await coupons().doc(code).get();
    if (!snap.exists) throw notFound('Cupón no encontrado.');

    const patch: Record<string, unknown> = { ...body, updatedAt: now() };
    delete patch.validFromMillis;
    delete patch.validUntilMillis;
    if (body.validFromMillis !== undefined) {
      patch.validFrom = body.validFromMillis ? Timestamp.fromMillis(body.validFromMillis) : null;
    }
    if (body.validUntilMillis !== undefined) {
      patch.validUntil = body.validUntilMillis
        ? Timestamp.fromMillis(body.validUntilMillis)
        : null;
    }

    await coupons().doc(code).set(patch, { merge: true });

    await audit.record({
      action: audit.ACTIONS.COUPON_UPDATED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'coupon',
      targetId: code,
      summary: `Cupón actualizado: ${code}.`,
      ip: clientIp(req),
    });

    const updated = await coupons().doc(code).get();
    ok(res, { coupon: { code, ...updated.data() } as Coupon });
  })
);

adminRouter.delete(
  '/coupons/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    await coupons().doc(id.toUpperCase()).delete();

    await audit.record({
      action: audit.ACTIONS.COUPON_DELETED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'coupon',
      targetId: id,
      summary: `Cupón eliminado: ${id}.`,
      ip: clientIp(req),
    });

    ok(res, { deleted: true });
  })
);

// ===========================================================================
// Soporte y bitácora
// ===========================================================================

adminRouter.get(
  '/tickets',
  asyncHandler(async (req, res) => {
    const query = parseQuery(
      req,
      z.object({
        status: z.enum(['open', 'pending', 'closed']).optional(),
        limit: z.coerce.number().int().min(PAGE_LIMIT.min).max(PAGE_LIMIT.max).default(PAGE_LIMIT.default),
        cursor: z.string().max(400).optional(),
      })
    );

    const base = query.status ? tickets().where('status', '==', query.status) : tickets();
    const page = await paginate(
      base,
      { orderBy: 'updatedAt', limit: query.limit, cursor: query.cursor, withTotal: true },
      (id, data) => ({ id, ...data }) as Ticket
    );

    ok(res, { tickets: page.items, nextCursor: page.nextCursor, total: page.total });
  })
);

adminRouter.post(
  '/tickets/:id/status',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const { status } = parseBody(
      req,
      z.object({ status: z.enum(['open', 'pending', 'closed']) })
    );

    await tickets().doc(id).set({ status, updatedAt: now() }, { merge: true });
    ok(res, { updated: true });
  })
);

adminRouter.get(
  '/logs',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const query = parseQuery(
      req,
      z.object({
        limit: z.coerce.number().int().min(PAGE_LIMIT.min).max(PAGE_LIMIT.max).default(PAGE_LIMIT.default),
        cursor: z.string().max(400).optional(),
        action: z.string().optional(),
        actorUid: z.string().optional(),
      })
    );

    const page = await audit.list(query);
    ok(res, { logs: page.items, nextCursor: page.nextCursor, total: page.total });
  })
);

// ---------------------------------------------------------------------------
// Niveles de fidelidad
// ---------------------------------------------------------------------------

/**
 * La escalera se guarda completa, nunca por partes: los umbrales sólo tienen
 * sentido unos en relación con otros, y un PATCH de un escalón suelto dejaría
 * pasar tramos solapados.
 */
const tiersSchema = z.object({
  tiers: z
    .array(
      z.object({
        tier: z.enum(TIER_ORDER as unknown as [string, ...string[]]),
        label: z.string().trim().min(1).max(24),
        minSpentUsd: z.coerce.number().min(0).max(1_000_000),
        discountPercent: z.coerce.number().min(0).max(MAX_DISCOUNT_PERCENT),
        otherProductsDiscountPercent: z.coerce.number().min(0).max(MAX_DISCOUNT_PERCENT).optional(),
        profile: z.string().trim().max(80),
      })
    )
    .length(TIER_ORDER.length),
});

adminRouter.get(
  '/tiers',
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const config = await getConfig();
    ok(res, {
      tiers: normalizeLadder(config.tiers),
      nonDirectPricing: normalizeNonDirectPricing(config.nonDirectPricing),
    });
  })
);

const nonDirectPricingSchema = z
  .object({
    enabled: z.boolean(),
    underThresholdUsd: z.coerce.number().min(0).max(10_000),
    underThresholdProfitUsd: z.coerce.number().min(0).max(10_000),
    stepUsd: z.coerce.number().positive().max(10_000),
    midBaseProfitUsd: z.coerce.number().min(0).max(10_000),
    midProfitPerStepUsd: z.coerce.number().min(0).max(10_000),
    highThresholdUsd: z.coerce.number().min(0).max(10_000),
    highProfitPerStepUsd: z.coerce.number().min(0).max(10_000),
  })
  .refine((val) => val.highThresholdUsd >= val.underThresholdUsd, {
    message: 'El umbral alto debe ser mayor o igual al umbral bajo.',
  });

adminRouter.get(
  '/non-direct-pricing',
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const config = await getConfig();
    ok(res, { nonDirectPricing: normalizeNonDirectPricing(config.nonDirectPricing) });
  })
);

adminRouter.put(
  '/non-direct-pricing',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, nonDirectPricingSchema);
    const rule: NonDirectPricingRule = normalizeNonDirectPricing(body);
    await settings.updateConfig({ nonDirectPricing: rule }, currentUser(req).uid);
    await audit.record({
      action: audit.ACTIONS.PRODUCTS_REPRICED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'config',
      targetId: 'nonDirectPricing',
      summary: `Regla global de ganancia fija (otros productos) actualizada: ${rule.enabled ? 'activa' : 'inactiva'} (<$${rule.underThresholdUsd} +$${rule.underThresholdProfitUsd}, paso $${rule.stepUsd}, medio +$${rule.midBaseProfitUsd}/+$${rule.midProfitPerStepUsd}, >=$${rule.highThresholdUsd} +$${rule.highProfitPerStepUsd}).`,
      ip: clientIp(req),
    });
    ok(res, { nonDirectPricing: rule });
  })
);

adminRouter.post(
  '/non-direct-pricing/reprice',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(
      req,
      z.object({
        dryRun: z.boolean().default(false),
        rule: nonDirectPricingSchema.optional(),
      })
    );
    const config = await getConfig({ fresh: true });
    const rule = body.rule
      ? normalizeNonDirectPricing(body.rule)
      : normalizeNonDirectPricing(config.nonDirectPricing);
    if (body.rule && !body.dryRun) {
      await settings.updateConfig({ nonDirectPricing: rule }, currentUser(req).uid);
    }
    const result = await catalog.repriceNonDirectProducts({
      dryRun: body.dryRun,
      rule,
    });
    if (!body.dryRun) {
      await audit.record({
        action: audit.ACTIONS.PRODUCTS_REPRICED,
        actorUid: currentUser(req).uid,
        actorEmail: currentUser(req).email,
        targetType: 'product',
        targetId: 'non-direct-pricing',
        summary: `Reprice no-directos: ${result.updated} SKUs en ${result.affectedGames} juegos (${result.skippedLocked} con override bloqueado).`,
        data: {
          sample: result.changes.slice(0, 10),
          profitExample10: resolveNonDirectProfitUsd(10, rule),
        },
        ip: clientIp(req),
      });
    }
    ok(res, result);
  })
);

adminRouter.put(
  '/tiers',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, tiersSchema);

    // Se reordena al orden canónico antes de validar: el panel podría mandar
    // los escalones en cualquier orden y eso no debería cambiar el resultado.
    const ladder = TIER_ORDER.map((tier) => body.tiers.find((entry) => entry.tier === tier));
    if (ladder.some((entry) => !entry)) {
      throw invalidArgument('Falta al menos un nivel: la escalera se guarda completa.');
    }
    const sorted = normalizeLadder(ladder as Array<(typeof body.tiers)[number]>);

    if (sorted[0].minSpentUsd !== 0) {
      throw invalidArgument(`El primer nivel (${sorted[0].label}) tiene que empezar en $0.`);
    }

    // Cada escalón debe exigir más gasto que el anterior; si no, habría tramos
    // inalcanzables y gente con un nivel que nunca podría subir.
    for (let index = 1; index < sorted.length; index += 1) {
      if (sorted[index].minSpentUsd <= sorted[index - 1].minSpentUsd) {
        throw invalidArgument(
          `${sorted[index].label} tiene que exigir más gasto que ${sorted[index - 1].label} ` +
            `(ahora: $${sorted[index].minSpentUsd} contra $${sorted[index - 1].minSpentUsd}).`
        );
      }
    }

    // Ninguno de los dos descuentos puede bajar al subir de nivel.
    for (let index = 1; index < sorted.length; index += 1) {
      if (sorted[index].discountPercent < sorted[index - 1].discountPercent) {
        throw invalidArgument(
          `${sorted[index].label} no puede dar menos descuento en juegos que ${sorted[index - 1].label} ` +
            `(${sorted[index].discountPercent}% contra ${sorted[index - 1].discountPercent}%).`
        );
      }
      if (
        sorted[index].otherProductsDiscountPercent <
        sorted[index - 1].otherProductsDiscountPercent
      ) {
        throw invalidArgument(
          `${sorted[index].label} no puede dar menos descuento en otros productos que ${sorted[index - 1].label} ` +
            `(${sorted[index].otherProductsDiscountPercent}% contra ${sorted[index - 1].otherProductsDiscountPercent}%).`
        );
      }
    }

    await settings.updateConfig({ tiers: sorted }, currentUser(req).uid);

    await audit.record({
      action: audit.ACTIONS.TIERS_UPDATED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'config',
      targetId: 'tiers',
      summary: `Escalera de niveles actualizada: ${sorted
        .map(
          (entry) =>
            `${entry.label} $${entry.minSpentUsd}/juegos −${entry.discountPercent}%/otros −${entry.otherProductsDiscountPercent}%`
        )
        .join(', ')}.`,
      ip: clientIp(req),
    });

    ok(res, { tiers: sorted });
  })
);

/**
 * Recalcula el nivel de todos los perfiles con la escalera vigente.
 *
 * Hace falta porque el nivel guardado sólo se refresca al comprar: sin esto,
 * cambiar un umbral no afecta a nadie hasta su próxima orden. Devuelve el
 * detalle de los cambios para poder revisarlos antes de aplicarlos (`dryRun`).
 */
adminRouter.post(
  '/tiers/recalculate',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, z.object({ dryRun: z.boolean().default(true) }));
    const result = await usersService.recalculateAllTiers({ dryRun: body.dryRun });

    if (!body.dryRun) {
      await audit.record({
        action: audit.ACTIONS.TIERS_UPDATED,
        actorUid: currentUser(req).uid,
        actorEmail: currentUser(req).email,
        targetType: 'config',
        targetId: 'tiers.recalculate',
        summary: `Niveles recalculados: ${result.changed.length} de ${result.total} perfiles.`,
        ip: clientIp(req),
      });
    }

    ok(res, result);
  })
);

// ---------------------------------------------------------------------------
// Creadores de contenido
// ---------------------------------------------------------------------------

const creatorSchema = z.object({
  code: z.string().trim().min(3).max(24),
  active: z.boolean().default(true),
  commissionPercent: z.coerce.number().min(0).max(creatorsService.MAX_COMMISSION_PERCENT),
  discountPercent: z.coerce
    .number()
    .min(0)
    .max(creatorsService.MAX_CREATOR_DISCOUNT_PERCENT)
    .default(0),
  notes: z.string().trim().max(300).optional().nullable(),
});

/**
 * Alta o edición de un creador desde la ficha del usuario.
 *
 * Ser creador no se guarda como rol: los roles viajan en los claims del token,
 * son excluyentes entre sí y cambiarlos cierra la sesión del usuario. Ajustar
 * una comisión no debería echar a nadie de la aplicación.
 */
adminRouter.post(
  '/users/:id/creator',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(req, creatorSchema);
    const profile = await usersService.getProfile(id);

    const creator = await creatorsService.upsertCreator(id, {
      code: body.code,
      active: body.active,
      commissionPercent: body.commissionPercent,
      discountPercent: body.discountPercent,
      displayName: profile.displayName,
      email: profile.email,
      notes: body.notes ?? null,
    });

    await audit.record({
      action: audit.ACTIONS.CREATOR_UPDATED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'user',
      targetId: id,
      summary:
        `Creador ${creator.code} ${creator.active ? 'activo' : 'desactivado'}: ` +
        `${creator.commissionPercent}% de comisión, ${creator.discountPercent}% de descuento.`,
      ip: clientIp(req),
    });

    ok(res, { creator });
  })
);

adminRouter.delete(
  '/users/:id/creator',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    // Se desactiva, no se borra: el libro de comisiones es el respaldo de lo
    // que se le pagó, y liberar el código dejaría que otro heredara las
    // atribuciones de su audiencia.
    const creator = await creatorsService.deactivate(id);

    await audit.record({
      action: audit.ACTIONS.CREATOR_DISABLED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'user',
      targetId: id,
      summary: `Creador ${creator.code} desactivado.`,
      ip: clientIp(req),
    });

    ok(res, { creator });
  })
);

adminRouter.get(
  '/creators',
  asyncHandler(async (req, res) => {
    const query = parseQuery(
      req,
      z.object({
        limit: z.coerce.number().int().min(PAGE_LIMIT.min).max(PAGE_LIMIT.max).default(PAGE_LIMIT.default),
        cursor: z.string().max(400).optional(),
      })
    );

    const page = await creatorsService.listCreators(query);
    ok(res, { creators: page.items, nextCursor: page.nextCursor, total: page.total });
  })
);

adminRouter.get(
  '/creators/:id',
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const query = parseQuery(
      req,
      z.object({
        limit: z.coerce.number().int().min(PAGE_LIMIT.min).max(PAGE_LIMIT.max).default(PAGE_LIMIT.default),
        cursor: z.string().max(400).optional(),
        status: z.enum(['pending', 'paid', 'reverted']).optional(),
      })
    );

    const [creator, page] = await Promise.all([
      creatorsService.requireCreator(id),
      creatorsService.listCommissions(id, query),
    ]);

    ok(res, {
      creator,
      commissions: page.items,
      nextCursor: page.nextCursor,
      total: page.total,
    });
  })
);

/** Liquida las comisiones pendientes acreditándolas en la cartera del creador. */
adminRouter.post(
  '/creators/:id/payout',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);

    // Pagarle a una cuenta suspendida es tirar el dinero: el saldo queda ahí
    // pero no puede gastarlo. El sistema de referidos sí tiene este hueco.
    const profile = await usersService.getProfile(id);
    if (profile.banned) {
      throw failedPrecondition('Esa cuenta está suspendida: levanta la suspensión antes de pagar.');
    }

    const result = await creatorsService.payPending(id, { actorUid: currentUser(req).uid });

    await audit.record({
      action: audit.ACTIONS.CREATOR_PAID,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'user',
      targetId: id,
      summary: `Pagadas ${result.entries} comisión(es) por $${result.amountUsd.toFixed(2)}.`,
      data: { payoutId: result.payoutId },
      ip: clientIp(req),
    });

    ok(res, result);
  })
);

// ---------------------------------------------------------------------------
// Modales de la tienda
// ---------------------------------------------------------------------------

const modalSchema = z.object({
  title: z.string().trim().min(2).max(80),
  body: z.string().trim().max(1200).default(''),
  videoUrl: z.string().trim().max(300).default(''),
  imageUrl: z.string().trim().max(500).default(''),
  ctaLabel: z.string().trim().max(40).default(''),
  ctaUrl: z.string().trim().max(300).default(''),
  scrollTarget: z
    .string()
    .trim()
    .max(80)
    .default('')
    .transform((value) => value.replace(/^#+/, '').trim())
    .refine(
      (value) => !value || /^[a-zA-Z0-9_-]+$/.test(value),
      'El ID de scroll sólo admite letras, números, guion y guion bajo.'
    ),
  active: z.boolean().default(false),
  frequency: z.enum(['once', 'daily', 'always']).default('once'),
  placement: z.enum(['home', 'store', 'manual']).default('home'),
  audience: z.enum(['web', 'app', 'both']).default('both'),
  sortOrder: z.coerce.number().int().min(0).max(999).default(99),
});

adminRouter.get(
  '/modals',
  asyncHandler(async (_req, res) => {
    ok(res, { modals: await modalsService.list() });
  })
);

adminRouter.post(
  '/modals',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, modalSchema);
    const modal = await modalsService.save(undefined, body);

    await audit.record({
      action: audit.ACTIONS.MODAL_SAVED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'modal',
      targetId: modal.id,
      summary: `Modal creado: ${modal.title}.`,
      ip: clientIp(req),
    });

    ok(res, { modal }, 201);
  })
);

adminRouter.patch(
  '/modals/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(req, modalSchema);
    const modal = await modalsService.save(id, body);

    await audit.record({
      action: audit.ACTIONS.MODAL_SAVED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'modal',
      targetId: id,
      summary: `Modal actualizado: ${modal.title} (${modal.active ? 'activo' : 'oculto'}).`,
      ip: clientIp(req),
    });

    ok(res, { modal });
  })
);

adminRouter.delete(
  '/modals/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    await modalsService.remove(id);

    await audit.record({
      action: audit.ACTIONS.MODAL_DELETED,
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'modal',
      targetId: id,
      summary: `Modal eliminado: ${id}.`,
      ip: clientIp(req),
    });

    ok(res, { deleted: true });
  })
);

const uploadImageSchema = z.object({
  data: z.string().min(1, 'Se requiere la imagen en base64'),
  folder: z.string().trim().default('banners'),
  filename: z.string().trim().optional(),
  contentType: z.string().trim().optional(),
});

const ALLOWED_UPLOAD_IMAGE_MIMES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
} as const;

type AllowedUploadImageMime = keyof typeof ALLOWED_UPLOAD_IMAGE_MIMES;

function matchesAllowedImageMagicBytes(buffer: Buffer, mimeType: AllowedUploadImageMime): boolean {
  if (mimeType === 'image/jpeg') {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }
  if (mimeType === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mimeType === 'image/gif') {
    if (buffer.length < 6) return false;
    const sig = buffer.subarray(0, 6).toString('ascii');
    return sig === 'GIF87a' || sig === 'GIF89a';
  }
  return false;
}

adminRouter.post(
  '/upload-image',
  requireStaff,
  asyncHandler(async (req, res) => {
    const { data, folder, contentType } = parseBody(req, uploadImageSchema);

    let buffer: Buffer;
    let rawMime = (contentType || 'image/webp').trim().toLowerCase();

    if (data.startsWith('data:')) {
      const match = data.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        rawMime = match[1].trim().toLowerCase();
        buffer = Buffer.from(match[2], 'base64');
      } else {
        buffer = Buffer.from(data.split(',')[1] || data, 'base64');
      }
    } else {
      buffer = Buffer.from(data, 'base64');
    }

    const normalizedMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    if (!(normalizedMime in ALLOWED_UPLOAD_IMAGE_MIMES)) {
      throw invalidArgument('Sólo se permiten imágenes JPEG, PNG, WEBP o GIF (sin SVG).');
    }
    const mimeType = normalizedMime as AllowedUploadImageMime;

    if (buffer.length > 5 * 1024 * 1024) {
      throw invalidArgument('La imagen no puede pesar más de 5 MB.');
    }

    if (!matchesAllowedImageMagicBytes(buffer, mimeType)) {
      throw invalidArgument('El contenido del archivo no coincide con una imagen válida.');
    }

    const bucketName = process.env.STORAGE_BUCKET || 'refill-e254f-catalogo';
    const bucket = getStorage().bucket(bucketName);
    const ext = ALLOWED_UPLOAD_IMAGE_MIMES[mimeType];

    const safeFolder = folder.replace(/[^a-zA-Z0-9_-]/g, '') || 'banners';
    const fileId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const filePath = `catalog/${safeFolder}/${fileId}.${ext}`;

    const downloadToken = randomUUID();
    const file = bucket.file(filePath);

    await file.save(buffer, {
      metadata: {
        contentType: mimeType,
        cacheControl: 'public, max-age=31536000',
        metadata: {
          firebaseStorageDownloadTokens: downloadToken,
        },
      },
    });

    try {
      await file.makePublic();
    } catch (_) {}

    const publicUrl = `https://storage.googleapis.com/${bucket.name}/${filePath}`;
    const firebaseUrl = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(filePath)}?alt=media&token=${downloadToken}`;

    ok(res, { url: publicUrl, firebaseUrl, path: filePath });
  })
);

// ===========================================================================
// Control de Caja en Bs por Cuenta Bancaria (`bankLedger`)
// ===========================================================================

const bankLedgerQuerySchema = z.object({
  accountKey: z.string().trim().min(3).max(80).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  valuationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const bcvRateParamSchema = z.object({
  dateKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const upsertBcvRateSchema = z.object({
  rate: z.coerce.number().positive().finite(),
});

const createWithdrawalSchema = z.object({
  accountKey: z.string().trim().min(3).max(80),
  amountBs: z.coerce.number().positive(),
  note: z.string().trim().min(1).max(300),
  reference: z.string().trim().max(60).optional().nullable(),
});

adminRouter.get(
  '/bank-ledger',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const query = parseQuery(req, bankLedgerQuerySchema);
    const report = await bankLedgerService.getLedgerReport(query);
    ok(res, report);
  })
);

adminRouter.get(
  '/bank-ledger/linkable',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const query = parseQuery(
      req,
      z.object({
        reference: z.string().trim().max(80).optional(),
        q: z.string().trim().max(80).optional(),
        limit: z.coerce.number().int().min(1).max(50).optional().default(25),
      })
    );
    const data = await bankLedgerService.listLinkableInflows(query);
    ok(res, data);
  })
);

adminRouter.post(
  '/bank-ledger/withdrawals',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, createWithdrawalSchema);
    const actor = currentUser(req);
    const entry = await bankLedgerService.recordWithdrawal({
      accountKey: body.accountKey,
      amountBs: body.amountBs,
      note: body.note,
      reference: body.reference ?? null,
      createdBy: actor.email || actor.uid,
    });

    await audit.record({
      action: audit.ACTIONS.BANK_LEDGER_WITHDRAWAL_CREATED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'bankLedger',
      targetId: entry.id,
      summary: `Retiro de ${entry.amountBs.toFixed(2)} Bs registrado en ${entry.accountKey}: ${entry.note}.`,
      data: {
        accountKey: entry.accountKey,
        amountBs: entry.amountBs,
        reference: entry.reference,
        note: entry.note,
      },
      ip: clientIp(req),
    });

    const report = await bankLedgerService.getLedgerReport({ accountKey: entry.accountKey });
    ok(res, { entry, report });
  })
);

adminRouter.delete(
  '/bank-ledger/withdrawals/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const actor = currentUser(req);
    const deleted = await bankLedgerService.deleteWithdrawal(id);

    await audit.record({
      action: audit.ACTIONS.BANK_LEDGER_WITHDRAWAL_DELETED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'bankLedger',
      targetId: deleted.id,
      summary: `Retiro de ${deleted.amountBs.toFixed(2)} Bs eliminado en ${deleted.accountKey}.`,
      data: {
        accountKey: deleted.accountKey,
        amountBs: deleted.amountBs,
        reference: deleted.reference,
        note: deleted.note,
      },
      ip: clientIp(req),
    });

    ok(res, { deleted: true, id: deleted.id });
  })
);

adminRouter.put(
  '/bank-ledger/bcv-rates/:dateKey',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { dateKey } = parseParams(req, bcvRateParamSchema);
    const body = parseBody(req, upsertBcvRateSchema);
    const actor = currentUser(req);
    const { saved, previousRate } = await bcvRatesService.setManualBcvRate(
      dateKey,
      body.rate,
      actor.email || actor.uid
    );

    await audit.record({
      action: audit.ACTIONS.BANK_LEDGER_BCV_RATE_UPDATED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'bcvRates',
      targetId: dateKey,
      summary: `Tasa BCV real manual para ${dateKey}: ${saved.rate.toFixed(4)} Bs/USD${previousRate ? ` (antes ${previousRate.toFixed(4)})` : ''}.`,
      data: {
        dateKey,
        previousRate,
        rate: saved.rate,
        source: saved.source,
      },
      ip: clientIp(req),
    });

    ok(res, { rate: saved });
  })
);

// ---------------------------------------------------------------------------
// Gestor personal de cuentas del administrador (privado, sin entrega automática)
// ---------------------------------------------------------------------------

const inventoryStatusSchema = z.enum(['available', 'in_use', 'disabled', 'delivered']);
const inventoryWritableStatusSchema = z.enum(['available', 'in_use', 'disabled']);

adminRouter.get(
  '/inventory',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const query = parseQuery(
      req,
      z.object({
        status: inventoryStatusSchema.optional(),
        serviceName: z.string().trim().max(80).optional(),
        productId: z.string().trim().max(80).optional(),
        q: z.string().trim().max(120).optional(),
        search: z.string().trim().max(120).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(200),
      })
    );
    const result = await accountInventoryService.listInventory(query);
    ok(res, result);
  })
);

adminRouter.post(
  '/inventory',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const actor = currentUser(req);
    const body = parseBody(
      req,
      z.object({
        productId: z.string().trim().max(80).optional().nullable(),
        serviceName: z.string().trim().max(80).optional(),
        assignedTo: z.string().trim().max(100).optional().nullable(),
        status: inventoryWritableStatusSchema.optional(),
        email: z.string().trim().max(160).optional(),
        password: z.string().trim().max(200).optional(),
        emailPassword: z.string().trim().max(200).optional().nullable(),
        notes: z.string().trim().max(500).optional().nullable(),
        rawText: z.string().max(50000).optional(),
        items: z
          .array(
            z.object({
              serviceName: z.string().trim().max(80).optional(),
              email: z.string().trim().max(160),
              password: z.string().trim().max(200),
              emailPassword: z.string().trim().max(200).optional().nullable(),
              assignedTo: z.string().trim().max(100).optional().nullable(),
              notes: z.string().trim().max(500).optional().nullable(),
              status: inventoryWritableStatusSchema.optional(),
            })
          )
          .max(200)
          .optional(),
      })
    );

    const items =
      Array.isArray(body.items) && body.items.length > 0
        ? body.items
        : body.email && body.password
          ? [
              {
                serviceName: body.serviceName,
                email: body.email,
                password: body.password,
                emailPassword: body.emailPassword ?? null,
                assignedTo: body.assignedTo ?? null,
                notes: body.notes ?? null,
                status: body.status,
              },
            ]
          : undefined;

    const result = await accountInventoryService.createInventoryAccounts({
      productId: body.productId ?? null,
      serviceName: body.serviceName,
      assignedTo: body.assignedTo ?? null,
      status: body.status,
      items,
      rawText: body.rawText,
      notes: body.notes ?? null,
      createdBy: actor.email || actor.uid,
    });

    await audit.record({
      action: audit.ACTIONS.PRODUCT_UPDATED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'accountInventory',
      targetId: accountInventoryService.normalizeServiceName(body.serviceName),
      summary: `Mis Cuentas actualizado: +${result.createdCount} cuenta(s), ${result.skippedDuplicates.length} duplicada(s), ${result.invalid.length} inválida(s).`,
      ip: clientIp(req),
    });

    ok(res, result, 201);
  })
);

adminRouter.patch(
  '/inventory/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const actor = currentUser(req);
    const { id } = parseParams(req, z.object({ id: z.string().min(1) }));
    const body = parseBody(
      req,
      z.object({
        serviceName: z.string().trim().max(80).optional(),
        email: z.string().trim().max(160).optional(),
        password: z.string().trim().max(200).optional(),
        emailPassword: z.string().trim().max(200).optional().nullable(),
        assignedTo: z.string().trim().max(100).optional().nullable(),
        notes: z.string().trim().max(500).optional().nullable(),
        status: inventoryWritableStatusSchema.optional(),
      })
    );
    const item = await accountInventoryService.updateInventoryAccount(id, body);
    await audit.record({
      action: audit.ACTIONS.PRODUCT_UPDATED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'accountInventory',
      targetId: id,
      summary: `Cuenta personal ${id} (${item.serviceName}) actualizada (${item.status}).`,
      ip: clientIp(req),
    });
    ok(res, { item });
  })
);

adminRouter.delete(
  '/inventory/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const actor = currentUser(req);
    const { id } = parseParams(req, z.object({ id: z.string().min(1) }));
    await accountInventoryService.deleteInventoryAccount(id);
    await audit.record({
      action: audit.ACTIONS.PRODUCT_UPDATED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'accountInventory',
      targetId: id,
      summary: `Cuenta personal ${id} eliminada.`,
      ip: clientIp(req),
    });
    ok(res, { deleted: true });
  })
);

// ---------------------------------------------------------------------------
// Verificador de Pagos / Venta Directa (fuera de catálogo) — Solo Admin
// ---------------------------------------------------------------------------

const checkPaymentSchema = z.object({
  reference: z.string().trim().min(4).max(60),
  expectedAmountBs: z.number().positive().optional().nullable(),
  date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  account: z.enum(['bdv', 'binance']).optional().default('bdv'),
});

const lookupCustomerQuerySchema = z.object({
  email: z.string().trim().max(180).optional(),
  phone: z.string().trim().max(40).optional(),
});

const registerDirectSaleSchema = z.object({
  productName: z.string().trim().min(2).max(160),
  notes: z.string().trim().max(500).optional().nullable(),
  paymentMethod: z.enum(['pago_movil', 'binance', 'efectivo', 'otro']).default('pago_movil'),
  paymentReference: z.string().trim().max(80).optional().nullable(),
  skipBankVerification: z.boolean().optional().default(false),
  salePriceBs: z.number().nonnegative().optional().nullable(),
  salePriceUsd: z.number().nonnegative().optional().nullable(),
  costAmount: z.number().nonnegative().optional().default(0),
  costCurrency: z.enum(['USD', 'BS']).optional().default('USD'),
  customerEmail: z.string().trim().email().max(180).optional().nullable().or(z.literal('')),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  customerName: z.string().trim().max(120).optional().nullable(),
});

adminRouter.post(
  '/payment-verifier/check',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, checkPaymentSchema);
    const result = await adminPaymentVerifier.checkDirectPayment({
      reference: body.reference,
      expectedAmountBs: body.expectedAmountBs ?? null,
      date: body.date ?? null,
      account: body.account,
    });
    ok(res, result);
  })
);

adminRouter.get(
  '/payment-verifier/lookup-customer',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const query = parseQuery(req, lookupCustomerQuerySchema);
    const result = await adminPaymentVerifier.lookupCustomer({
      email: query.email ?? null,
      phone: query.phone ?? null,
    });
    ok(res, result);
  })
);

adminRouter.post(
  '/payment-verifier/register',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, registerDirectSaleSchema);
    const actor = currentUser(req);
    const result = await adminPaymentVerifier.registerDirectSale(
      {
        productName: body.productName,
        notes: body.notes ?? null,
        paymentMethod: body.paymentMethod,
        paymentReference: body.paymentReference ?? null,
        skipBankVerification: body.skipBankVerification,
        salePriceBs: body.salePriceBs ?? null,
        salePriceUsd: body.salePriceUsd ?? null,
        costAmount: body.costAmount,
        costCurrency: body.costCurrency,
        customerEmail: body.customerEmail ? body.customerEmail : null,
        customerPhone: body.customerPhone ?? null,
        customerName: body.customerName ?? null,
      },
      { uid: actor.uid, email: actor.email }
    );

    await audit.record({
      action: audit.ACTIONS.DIRECT_SALE_REGISTERED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'order',
      targetId: result.order.id,
      summary: `Venta directa ${result.order.code}: ${result.order.productName} ($${result.financials.salePriceUsd.toFixed(2)} USD / utilidad $${result.financials.profitUsd.toFixed(2)} USD).`,
      data: {
        code: result.order.code,
        paymentMethod: body.paymentMethod,
        paymentReference: result.order.payment.reference,
        pabiloVerified: result.order.directSale?.pabiloVerified ?? false,
        bankLedgerRecorded: result.bankLedgerRecorded,
        customerLinked: result.customerLookup.found,
      },
      ip: clientIp(req),
    });

    ok(res, {
      order: {
        id: result.order.id,
        code: result.order.code,
        status: result.order.status,
        productName: result.order.productName,
        userId: result.order.userId ?? null,
        paymentReference: result.order.payment.reference,
      },
      financials: result.financials,
      customerLookup: result.customerLookup,
      bankLedgerRecorded: result.bankLedgerRecorded,
    });
  })
);

adminRouter.get(
  '/payment-verifier/recent',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const query = parseQuery(
      req,
      z.object({ limit: z.coerce.number().int().min(1).max(100).optional().default(20) })
    );
    const data = await adminPaymentVerifier.listRecentDirectSales(query.limit);
    ok(res, data);
  })
);

// ---------------------------------------------------------------------------
// Contingencia Bancaria (Quema de referencias, rescate y órdenes manuales)
// ---------------------------------------------------------------------------

const burnReferenceSchema = z.object({
  reference: z.string().trim().min(4).max(60),
  alternateReferences: z.array(z.string().trim().max(60)).max(10).optional().default([]),
  amountBs: z.coerce.number().finite().positive().max(1_000_000_000),
  bankAccountId: z.string().trim().max(120).optional().nullable(),
  note: z.string().trim().max(500).optional().nullable(),
  orderCode: z.string().trim().max(40).optional().nullable(),
});

const manualApproveOrderSchema = z.object({
  reference: z.string().trim().min(4).max(60),
  amountBs: z.coerce.number().finite().positive().max(1_000_000_000).optional().nullable(),
  bankAccountId: z.string().trim().max(120).optional().nullable(),
  dispatchMode: z.enum(['auto_dispatch', 'mark_completed_only']),
  note: z.string().trim().max(500).optional().nullable(),
});

const manualCreateOrderSchema = z.object({
  itemMode: z.enum(['catalog', 'custom']).optional().default('catalog'),
  userId: z.string().trim().max(128).optional().nullable(),
  userQuery: z.string().trim().max(180).optional().nullable(),
  customerName: z.string().trim().max(120).optional().nullable(),
  customerPhone: z.string().trim().max(40).optional().nullable(),
  gameId: z.string().trim().max(120).optional().nullable(),
  productId: z.string().trim().max(160).optional().nullable(),
  customGameId: z.string().trim().max(120).optional().nullable(),
  customGameName: z.string().trim().max(120).optional().nullable(),
  customProductName: z.string().trim().max(160).optional().nullable(),
  targetPayload: z.string().trim().max(300).optional().nullable(),
  playerFields: z.record(z.string().max(300)).optional().default({}),
  quantity: z.coerce.number().int().min(1).max(10).optional().default(1),
  priceUsd: z.coerce.number().finite().nonnegative().max(100_000).optional().nullable(),
  costUsd: z.coerce.number().finite().nonnegative().max(100_000).optional().nullable(),
  saleAmountBs: z.coerce.number().finite().positive().max(1_000_000_000).optional().nullable(),
  paidBs: z.coerce.number().finite().nonnegative().max(1_000_000_000).optional().nullable(),
  amountBs: z.coerce.number().finite().positive().max(1_000_000_000).optional().nullable(),
  markOverpaymentAsPendingRefund: z.boolean().optional().default(false),
  source: z
    .enum(['whatsapp', 'web', 'transferencia', 'manual_admin'])
    .optional()
    .nullable(),
  ledgerMode: z.enum(['create_new', 'link_existing', 'none']).optional().default('create_new'),
  existingLedgerId: z.string().trim().max(200).optional().nullable(),
  paymentMethod: z
    .enum(['pagomovil_bdv', 'transfer', 'binance_pay', 'wallet'])
    .optional()
    .nullable(),
  paymentLabel: z.string().trim().max(80).optional().nullable(),
  reference: z.string().trim().max(60).optional().nullable(),
  alternateReferences: z.array(z.string().trim().max(60)).max(10).optional().default([]),
  bankAccountId: z.string().trim().max(120).optional().nullable(),
  verifyWithPabilo: z.boolean().optional().default(false),
  preverifiedPabilo: z
    .object({
      pabiloPaymentId: z.string().trim().max(120).optional().nullable(),
      bankReferenceId: z.string().trim().max(80).optional().nullable(),
    })
    .optional()
    .nullable(),
  initialStatus: z.enum(['completed', 'awaiting_manual']).optional().nullable(),
  dispatchMode: z
    .enum(['auto_dispatch', 'mark_completed_only'])
    .optional()
    .default('mark_completed_only'),
  note: z.string().trim().max(500).optional().nullable(),
});

adminRouter.post(
  '/payments/burn-reference',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, burnReferenceSchema);
    const actor = currentUser(req);
    const result = await bankContingency.burnPaymentReference(actor, {
      reference: body.reference,
      alternateReferences: body.alternateReferences,
      amountBs: body.amountBs,
      bankAccountId: body.bankAccountId ?? null,
      note: body.note ?? null,
      orderCode: body.orderCode ?? null,
    });

    await audit.record({
      action: audit.ACTIONS.PAYMENT_REF_BURNED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'paymentRefs',
      targetId: result.reference,
      summary: `Referencia ${result.reference} quemada manualmente (${result.amountBs.toFixed(2)} Bs${result.alternateReferences.length ? `, +${result.alternateReferences.length} alternas` : ''}${result.orderCode ? ` · ${result.orderCode}` : ''}).`,
      data: {
        reference: result.reference,
        alternateReferences: result.alternateReferences,
        lockIds: result.lockIds,
        amountBs: result.amountBs,
        bankAccountId: result.bankAccountId,
        orderCode: result.orderCode,
        note: result.note,
      },
      ip: clientIp(req),
    });

    ok(res, result);
  })
);

adminRouter.post(
  '/orders/:id/manual-approve',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { id } = parseParams(req, idParam);
    const body = parseBody(req, manualApproveOrderSchema);
    const actor = currentUser(req);
    const result = await bankContingency.manualApproveOrder(actor, {
      orderId: id,
      reference: body.reference,
      amountBs: body.amountBs ?? null,
      bankAccountId: body.bankAccountId ?? null,
      dispatchMode: body.dispatchMode,
      note: body.note ?? null,
    });

    await audit.record({
      action: audit.ACTIONS.ORDER_MANUAL_APPROVED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'order',
      targetId: result.order.id,
      summary: `Orden ${result.order.code} aprobada manualmente (contingencia, modo ${result.dispatchMode}, ref ${result.reference}, ${result.amountBs.toFixed(2)} Bs).`,
      data: {
        code: result.order.code,
        reference: result.reference,
        amountBs: result.amountBs,
        bankAccountId: result.bankAccountId,
        dispatchMode: result.dispatchMode,
        bankLedgerRecorded: result.bankLedgerRecorded,
        dispatched: result.dispatched,
        note: body.note ?? null,
      },
      ip: clientIp(req),
    });

    ok(res, result);
  })
);

adminRouter.post(
  '/orders/manual-create',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(req, manualCreateOrderSchema);
    const actor = currentUser(req);
    const result = await bankContingency.manualCreateOrder(actor, {
      itemMode: body.itemMode,
      userId: body.userId ?? null,
      userQuery: body.userQuery ?? null,
      customerName: body.customerName ?? null,
      customerPhone: body.customerPhone ?? null,
      gameId: body.gameId ?? null,
      productId: body.productId ?? null,
      customGameId: body.customGameId ?? null,
      customGameName: body.customGameName ?? null,
      customProductName: body.customProductName ?? null,
      targetPayload: body.targetPayload ?? null,
      playerFields: body.playerFields,
      quantity: body.quantity,
      priceUsd: body.priceUsd ?? null,
      costUsd: body.costUsd ?? null,
      saleAmountBs: body.saleAmountBs ?? null,
      paidBs: body.paidBs ?? null,
      amountBs: body.amountBs ?? null,
      markOverpaymentAsPendingRefund: body.markOverpaymentAsPendingRefund,
      source: body.source ?? null,
      ledgerMode: body.ledgerMode,
      existingLedgerId: body.existingLedgerId ?? null,
      paymentMethod: body.paymentMethod ?? null,
      paymentLabel: body.paymentLabel ?? null,
      reference: body.reference ?? null,
      alternateReferences: body.alternateReferences,
      bankAccountId: body.bankAccountId ?? null,
      verifyWithPabilo: body.verifyWithPabilo,
      preverifiedPabilo: body.preverifiedPabilo ?? null,
      initialStatus: body.initialStatus ?? null,
      dispatchMode: body.dispatchMode,
      note: body.note ?? null,
    });

    await audit.record({
      action: audit.ACTIONS.ORDER_MANUAL_CREATED,
      actorUid: actor.uid,
      actorEmail: actor.email,
      targetType: 'order',
      targetId: result.order.id,
      summary: `Orden manual ${result.order.code} creada (${result.itemMode}, origen ${result.source}, caja ${result.ledgerMode}, estado ${result.initialStatus}${result.pabiloVerification.verified ? ', Pabilo OK' : ''}${result.reference ? `, ref ${result.reference}` : ''}, venta ${result.saleAmountBs.toFixed(2)} Bs, pagado ${result.paidBs.toFixed(2)} Bs${result.overpaymentBs > 0 ? `, sobrante ${result.overpaymentBs.toFixed(2)} Bs` : ''}).`,
      data: {
        code: result.order.code,
        itemMode: result.itemMode,
        source: result.source,
        ledgerMode: result.ledgerMode,
        linkedLedgerId: result.linkedLedgerId,
        reference: result.reference || null,
        alternateReferences: result.alternateReferences,
        lockedReferences: result.lockedReferences,
        relinkedLockIds: result.relinkedLockIds,
        pabiloVerification: result.pabiloVerification,
        amountBs: result.amountBs,
        saleAmountBs: result.saleAmountBs,
        paidBs: result.paidBs,
        overpaymentBs: result.overpaymentBs,
        pendingRefundBs: result.pendingRefundBs,
        priceUsd: result.priceUsd,
        costUsd: result.costUsd,
        profitUsd: result.profitUsd,
        bankAccountId: result.bankAccountId,
        initialStatus: result.initialStatus,
        dispatchMode: result.dispatchMode,
        gameId: result.order.gameId,
        productId: result.order.productId,
        customGameName: body.customGameName ?? null,
        customProductName: body.customProductName ?? null,
        quantity: body.quantity,
        customerMatched: result.customerMatched,
        customerMatchedBy: result.customerMatchedBy,
        bankLedgerRecorded: result.bankLedgerRecorded,
        bankLedgerLinked: result.bankLedgerLinked,
        dispatched: result.dispatched,
        note: body.note ?? null,
      },
      ip: clientIp(req),
    });

    ok(res, result);
  })
);

// ---------------------------------------------------------------------------
// Reseñas verificadas y buzón de sugerencias privadas
// ---------------------------------------------------------------------------

adminRouter.get(
  '/reviews',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const query = parseQuery(
      req,
      z.object({
        tab: z.enum(['reviews', 'suggestions']).optional().default('reviews'),
        visibility: z.enum(['all', 'public', 'hidden']).optional().default('all'),
        onlyUnread: z
          .union([z.boolean(), z.enum(['true', 'false'])])
          .optional()
          .transform((v) => v === true || v === 'true'),
        rating: z.coerce.number().int().min(1).max(5).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional().default(30),
        cursor: z.string().max(200).optional(),
      })
    );
    const data = await reviewsService.listAdminReviews(query);
    ok(res, data);
  })
);

adminRouter.patch(
  '/reviews/:userId',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { userId } = parseParams(req, z.object({ userId: z.string().min(1).max(128) }));
    const body = parseBody(
      req,
      z.object({
        hiddenByAdmin: z.boolean(),
        hiddenReason: z.string().max(300).optional().nullable(),
      })
    );
    const result = await reviewsService.moderateReview(userId, body);
    await audit.record({
      action: body.hiddenByAdmin ? 'review.hidden' : 'review.restored',
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'review',
      targetId: userId,
      summary: body.hiddenByAdmin ? `Reseña de ${userId} ocultada` : `Reseña de ${userId} restaurada`,
      data: { hiddenByAdmin: result.hiddenByAdmin, hiddenReason: result.hiddenReason },
      ip: clientIp(req),
    });
    ok(res, result);
  })
);

adminRouter.patch(
  '/feedback/:orderId',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { orderId } = parseParams(req, z.object({ orderId: z.string().min(1).max(128) }));
    const body = parseBody(req, z.object({ read: z.boolean() }));
    const result = await reviewsService.setFeedbackRead(orderId, body.read);
    await audit.record({
      action: body.read ? 'feedback.marked_read' : 'feedback.marked_unread',
      actorUid: currentUser(req).uid,
      actorEmail: currentUser(req).email,
      targetType: 'order_feedback',
      targetId: orderId,
      summary: body.read ? `Sugerencia ${orderId} marcada como leída` : `Sugerencia ${orderId} marcada como no leída`,
      data: { read: result.read },
      ip: clientIp(req),
    });
    ok(res, result);
  })
);

