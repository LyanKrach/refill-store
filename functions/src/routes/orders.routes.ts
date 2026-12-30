/** Endpoints de compra: crear orden, verificar pago, consultar y cancelar. */
import { Router } from 'express';
import { z } from 'zod';
import {
  asyncHandler,
  clientIp,
  ok,
  parseBody,
  parseParams,
  parseQuery,
  userAgent,
} from '../lib/http';
import { requireAuth, currentUser } from '../middleware/auth';
import { geminiGlobalRateLimit, rateLimit } from '../middleware/rateLimit';
import * as ordersService from '../services/orders';
import * as usersService from '../services/users';
import * as couponsService from '../services/coupons';
import * as creatorsService from '../services/creators';
import { buildManualHandoff } from '../services/whatsapp';
import * as catalog from '../services/catalog';
import * as centralOne from '../services/centralOne';
import * as paymentProofVision from '../services/paymentProofVision';
import * as reviewsService from '../services/reviews';
import { listEvents } from '../services/orderEvents';
import { getConfig } from '../services/settings';
import { isEffectiveMaintenanceActive } from '../lib/maintenance';
import { invalidArgument, maintenance } from '../lib/errors';
import { round, usdToBs } from '../lib/money';
import * as tiers from '../lib/tiers';
import type { Game, Product } from '../types/models';

export const ordersRouter = Router();

ordersRouter.use(requireAuth);

const orderIdParam = z.object({ orderId: z.string().min(1) });

/**
 * El esquema deja hasta 10 unidades para cualquier producto; las recargas de
 * Central One se limitan a 1 (ver `catalog.maxOrderQuantity`). Se comprueba
 * igual en la vista previa para que el comprador vea el aviso antes de pagar.
 */
function assertOrderQuantity(product: Product, game: Game, quantity: number): void {
  const max = catalog.maxOrderQuantity(product, game);
  if (max !== null && quantity > max) {
    throw invalidArgument(
      max === 1
        ? 'Esta recarga se compra de a una unidad por orden. Si necesitas más, crea otra orden al terminar.'
        : `Puedes comprar hasta ${max} unidades de este producto por orden.`
    );
  }
}

// ---------------------------------------------------------------------------
// Crear orden
// ---------------------------------------------------------------------------

const createOrderSchema = z.object({
  gameId: z.string().min(1),
  productId: z.string().min(1),
  /**
   * Datos de la cuenta a recargar, por clave de campo.
   *
   * Aquí sólo se acotan tamaños: qué campos existen, cuáles son obligatorios y
   * con qué patrón se validan lo decide el juego, y eso vive en el servicio.
   * Ya no se puede exigir «sólo números» porque hay juegos que piden correo y
   * contraseña.
   */
  playerFields: z.record(z.string().min(1).max(40), z.string().trim().max(120)).optional(),
  /** Formato anterior: un único ID suelto. Se mantiene por compatibilidad. */
  playerId: z.string().trim().max(120).optional(),
  playerNickname: z.string().trim().max(100).optional().nullable(),
  quantity: z.coerce.number().int().min(1).max(10).default(1),
  couponCode: z.string().trim().max(32).optional().nullable(),
  clientPlatform: z.enum(['web', 'app']).default('web'),
  creatorCode: z.string().trim().max(32).optional().nullable(),
  paymentMethod: z.enum(['pagomovil_bdv', 'transfer', 'binance_pay']).optional(),
  contactPhone: z
    .string()
    .trim()
    .regex(/^[\d+\s()-]{7,20}$/, 'Teléfono inválido.')
    .optional()
    .nullable(),
  deliveryEmail: z.string().trim().max(120).optional().nullable(),
  targetEmail: z.string().trim().max(120).optional().nullable(),
  useWallet: z.boolean().default(false),
  walletAmountUsd: z.number().min(0).finite().optional(),
  customerNote: z.string().trim().max(300).optional().nullable(),
});

const orderCreateUidLimit = rateLimit({
  name: 'order_create_uid',
  max: 5,
  windowSeconds: 900,
  keyResolver: (req) => req.user?.uid ?? clientIp(req) ?? 'anon',
  message: 'Creaste muchas órdenes seguidas. Espera 15 minutos.',
});

const orderCreateIpLimit = rateLimit({
  name: 'order_create_ip',
  max: 10,
  windowSeconds: 900,
  keyResolver: (req) => clientIp(req) ?? 'anon',
  message: 'Demasiadas órdenes desde esta conexión. Espera unos minutos.',
});

const cartOrderItemSchema = z.object({
  gameId: z.string().min(1).max(80),
  productId: z.string().min(1).max(120),
  quantity: z.coerce.number().int().min(1).max(10).default(1),
  playerFields: z.record(z.string().min(1).max(40), z.string().trim().max(120)).optional(),
  playerId: z.string().trim().max(120).optional(),
  serverId: z.string().trim().max(120).optional().nullable(),
  playerNickname: z.string().trim().max(100).optional().nullable(),
  deliveryEmail: z.string().trim().max(120).optional().nullable(),
  targetEmail: z.string().trim().max(120).optional().nullable(),
  contactPhone: z
    .string()
    .trim()
    .regex(/^[\d+\s()-]{7,20}$/, 'Teléfono inválido.')
    .optional()
    .nullable(),
  manualData: z.record(z.string().min(1).max(40), z.string().trim().max(300)).optional().nullable(),
});

const createCartOrderSchema = z.object({
  items: z
    .array(cartOrderItemSchema)
    .min(1, 'El carrito debe contener al menos un producto.')
    .max(15, 'Máximo 15 líneas por orden.'),
  couponCode: z.string().trim().max(32).optional().nullable(),
  clientPlatform: z.enum(['web', 'app']).default('web'),
  creatorCode: z.string().trim().max(32).optional().nullable(),
  paymentMethod: z.enum(['pagomovil_bdv', 'transfer', 'binance_pay']).optional(),
  contactPhone: z
    .string()
    .trim()
    .regex(/^[\d+\s()-]{7,20}$/, 'Teléfono inválido.')
    .optional()
    .nullable(),
  deliveryEmail: z.string().trim().max(120).optional().nullable(),
  targetEmail: z.string().trim().max(120).optional().nullable(),
  useWallet: z.boolean().default(false),
  walletAmountUsd: z.number().min(0).finite().optional(),
  customerNote: z.string().trim().max(300).optional().nullable(),
});

ordersRouter.post(
  '/',
  orderCreateUidLimit,
  orderCreateIpLimit,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const currentConfig = await getConfig();
    if (isEffectiveMaintenanceActive(currentConfig) && !user.isStaff) {
      throw maintenance(currentConfig.features.maintenanceMessage);
    }

    const isCartPayload =
      Boolean(req.body) &&
      typeof req.body === 'object' &&
      Object.prototype.hasOwnProperty.call(req.body, 'items') &&
      req.body.items !== undefined;

    if (isCartPayload) {
      const body = parseBody(req, createCartOrderSchema);
      const profile = await usersService.ensureProfile(user, {
        ip: clientIp(req),
        userAgent: userAgent(req),
      });
      const uniqueGameIds = [...new Set(body.items.map((item) => item.gameId))];
      await Promise.all(uniqueGameIds.map((gid) => catalog.getGame(gid)));

      const order = await ordersService.createCartOrder(user, profile, {
        items: body.items.map((item) => ({
          gameId: item.gameId,
          productId: item.productId,
          quantity: item.quantity,
          playerFields: item.playerFields,
          playerId: item.playerId,
          serverId: item.serverId ?? null,
          playerNickname: item.playerNickname ?? null,
          deliveryEmail: item.deliveryEmail ?? null,
          targetEmail: item.targetEmail ?? null,
          contactPhone: item.contactPhone ?? null,
          manualData: item.manualData ?? null,
        })),
        couponCode: body.couponCode ?? null,
        clientPlatform: body.clientPlatform,
        creatorCode: body.creatorCode ?? null,
        paymentMethod: body.paymentMethod,
        contactPhone: body.contactPhone ?? null,
        deliveryEmail: body.deliveryEmail ?? null,
        targetEmail: body.targetEmail ?? null,
        useWallet: body.useWallet,
        walletAmountUsd: body.walletAmountUsd,
        customerNote: body.customerNote ?? null,
        ip: clientIp(req),
        userAgent: userAgent(req),
      });

      const config = await getConfig();
      ok(
        res,
        {
          order: ordersService.toCustomerOrder(order),
          payment: ordersService.toPaymentInstructions(order, config),
        },
        201
      );
      return;
    }

    const body = parseBody(req, createOrderSchema);
    const profile = await usersService.ensureProfile(user, {
      ip: clientIp(req),
      userAgent: userAgent(req),
    });
    const [game, product] = await Promise.all([
      catalog.getGame(body.gameId),
      catalog.getProduct(body.productId),
    ]);
    if (product.gameId !== game.id) {
      throw invalidArgument('El paquete no corresponde al juego seleccionado.');
    }
    assertOrderQuantity(product, game, body.quantity);

    const order = await ordersService.createOrder(user, profile, {
      gameId: body.gameId,
      productId: body.productId,
      playerFields: body.playerFields ?? body.playerId ?? {},
      playerNickname: body.playerNickname ?? null,
      quantity: body.quantity,
      couponCode: body.couponCode ?? null,
      clientPlatform: body.clientPlatform,
      creatorCode: body.creatorCode ?? null,
      paymentMethod: body.paymentMethod,
      contactPhone: body.contactPhone ?? null,
      deliveryEmail: body.deliveryEmail ?? null,
      targetEmail: body.targetEmail ?? null,
      useWallet: body.useWallet,
      walletAmountUsd: body.walletAmountUsd,
      customerNote: body.customerNote ?? null,
      ip: clientIp(req),
      userAgent: userAgent(req),
    });

    const config = await getConfig();
    ok(
      res,
      {
        order: ordersService.toCustomerOrder(order),
        payment: ordersService.toPaymentInstructions(order, config),
      },
      201
    );
  })
);

const createSteamGiftOrderSchema = z.object({
  appId: z.coerce.number().int().positive(),
  steamFriendCode: z
    .string()
    .trim()
    .regex(/^\d{4,15}$/, 'El Código de Amigo de Steam debe contener solo dígitos (4 a 15).'),
  whatsapp: z
    .string()
    .trim()
    .regex(/^[\d+\s()-]{7,20}$/, 'Ingresa un número de WhatsApp válido.'),
  regionConfirmed: z.literal(true, {
    errorMap: () => ({
      message: 'Debes confirmar que tu cuenta de Steam es región Venezuela (USD-LATAM).',
    }),
  }),
  paymentMethod: z.enum(['pagomovil_bdv', 'transfer', 'binance_pay']).default('pagomovil_bdv'),
});

/** Crea una orden `steam_gift` recalculando el precio directamente desde Steam `cc=VE`. */
ordersRouter.post(
  '/steam-gift',
  orderCreateUidLimit,
  orderCreateIpLimit,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const currentConfig = await getConfig();
    if (isEffectiveMaintenanceActive(currentConfig) && !user.isStaff) {
      throw maintenance(currentConfig.features.maintenanceMessage);
    }
    const body = parseBody(req, createSteamGiftOrderSchema);
    const profile = await usersService.ensureProfile(user, {
      ip: clientIp(req),
      userAgent: userAgent(req),
    });

    const order = await ordersService.createSteamGiftOrder(user, profile, {
      appId: body.appId,
      steamFriendCode: body.steamFriendCode,
      whatsapp: body.whatsapp,
      regionConfirmed: body.regionConfirmed,
      paymentMethod: body.paymentMethod,
      ip: clientIp(req),
      userAgent: userAgent(req),
    });

    const config = await getConfig();
    ok(
      res,
      {
        order: ordersService.toCustomerOrder(order),
        payment: ordersService.toPaymentInstructions(order, config),
      },
      201
    );
  })
);

const topupSchema = z.object({
  amountUsd: z.coerce.number().min(1, 'El mínimo es $1.').max(100, 'El máximo por ahora es $100.'),
  paymentMethod: z.enum(['pagomovil_bdv', 'transfer', 'binance_pay']).default('pagomovil_bdv'),
});

ordersRouter.post(
  '/topup',
  orderCreateUidLimit,
  orderCreateIpLimit,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const body = parseBody(req, topupSchema);
    const profile = await usersService.ensureProfile(user, {
      ip: clientIp(req),
      userAgent: userAgent(req),
    });

    const order = await ordersService.createWalletTopupOrder(user, profile, {
      amountUsd: body.amountUsd,
      paymentMethod: body.paymentMethod,
      ip: clientIp(req),
      userAgent: userAgent(req),
    });

    const config = await getConfig();
    ok(
      res,
      {
        order: ordersService.toCustomerOrder(order),
        payment: ordersService.toPaymentInstructions(order, config),
      },
      201
    );
  })
);

// ---------------------------------------------------------------------------
// Lectura automática de comprobante con Gemini Vision
// ---------------------------------------------------------------------------

const analyzePaymentProofSchema = z.object({
  imageBase64: z
    .string()
    .min(32, 'La captura enviada no es válida.')
    .max(8_000_000, 'La captura supera el tamaño máximo permitido (5 MB).'),
  mimeType: z.enum(paymentProofVision.SUPPORTED_PROOF_MIME_TYPES),
  orderId: z.string().trim().min(1).max(120).optional(),
});

ordersRouter.post(
  '/analyze-payment-proof',
  rateLimit({
    name: 'analyze_payment_proof',
    max: 12,
    windowSeconds: 300,
    message: 'Has analizado muchos comprobantes seguidos. Espera unos minutos o ingresa la referencia manualmente.',
  }),
  rateLimit({
    name: 'analyze_payment_proof_ip',
    max: 20,
    windowSeconds: 300,
    keyResolver: (req) => clientIp(req) ?? 'anon',
    message: 'Has analizado muchos comprobantes desde esta conexión. Espera unos minutos o ingresa la referencia manualmente.',
  }),
  geminiGlobalRateLimit,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const config = await getConfig();
    if (isEffectiveMaintenanceActive(config) && !user.isStaff) {
      throw maintenance(config.features.maintenanceMessage);
    }
    const body = parseBody(req, analyzePaymentProofSchema);

    if (body.orderId) {
      const order = await ordersService.getOrderFor(body.orderId, user);
      if (order.payment.method === 'binance_pay') {
        throw invalidArgument('La lectura automática solo está disponible para Pago Móvil o Transferencia.');
      }
    }

    const result = await paymentProofVision.analyzePaymentProof({
      imageBase64: body.imageBase64,
      mimeType: body.mimeType,
    });

    ok(res, result);
  })
);

// ---------------------------------------------------------------------------
// Verificar pago
// ---------------------------------------------------------------------------

const verifySchema = z.object({
  reference: z.string().trim().min(1, 'Ingresa el número de referencia.').max(40),
});

ordersRouter.post(
  '/:orderId/verify',
  // Este es el endpoint que golpea a Pabilo: el más sensible a fuerza bruta.
  rateLimit({
    name: 'order_verify',
    max: 12,
    windowSeconds: 300,
    message: 'Demasiados intentos de verificación. Espera unos minutos.',
  }),
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const { orderId } = parseParams(req, orderIdParam);
    const { reference } = parseBody(req, verifySchema);

    const result = await ordersService.verifyPayment(user, orderId, reference, clientIp(req));

    ok(res, {
      order: ordersService.toCustomerOrder(result.order),
      verified: result.verified,
      message: result.message,
      whatsappUrl: result.handoff?.whatsappUrl ?? result.order.whatsappUrl,
      handoff: result.handoff ?? null,
    });
  })
);

// ---------------------------------------------------------------------------
// Consultar
// ---------------------------------------------------------------------------

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.string().optional(),
  cursor: z.string().max(400).optional(),
});

ordersRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const query = parseQuery(req, listQuerySchema);

    const page = await ordersService.listOrdersPage({
      uid: user.uid,
      limit: query.limit,
      status: query.status
        ? (query.status.split(',') as Parameters<typeof ordersService.listOrders>[0]['status'])
        : undefined,
      cursor: query.cursor,
    });

    ok(res, {
      orders: page.items.map(ordersService.toCustomerOrder),
      nextCursor: page.nextCursor,
    });
  })
);

ordersRouter.get(
  '/:orderId',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const { orderId } = parseParams(req, orderIdParam);

    const order = await ordersService.getOrderFor(orderId, user);
    const [events, config, game] = await Promise.all([
      listEvents(orderId),
      getConfig(),
      catalog.getGame(order.gameId).catch(() => null),
    ]);

    const adminPhone =
      config.whatsapp?.adminNumber?.trim() ||
      config.whatsapp?.supportNumber?.trim() ||
      '584122686326';
    const handoff =
      order.fulfillment === 'manual' &&
      !order.deliveredAccount &&
      ['awaiting_manual', 'in_review', 'verifying', 'paid', 'completed'].includes(order.status)
        ? buildManualHandoff(order, adminPhone)
        : null;

    ok(res, {
      order: ordersService.toCustomerOrder(order),
      events,
      // Con esto la pantalla de pago se puede reconstruir tal cual sin volver a
      // crear la orden ni pedir de nuevo los datos del jugador.
      payment: ordersService.toPaymentInstructions(order, config),
      handoff,
      // Etiquetas de los campos que se pidieron, para poder mostrarlos con su
      // nombre («Zone ID») en vez de con la clave interna.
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

ordersRouter.post(
  '/:orderId/cancel',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const { orderId } = parseParams(req, orderIdParam);
    const order = await ordersService.cancelOrder(user, orderId);
    ok(res, { order: ordersService.toCustomerOrder(order) });
  })
);

// ---------------------------------------------------------------------------
// Herramientas de checkout
// ---------------------------------------------------------------------------

/** Previsualiza el precio final con cupón y descuento por nivel, sin crear orden. */
const previewCartItemSchema = z.object({
  productId: z.string().min(1),
  gameId: z.string().min(1).optional(),
  quantity: z.coerce.number().int().min(1).max(10).default(1),
  playerId: z.string().trim().max(120).optional().nullable(),
});

const previewSchema = z.object({
  productId: z.string().min(1).optional(),
  quantity: z.coerce.number().int().min(1).max(10).default(1),
  items: z.array(previewCartItemSchema).min(1).max(15).optional(),
  couponCode: z.string().trim().max(32).optional().nullable(),
  clientPlatform: z.enum(['web', 'app']).default('web'),
  creatorCode: z.string().trim().max(32).optional().nullable(),
  useWallet: z.boolean().default(false),
  walletAmountUsd: z.number().min(0).finite().optional(),
  /** Opcional: permite comprobar ya el límite del cupón por ID de jugador. */
  playerId: z.string().trim().max(120).optional().nullable(),
});

ordersRouter.post(
  '/preview',
  rateLimit({
    name: 'order_preview',
    max: 20,
    windowSeconds: 60,
    keyResolver: (req) => clientIp(req) ?? req.user?.uid ?? 'anon',
    message: 'Demasiadas previsualizaciones seguidas. Espera un momento.',
  }),
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const body = parseBody(req, previewSchema);

    if (Array.isArray(body.items) && body.items.length > 0) {
      const [config, profile] = await Promise.all([
        getConfig(),
        usersService.ensureProfile(user, {
          ip: clientIp(req),
          userAgent: userAgent(req),
        }),
      ]);
      if (isEffectiveMaintenanceActive(config) && !user.isStaff) {
        throw maintenance(config.features.maintenanceMessage);
      }

      const uniqueProductIds = [...new Set(body.items.map((item) => item.productId))];
      const productList = await Promise.all(uniqueProductIds.map((pid) => catalog.getProduct(pid)));
      const productMap = new Map(productList.map((p) => [p.id, p]));
      const uniqueGameIds = [...new Set(productList.map((p) => p.gameId))];
      const gameList = await Promise.all(uniqueGameIds.map((gid) => catalog.getGame(gid)));
      const gameMap = new Map(gameList.map((g) => [g.id, g]));

      const anyUsesCentralOne = productList.some((p) => centralOne.productUsesCentralOne(p));
      const stockMap = anyUsesCentralOne ? await centralOne.getLiveCatalogStockMap() : null;

      const totalQtyByProduct = new Map<string, number>();
      for (const item of body.items) {
        totalQtyByProduct.set(
          item.productId,
          (totalQtyByProduct.get(item.productId) ?? 0) + item.quantity
        );
      }

      const couponLineItems: Array<{
        itemId: string;
        gameId: string;
        productId: string;
        subtotalUsd: number;
        playerId: string | null;
      }> = [];

      for (let i = 0; i < body.items.length; i += 1) {
        const line = body.items[i];
        const product = productMap.get(line.productId)!;
        const game = gameMap.get(product.gameId)!;
        if (line.gameId && line.gameId !== game.id) {
          throw invalidArgument(`El paquete «${product.name}» no corresponde al juego seleccionado.`);
        }
        const availability = centralOne.productUsesCentralOne(product)
          ? centralOne.resolveProductLiveAvailability(product, stockMap)
          : { checked: false, available: product.active, stock: product.stock };
        const effectiveProduct = availability.checked
          ? { ...product, active: availability.available, stock: availability.stock }
          : product;
        const effectiveGame =
          availability.available && catalog.isTemporarilyOutOfStockCentralOneGame(game)
            ? { ...game, active: true, hiddenReason: null }
            : game;
        catalog.assertPurchasable(effectiveProduct, effectiveGame);
        assertOrderQuantity(effectiveProduct, effectiveGame, totalQtyByProduct.get(product.id) ?? line.quantity);

        couponLineItems.push({
          itemId: `item-${i + 1}`,
          gameId: game.id,
          productId: product.id,
          subtotalUsd: round(product.priceUsd * line.quantity, 2),
          playerId: line.playerId ?? null,
        });
      }

      const subtotalUsd = round(couponLineItems.reduce((sum, i) => sum + i.subtotalUsd, 0), 2);
      const tierRates = await usersService.tierDiscountRates(profile.tier);
      let directCount = 0;
      let otherCount = 0;
      let directSubtotalCents = 0;
      let otherSubtotalCents = 0;
      let directDiscountCents = 0;
      let otherDiscountCents = 0;
      for (let i = 0; i < body.items.length; i += 1) {
        const line = body.items[i];
        const product = productMap.get(line.productId)!;
        const game = gameMap.get(product.gameId)!;
        const lineCents = Math.round(couponLineItems[i].subtotalUsd * 100);
        const isDirect = tiers.isDirectRechargeGame(game, product);
        if (isDirect) {
          directCount += 1;
          directSubtotalCents += lineCents;
          directDiscountCents += Math.round((lineCents * tierRates.directPercent) / 100);
        } else {
          otherCount += 1;
          otherSubtotalCents += lineCents;
          otherDiscountCents += Math.round((lineCents * tierRates.otherPercent) / 100);
        }
      }
      const tierDiscountUsd = round((directDiscountCents + otherDiscountCents) / 100, 2);
      const tierPercent =
        directCount > 0 ? tierRates.directPercent : otherCount > 0 ? tierRates.otherPercent : 0;
      let discountUsd = tierDiscountUsd;
      let couponError: string | null = null;
      let couponCode: string | null = null;
      let eligibleCouponItemIds: string[] | undefined;
      let eligibleCouponGameIds: string[] | undefined;
      let eligibleCouponSubtotalUsd: number | undefined;

      if (body.couponCode && config.features.couponsEnabled) {
        try {
          const evaluation = await couponsService.evaluate({
            code: body.couponCode,
            uid: user.uid,
            subtotalUsd,
            gameId: couponLineItems[0].gameId,
            productId: couponLineItems[0].productId,
            playerId: couponLineItems[0].playerId,
            clientPlatform: body.clientPlatform,
            items: couponLineItems,
          });
          discountUsd = Number((discountUsd + evaluation.discountUsd).toFixed(2));
          couponCode = evaluation.coupon.code;
          eligibleCouponItemIds = evaluation.eligibleItemIds;
          eligibleCouponSubtotalUsd = evaluation.eligibleSubtotalUsd;
          if (evaluation.eligibleItemIds) {
            const idSet = new Set(evaluation.eligibleItemIds);
            eligibleCouponGameIds = [
              ...new Set(couponLineItems.filter((i) => idSet.has(i.itemId)).map((i) => i.gameId)),
            ];
          }
        } catch (error) {
          couponError = error instanceof Error ? error.message : 'Cupón inválido.';
        }
      }

      let creatorError: string | null = null;
      let creatorCode: string | null = null;
      if (body.creatorCode && config.features.creatorsEnabled) {
        try {
          const resolved = await creatorsService.resolveForPurchase(body.creatorCode, user.uid);
          creatorCode = resolved.ref.code;
          if (resolved.creator.discountPercent > 0) {
            discountUsd = Number(
              (discountUsd + (subtotalUsd * resolved.creator.discountPercent) / 100).toFixed(2)
            );
          }
        } catch (error) {
          creatorError = error instanceof Error ? error.message : 'Código de creador inválido.';
        }
      }

      discountUsd = Math.min(discountUsd, round(subtotalUsd - 0.01, 2));
      const totalUsd = round(subtotalUsd - discountUsd, 2);

      const walletEnabled = config.checkout.walletEnabled !== false;
      const walletBalanceUsd = Number((profile.walletBalanceUsd ?? 0).toFixed(2));
      const { walletAppliedUsd, amountDueUsd } = ordersService.computeWalletSplit({
        useWallet: body.useWallet,
        walletEnabled,
        walletBalanceUsd,
        totalUsd,
        walletAmountUsd: body.walletAmountUsd,
      });

      ok(res, {
        subtotalUsd,
        discountUsd,
        totalUsd,
        walletEnabled,
        walletBalanceUsd,
        walletAppliedUsd,
        amountDueUsd,
        totalBs: usdToBs(amountDueUsd, config.rate.value, config.pricing.roundToBs),
        rate: config.rate.value,
        tierPercent,
        tierDirectPercent: tierRates.directPercent,
        tierOtherPercent: tierRates.otherPercent,
        tierDiscountUsd: Math.min(tierDiscountUsd, discountUsd),
        loyaltyBreakdown: {
          directCount,
          otherCount,
          directSubtotalUsd: round(directSubtotalCents / 100, 2),
          otherSubtotalUsd: round(otherSubtotalCents / 100, 2),
          directDiscountUsd: round(directDiscountCents / 100, 2),
          otherDiscountUsd: round(otherDiscountCents / 100, 2),
          directPercent: tierRates.directPercent,
          otherPercent: tierRates.otherPercent,
        },
        tier: profile.tier,
        couponCode,
        couponError,
        creatorCode,
        creatorError,
        ...(eligibleCouponItemIds ? { eligibleCouponItemIds } : {}),
        ...(eligibleCouponGameIds ? { eligibleCouponGameIds } : {}),
        ...(eligibleCouponSubtotalUsd !== undefined ? { eligibleCouponSubtotalUsd } : {}),
      });
      return;
    }

    if (!body.productId) {
      throw invalidArgument('Debes indicar productId o items[].');
    }

    const [config, profile, product] = await Promise.all([
      getConfig(),
      usersService.ensureProfile(user, {
        ip: clientIp(req),
        userAgent: userAgent(req),
      }),
      catalog.getProduct(body.productId),
    ]);
    if (isEffectiveMaintenanceActive(config) && !user.isStaff) {
      throw maintenance(config.features.maintenanceMessage);
    }
    const game = await catalog.getGame(product.gameId);

    const stockMap = centralOne.productUsesCentralOne(product)
      ? await centralOne.getLiveCatalogStockMap()
      : null;
    const availability = centralOne.resolveProductLiveAvailability(product, stockMap);
    const effectiveProduct = availability.checked
      ? { ...product, active: availability.available, stock: availability.stock }
      : product;
    const effectiveGame =
      availability.available && catalog.isTemporarilyOutOfStockCentralOneGame(game)
        ? { ...game, active: true, hiddenReason: null }
        : game;
    catalog.assertPurchasable(effectiveProduct, effectiveGame);
    assertOrderQuantity(effectiveProduct, effectiveGame, body.quantity);

    const subtotalUsd = round(product.priceUsd * body.quantity, 4);
    const isDirectGame = tiers.isDirectRechargeGame(game, product);
    const tierRates = await usersService.tierDiscountRates(profile.tier);
    const tierPercent = isDirectGame ? tierRates.directPercent : tierRates.otherPercent;
    const tierDiscountUsd = Number(((subtotalUsd * tierPercent) / 100).toFixed(2));
    let discountUsd = tierDiscountUsd;
    let couponError: string | null = null;
    let couponCode: string | null = null;

    if (body.couponCode && config.features.couponsEnabled) {
      try {
        const evaluation = await couponsService.evaluate({
          code: body.couponCode,
          uid: user.uid,
          subtotalUsd,
          gameId: product.gameId,
          productId: product.id,
          // Si el cliente ya escribió el ID, se avisa aquí de que el cupón está
          // agotado para esa cuenta, en vez de dejarle llegar hasta el pago.
          playerId: body.playerId ?? null,
          clientPlatform: body.clientPlatform,
        });
        discountUsd = Number((discountUsd + evaluation.discountUsd).toFixed(2));
        couponCode = evaluation.coupon.code;
      } catch (error) {
        couponError = error instanceof Error ? error.message : 'Cupón inválido.';
      }
    }

    // El código de creador se comprueba aquí para poder avisar antes de pagar,
    // igual que el cupón: si está mal, se informa sin tumbar el checkout.
    let creatorError: string | null = null;
    let creatorCode: string | null = null;
    if (body.creatorCode && config.features.creatorsEnabled) {
      try {
        const resolved = await creatorsService.resolveForPurchase(body.creatorCode, user.uid);
        creatorCode = resolved.ref.code;
        if (resolved.creator.discountPercent > 0) {
          discountUsd = Number(
            (discountUsd + (subtotalUsd * resolved.creator.discountPercent) / 100).toFixed(2)
          );
        }
      } catch (error) {
        creatorError = error instanceof Error ? error.message : 'Código de creador inválido.';
      }
    }

    discountUsd = Math.min(discountUsd, round(subtotalUsd - 0.01, 4));
    const totalUsd = round(subtotalUsd - discountUsd, 4);

    // Espejo exacto del cálculo de `createOrder`: lo que se muestra aquí es lo
    // que se va a cobrar.
    const walletEnabled = config.checkout.walletEnabled !== false;
    const walletBalanceUsd = Number((profile.walletBalanceUsd ?? 0).toFixed(2));
    const { walletAppliedUsd, amountDueUsd } = ordersService.computeWalletSplit({
      useWallet: body.useWallet,
      walletEnabled,
      walletBalanceUsd,
      totalUsd,
      walletAmountUsd: body.walletAmountUsd,
    });

    ok(res, {
      subtotalUsd,
      discountUsd,
      totalUsd,
      walletEnabled,
      walletBalanceUsd,
      walletAppliedUsd,
      amountDueUsd,
      totalBs: usdToBs(amountDueUsd, config.rate.value, config.pricing.roundToBs),
      rate: config.rate.value,
      tierPercent,
      tierDirectPercent: tierRates.directPercent,
      tierOtherPercent: tierRates.otherPercent,
      tierDiscountUsd: Math.min(tierDiscountUsd, discountUsd),
      loyaltyDiscountGroup: isDirectGame ? 'direct_game' : 'other',
      tier: profile.tier,
      couponCode,
      couponError,
      creatorCode,
      creatorError,
    });
  })
);

/**
 * Cambia el método de pago de una orden pendiente.
 *
 * El cliente elige cómo pagar en la misma pantalla donde ve los datos del
 * banco: es donde lo busca, y donde puede cambiar de idea al ver que le queda
 * más cómodo el otro.
 */
ordersRouter.patch(
  '/:orderId/payment-method',
  asyncHandler(async (req, res) => {
    const { orderId } = parseParams(req, z.object({ orderId: z.string().min(1) }));
    const { method } = parseBody(
      req,
      z.object({ method: z.enum(['pagomovil_bdv', 'transfer', 'binance_pay']) })
    );

    const order = await ordersService.setPaymentMethod(currentUser(req), orderId, method);
    const config = await getConfig();

    ok(res, {
      order: ordersService.toCustomerOrder(order),
      payment: ordersService.toPaymentInstructions(order, config),
    });
  })
);

/** Paga la orden con el saldo interno (RefillCoins), sin referencia bancaria. */
ordersRouter.post(
  '/:orderId/pay-with-wallet',
  rateLimit({
    name: 'order_pay_wallet',
    max: 10,
    windowSeconds: 300,
    message: 'Demasiados intentos de pago. Espera unos minutos.',
  }),
  asyncHandler(async (req, res) => {
    const { orderId } = parseParams(req, z.object({ orderId: z.string().min(1) }));
    const order = await ordersService.payWithWallet(currentUser(req), orderId);

    ok(res, { order: ordersService.toCustomerOrder(order) });
  })
);

const submitReviewSchema = z.object({
  rating: z.coerce.number().int().min(1).max(5).optional(),
  comment: z.string().max(reviewsService.REVIEW_COMMENT_MAX_LENGTH).optional().nullable(),
  privateFeedback: z.string().max(reviewsService.PRIVATE_FEEDBACK_MAX_LENGTH).optional().nullable(),
});

/** Estado de reseña pública del usuario y sugerencia privada de esta orden. */
ordersRouter.get(
  '/:orderId/review-state',
  asyncHandler(async (req, res) => {
    const { orderId } = parseParams(req, orderIdParam);
    const user = currentUser(req);
    const state = await reviewsService.getOrderReviewState(orderId, user.uid);
    ok(res, state);
  })
);

/** Envía o actualiza la reseña pública única (`reviews/{userId}`) y/o sugerencia privada. */
ordersRouter.post(
  '/:orderId/review',
  rateLimit({
    name: 'order_review',
    max: 10,
    windowSeconds: 300,
    keyResolver: (req) => req.user?.uid ?? clientIp(req) ?? 'anon',
    message: 'Demasiados intentos seguidos. Espera unos minutos.',
  }),
  asyncHandler(async (req, res) => {
    const { orderId } = parseParams(req, orderIdParam);
    const body = parseBody(req, submitReviewSchema);
    const user = currentUser(req);
    const state = await reviewsService.submitOrderReview(
      orderId,
      { uid: user.uid, name: user.displayName, email: user.email },
      body
    );
    ok(res, state);
  })
);
