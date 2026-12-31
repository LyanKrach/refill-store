/**
 * Rutas Server-to-Server para `refillbot-pro` montadas bajo `/api/bot` (y `/bot`).
 *
 * Todas requieren `x-bot-api-key` válido (`requireBotApiKey`).
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, clientIp, parseBody, parseParams, parseQuery, userAgent } from '../lib/http';
import { invalidArgument } from '../lib/errors';
import { requireBotApiKey } from '../middleware/botAuth';
import * as botApi from '../services/botApi';

export const botRouter = Router();

botRouter.use(requireBotApiKey);

const catalogQuerySchema = z.object({
  gameId: z.string().trim().min(1).max(120).optional(),
});

const validatePlayerSchema = z.object({
  gameId: z.string().trim().min(1).max(120),
  playerId: z.string().trim().min(1).max(120),
  serverId: z.string().trim().max(120).optional().nullable(),
});

const checkoutSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
  expectedCatalogVersion: z.string().trim().min(1).max(64).optional().nullable(),
  items: z
    .array(
      z.object({
        gameId: z.string().trim().min(1).max(120),
        productId: z.string().trim().min(1).max(160),
        qty: z.coerce.number().int().min(1).max(10),
        playerId: z.string().trim().min(1).max(120),
        serverId: z.string().trim().max(120).optional().nullable(),
        playerName: z.string().trim().max(120).optional().nullable(),
      })
    )
    .min(1)
    .max(15),
  payment: z.object({
    method: z.enum(['pagomovil_bdv', 'pago_movil', 'bdv', 'transfer', 'binance_pay', 'binance']),
    reference: z.string().trim().min(1).max(80),
    alternateReferences: z.array(z.string().trim().min(1).max(80)).max(10).optional(),
    amountPaidBs: z.coerce.number().finite().nonnegative().optional().nullable(),
    amountPaidUsd: z.coerce.number().finite().nonnegative().optional().nullable(),
    verifyWithPabilo: z.boolean().optional(),
    preverifiedPabilo: z
      .object({
        pabiloPaymentId: z.union([z.string(), z.number()]).optional().nullable(),
        bankReferenceId: z.union([z.string(), z.number()]).optional().nullable(),
        amountBs: z.coerce.number().finite().nonnegative().optional().nullable(),
      })
      .optional()
      .nullable(),
  }),
  customer: z.object({
    phone: z.string().trim().min(1).max(60),
    name: z.string().trim().max(120).optional().nullable(),
    whatsappChatId: z.string().trim().max(120).optional().nullable(),
  }),
  note: z.string().trim().max(300).optional().nullable(),
});

const orderParamSchema = z.object({
  orderCodeOrId: z.string().trim().min(1).max(120),
});

botRouter.get(
  '/catalog',
  asyncHandler(async (req, res) => {
    const query = parseQuery(req, catalogQuerySchema);
    const result = await botApi.getBotCatalog({ gameId: query.gameId });

    res.setHeader('ETag', result.etag);
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');

    if (botApi.matchesIfNoneMatch(req.header('if-none-match'), result.etag)) {
      res.status(304).end();
      return;
    }

    res.status(200).json({ ok: true, ...result.payload });
  })
);

botRouter.post(
  '/validate-player',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, validatePlayerSchema);
    const result = await botApi.validateBotPlayer(body);
    res.status(200).json({ ok: true, ...result });
  })
);

botRouter.post(
  '/orders/cart-checkout',
  asyncHandler(async (req, res) => {
    const body = parseBody(req, checkoutSchema);
    const headerKey = String(req.header('idempotency-key') ?? '').trim();
    const idempotencyKey = headerKey || (body.idempotencyKey ?? '').trim();
    if (!idempotencyKey) {
      throw invalidArgument('Idempotency-Key es obligatorio (header o campo idempotencyKey).');
    }

    const result = await botApi.checkoutBotCart(
      {
        idempotencyKey,
        expectedCatalogVersion: body.expectedCatalogVersion ?? null,
        items: body.items,
        payment: body.payment,
        customer: body.customer,
        note: body.note ?? null,
      },
      {
        ip: clientIp(req),
        userAgent: userAgent(req),
      }
    );

    res.status(200).json({ ok: true, ...result });
  })
);

botRouter.get(
  '/orders/:orderCodeOrId',
  asyncHandler(async (req, res) => {
    const { orderCodeOrId } = parseParams(req, orderParamSchema);
    const result = await botApi.getBotOrderStatus(orderCodeOrId);
    res.status(200).json({ ok: true, ...result });
  })
);
