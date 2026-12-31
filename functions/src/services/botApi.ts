/**
 * API Server-to-Server stateless para `refillbot-pro` (`/api/bot/*`).
 *
 * Diseño anti-lecturas:
 *  - NO persiste borradores de carrito ni estado conversacional en Firestore.
 *  - `getBotCatalog`: caché en memoria de 120 s + `ETag` SHA-256 (`304 Not Modified`).
 *  - `validateBotPlayer`: 0 escrituras en Firestore (`persistCache: false`).
 *  - `checkoutBotCart`: única escritura final atómica con `botIdempotency/{key}`,
 *    recálculo de precios servidor, Pabilo, locks `paymentRefs`, `createCartOrder`,
 *    `Caja Bs` y despacho por línea.
 */
import { createHash } from 'node:crypto';
import {
  botIdempotency,
  db,
  now,
  orders,
  paymentRefs,
  Timestamp,
} from '../config/firebase';
import { centralOneApiKey, centralOneBaseUrl } from '../config/env';
import type { AuthUser } from '../middleware/auth';
import {
  AppError,
  conflict,
  invalidArgument,
  notFound,
} from '../lib/errors';
import { fetchJson } from '../lib/fetchJson';
import {
  buildReferenceLookupVariants,
  cleanReferenceInput,
  normalizeReference,
} from '../lib/ids';
import { log } from '../lib/logger';
import { round, usdToBs } from '../lib/money';
import { normalizeWhatsappPhoneE164 } from '../lib/phone';
import * as bankLedgerService from './bankLedger';
import * as catalog from './catalog';
import * as centralOne from './centralOne';
import * as dispatchService from './dispatch';
import { fetchEnrichedFreeFireProfile } from './ffProfileEnricher';
import {
  createCartOrder,
  extractPabiloCanonicalLockIds,
  hasAutoItems,
} from './orders';
import * as pabilo from './pabilo';
import { getConfig } from './settings';
import { registerCacheInvalidationListener } from '../lib/publicCatalogCache';
import { resolveWebUserForWhatsappOrder } from './whatsappSync';
import type {
  Game,
  GameCurrencyVariant,
  Order,
  OrderCartItem,
  PaymentMethod,
  PlayerFieldOption,
  Product,
  UserProfile,
} from '../types/models';

export const BOT_CATALOG_CACHE_TTL_MS = 120_000;
const BOT_IDEMPOTENCY_IN_PROGRESS_TTL_MS = 120_000;

export const WHATSAPP_MARKUP = 1.02;
export const BOT_MARGEN_COSTO = 1.32;
export const BOT_RATE_COMMISSION = 0.09;

const FREE_FIRE_NIVEL_WEB_IDS = new Set([
  'co-topup-free-fire-latam--nivel-completo',
  'co-topup-free-fire-latam--00147efa-cc79-4767-8306-9b5dc45e2757',
  'co-topup-free-fire-latam--0d351e69-6360-42bc-9b83-94de2c26b4be',
  'co-topup-free-fire-latam--3e2b9bd8-2293-4bd4-8978-316603eec328',
  'co-topup-free-fire-latam--549739d0-f988-4d5d-9b18-5357bd8de9fa',
  'co-topup-free-fire-latam--a9093b52-a726-4e9d-be8d-994df6ccd870',
  'co-topup-free-fire-latam--5d18dc6d-98be-45c4-a472-68266f6a3c9d',
]);

function round2Bot(value: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Number((n * 100).toPrecision(12))) / 100;
}

export interface BotPricingMeta {
  rule:
    | 'ff_level_up_parity'
    | 'roblox_gift_card_plus_2pct'
    | 'price_locked_plus_2pct'
    | 'standard_cost_floor_32pct'
    | 'standard_plus_2pct';
  usdMarkupPct: number;
  costMarginFloor: number | null;
  webRateBs: number;
  botRateBs: number;
}

export interface BotProductPricingResult {
  webPriceUsd: number;
  webPriceBs: number;
  priceUsd: number;
  priceBs: number;
  botPricingMeta: BotPricingMeta;
}

export function computeBotExchangeRateBs(config: {
  rate: { value: number; markupPercent?: number };
}): { webRateBs: number; botRateBs: number; bcvPureBs: number } {
  const webRateBs = Number(config.rate.value || 0);
  const webMarkupPercent = Number(config.rate.markupPercent || 0);
  const bcvPureBs =
    webMarkupPercent > 0 ? webRateBs / (1 + webMarkupPercent / 100) : webRateBs;
  const botRateBs = round(bcvPureBs * (1 + BOT_RATE_COMMISSION), 4);
  return { webRateBs, botRateBs, bcvPureBs };
}

export function computeWhatsappProductPricing(
  product: Pick<Product, 'id' | 'gameId' | 'kind' | 'priceUsd' | 'costUsd' | 'priceLocked'>,
  game: Pick<Game, 'id' | 'providerFamily'> | null,
  config: { rate: { value: number; markupPercent?: number }; pricing: { roundToBs: number } }
): BotProductPricingResult {
  const { webRateBs, botRateBs } = computeBotExchangeRateBs(config);
  const roundToBs = config.pricing.roundToBs;

  const webPriceUsd = round(Number(product.priceUsd ?? 0), 4);
  const webPriceBs = usdToBs(round2Bot(webPriceUsd), webRateBs, roundToBs);
  const cost = Number(product.costUsd ?? 0);
  const hasCost = Number.isFinite(cost) && cost > 0;
  const costFloorUsd = hasCost ? round2Bot(cost * BOT_MARGEN_COSTO) : null;

  const gameRef = String(product.gameId || game?.id || '');
  const isFreeFireLevelUp =
    product.kind === 'level_up' || FREE_FIRE_NIVEL_WEB_IDS.has(product.id);
  const isRobloxGiftCard =
    /roblox/i.test(gameRef) &&
    (/gift[_-]?card/i.test(gameRef) || game?.providerFamily === 'gift_card');

  let priceUsd: number;
  let rule: BotPricingMeta['rule'];

  if (isFreeFireLevelUp) {
    priceUsd = hasCost ? Math.max(webPriceUsd, costFloorUsd!) : webPriceUsd;
    rule = 'ff_level_up_parity';
  } else if (isRobloxGiftCard) {
    priceUsd = round2Bot(webPriceUsd * WHATSAPP_MARKUP);
    rule = 'roblox_gift_card_plus_2pct';
  } else if (product.priceLocked === true) {
    const webLocked = round2Bot(webPriceUsd * WHATSAPP_MARKUP);
    priceUsd = hasCost ? Math.max(webLocked, costFloorUsd!) : webLocked;
    rule = 'price_locked_plus_2pct';
  } else if (hasCost) {
    const webRounded = round2Bot(webPriceUsd);
    priceUsd = Math.max(webRounded, costFloorUsd!);
    rule = 'standard_cost_floor_32pct';
  } else {
    priceUsd = round2Bot(round2Bot(webPriceUsd) * WHATSAPP_MARKUP);
    rule = 'standard_plus_2pct';
  }

  const priceBs = round2Bot(priceUsd * botRateBs);
  const usdMarkupPct =
    webPriceUsd > 0 ? round2Bot(((priceUsd - webPriceUsd) / webPriceUsd) * 100) : 0;

  return {
    webPriceUsd,
    webPriceBs,
    priceUsd,
    priceBs,
    botPricingMeta: {
      rule,
      usdMarkupPct,
      costMarginFloor: isRobloxGiftCard ? null : costFloorUsd,
      webRateBs,
      botRateBs,
    },
  };
}

export interface BotCatalogProduct {
  id: string;
  name: string;
  kind: string;
  subcategory: string | null;
  amount: number | null;
  bonus: number | null;
  stock: number | null;
  webPriceUsd: number;
  webPriceBs: number;
  priceUsd: number;
  priceBs: number;
  autoDelivery: boolean;
  available: boolean;
  botPricingMeta: BotPricingMeta;
}

export interface BotCatalogGame {
  id: string;
  slug: string;
  name: string;
  currencyLabel: string | null;
  extraCurrencies: GameCurrencyVariant[];
  requiresServerId: boolean;
  servers: PlayerFieldOption[];
  products: BotCatalogProduct[];
}

export interface BotCatalogPayload {
  catalogVersion: string;
  exchangeRateBs: number;
  webExchangeRateBs: number;
  updatedAt: string;
  games: BotCatalogGame[];
}

export interface BotCatalogResult {
  etag: string;
  payload: BotCatalogPayload;
  cacheHit: boolean;
}

interface CachedCatalogSnapshot {
  basePayload: BotCatalogPayload;
  expiresAt: number;
}

let catalogCache: CachedCatalogSnapshot | null = null;
let catalogInFlight: Promise<BotCatalogPayload> | null = null;
let catalogGeneration = 0;

export function invalidateBotCatalogCache(): void {
  catalogGeneration += 1;
  catalogCache = null;
}

registerCacheInvalidationListener(invalidateBotCatalogCache);

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function computeEtag(payload: BotCatalogPayload): string {
  return `"${sha256Hex(JSON.stringify(payload))}"`;
}

function normalizeEtagToken(token: string): string {
  const trimmed = token.trim();
  const withoutWeak = trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
  return withoutWeak.replace(/^"|"$/g, '');
}

export function matchesIfNoneMatch(headerValue: string | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const target = normalizeEtagToken(etag);
  return trimmed
    .split(',')
    .map((part) => normalizeEtagToken(part))
    .some((candidate) => candidate.length > 0 && candidate === target);
}

function millisOf(value: unknown): number {
  if (!value) return 0;
  if (value instanceof Timestamp) return value.toMillis();
  if (typeof value === 'object' && typeof (value as { toMillis?: () => number }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function buildBotCatalogGame(
  game: Game,
  gameProducts: Product[],
  config: { rate: { value: number; markupPercent?: number }; pricing: { roundToBs: number } }
): BotCatalogGame {
  const fields = catalog.resolvePlayerFields(game);
  const serverField = fields.find((field) => field.providerField === 'player_id2') ?? null;

  const products: BotCatalogProduct[] = gameProducts.map((product) => {
    const pricing = computeWhatsappProductPricing(product, game, config);
    const available =
      product.active === true &&
      product.providerRemoved !== true &&
      (product.stock === null || product.stock === undefined || product.stock > 0);
    return {
      id: product.id,
      name: product.name,
      kind: product.kind ?? 'currency',
      subcategory: product.subcategory ?? null,
      amount: typeof product.amount === 'number' ? product.amount : null,
      bonus: typeof product.bonus === 'number' ? product.bonus : null,
      stock: typeof product.stock === 'number' ? product.stock : null,
      webPriceUsd: pricing.webPriceUsd,
      webPriceBs: pricing.webPriceBs,
      priceUsd: pricing.priceUsd,
      priceBs: pricing.priceBs,
      autoDelivery: product.fulfillment === 'auto',
      available,
      botPricingMeta: pricing.botPricingMeta,
    };
  });

  const slug =
    typeof (game as { slug?: unknown }).slug === 'string' &&
    String((game as { slug?: string }).slug).trim().length > 0
      ? String((game as { slug?: string }).slug).trim()
      : game.id;

  return {
    id: game.id,
    slug,
    name: game.name,
    currencyLabel: game.currencyLabel ?? null,
    extraCurrencies: Array.isArray(game.extraCurrencies) ? game.extraCurrencies : [],
    requiresServerId: Boolean(serverField?.required),
    servers: Array.isArray(serverField?.options) ? serverField.options : [],
    products,
  };
}

async function loadCatalogSnapshot(): Promise<{ payload: BotCatalogPayload; cacheHit: boolean }> {
  const nowMs = Date.now();
  if (catalogCache && nowMs < catalogCache.expiresAt) {
    return { payload: catalogCache.basePayload, cacheHit: true };
  }

  if (catalogInFlight) {
    return { payload: await catalogInFlight, cacheHit: true };
  }

  const startGen = catalogGeneration;
  const promise = (async () => {
    try {
      const [config, activeGames, activeProducts] = await Promise.all([
        getConfig(),
        catalog.listGames({ onlyActive: true }),
        catalog.listProducts({ onlyActive: true }),
      ]);

      const { webRateBs, botRateBs } = computeBotExchangeRateBs(config);
      const roundToBs = config.pricing.roundToBs;

      const productsByGame = new Map<string, Product[]>();
      for (const product of activeProducts) {
        if (!product.gameId) continue;
        const list = productsByGame.get(product.gameId);
        if (list) list.push(product);
        else productsByGame.set(product.gameId, [product]);
      }

      const games: BotCatalogGame[] = activeGames.map((game) =>
        buildBotCatalogGame(game, productsByGame.get(game.id) ?? [], config)
      );

      const contentForVersion = JSON.stringify({
        exchangeRateBs: botRateBs,
        webExchangeRateBs: webRateBs,
        roundToBs,
        games,
      });
      const catalogVersion = sha256Hex(contentForVersion).slice(0, 16);
      const updatedAt = new Date().toISOString();

      const payload: BotCatalogPayload = {
        catalogVersion,
        exchangeRateBs: botRateBs,
        webExchangeRateBs: webRateBs,
        updatedAt,
        games,
      };

      if (catalogGeneration === startGen) {
        catalogCache = {
          basePayload: payload,
          expiresAt: Date.now() + BOT_CATALOG_CACHE_TTL_MS,
        };
      }
      return payload;
    } finally {
      catalogInFlight = null;
    }
  })();

  catalogInFlight = promise;
  return { payload: await promise, cacheHit: false };
}

export async function getBotCatalog(options: { gameId?: string } = {}): Promise<BotCatalogResult> {
  const { payload: basePayload, cacheHit } = await loadCatalogSnapshot();
  const filter = options.gameId?.trim().toLowerCase() ?? '';

  const payload: BotCatalogPayload = filter
    ? {
        catalogVersion: basePayload.catalogVersion,
        exchangeRateBs: basePayload.exchangeRateBs,
        webExchangeRateBs: basePayload.webExchangeRateBs,
        updatedAt: basePayload.updatedAt,
        games: basePayload.games.filter(
          (g) => g.id.toLowerCase() === filter || g.slug.toLowerCase() === filter
        ),
      }
    : basePayload;

  return {
    etag: computeEtag(payload),
    payload,
    cacheHit,
  };
}

// ---------------------------------------------------------------------------
// Validación de jugador (0 escrituras en Firestore)
// ---------------------------------------------------------------------------

export interface BotValidatePlayerInput {
  gameId: string;
  playerId: string;
  serverId?: string | null;
}

export interface BotValidatePlayerResult {
  valid: boolean;
  gameId: string;
  playerId: string;
  serverId?: string;
  playerName?: string;
  region?: string;
  level?: number;
  extra?: Record<string, unknown>;
  error?: string;
}

async function callCentralOneValidateStateless(
  productId: string,
  targetPayload: Record<string, string>
): Promise<{ status: 'valid' | 'invalid' | 'unverified'; playerName: string | null; reason: string | null }> {
  const apiKey = centralOneApiKey();
  if (!apiKey) return { status: 'unverified', playerName: null, reason: 'not_configured' };
  try {
    const response = await fetchJson<{ status?: unknown; player?: { name?: unknown } | null; reason?: unknown }>(
      `${centralOneBaseUrl().replace(/\/+$/, '')}/player/validate`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: { product_id: productId, target_payload: targetPayload },
        timeoutMs: 10_000,
        retries: 0,
      }
    );
    if (!response.ok) {
      log.warn('Bot validate-player: Central One rechazó validación', {
        status: response.status,
        productId,
      });
      return { status: 'unverified', playerName: null, reason: `http_${response.status}` };
    }
    const status = response.data?.status;
    const rawName = response.data?.player?.name;
    const playerName = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null;
    if (status === 'valid') return { status: 'valid', playerName, reason: null };
    if (status === 'invalid') return { status: 'invalid', playerName: null, reason: null };
    const reason = response.data?.reason;
    return {
      status: 'unverified',
      playerName: null,
      reason: typeof reason === 'string' ? reason : 'unverified',
    };
  } catch (error) {
    log.warn('Bot validate-player: fallo de red en Central One', {
      productId,
      error: error instanceof Error ? error.name : String(error),
    });
    return { status: 'unverified', playerName: null, reason: 'network_error' };
  }
}

export async function validateBotPlayer(
  rawInput: BotValidatePlayerInput
): Promise<BotValidatePlayerResult> {
  const gameId = rawInput.gameId.trim();
  const playerId = rawInput.playerId.trim();
  const serverId = rawInput.serverId?.trim() || undefined;

  if (!gameId) throw invalidArgument('Debes indicar gameId.');
  if (!playerId) throw invalidArgument('Debes indicar playerId.');

  let game = await catalog.getGame(gameId).catch(() => null);
  if (!game) {
    const activeGames = await catalog.listGames({ onlyActive: true }).catch(() => []);
    const lower = gameId.toLowerCase();
    game =
      activeGames.find(
        (g) =>
          g.id.toLowerCase() === lower ||
          String((g as { slug?: string }).slug ?? '').toLowerCase() === lower
      ) ?? null;
  }

  const effectiveGameSlug = game?.id ?? gameId;
  const isFreeFire = centralOne.normalizeGameSlug(effectiveGameSlug) === 'free-fire';

  const base: BotValidatePlayerResult = {
    valid: false,
    gameId,
    playerId,
    ...(serverId ? { serverId } : {}),
  };

  // Juegos del catálogo `provider === 'centralone'` (sin escribir `playerIdCache`).
  if (game?.provider === 'centralone') {
    if (!game.validatesPlayerId || game.requiresPlayerData === false) {
      return {
        ...base,
        valid: true,
        error: 'Este juego no admite comprobación previa del ID.',
      };
    }

    const productList = await catalog.listProducts({ gameId: game.id, onlyActive: true });
    const target = catalog.pickCentralOneValidationTarget(game, productList, null);
    if (!target || target.targetFields.length === 0) {
      return {
        ...base,
        valid: true,
        error: 'No fue posible verificar el nombre en este momento.',
      };
    }

    const payload = centralOne.buildTargetPayloadFromFields(target.targetFields, {}, {
      playerId,
      playerId2: serverId ?? null,
    });
    const missing = target.targetFields.find((key) => !payload[key]);
    if (missing) {
      const label = catalog.resolvePlayerFields(game).find((field) => field.key === missing)?.label ?? missing;
      return {
        ...base,
        valid: false,
        error: `Falta el campo «${label}» para verificar.`,
      };
    }

    const [validationSettled, enrichedSettled] = await Promise.allSettled([
      callCentralOneValidateStateless(target.productId, payload),
      isFreeFire ? fetchEnrichedFreeFireProfile(playerId) : Promise.resolve(null),
    ]);
    if (validationSettled.status === 'rejected') throw validationSettled.reason;

    const validation = validationSettled.value;
    const enriched =
      isFreeFire && enrichedSettled.status === 'fulfilled' ? enrichedSettled.value : null;

    if (validation.status === 'invalid') {
      return {
        ...base,
        valid: false,
        error: 'No encontramos un jugador con ese ID.',
      };
    }

    const playerName = validation.playerName ?? enriched?.nickname ?? undefined;
    return {
      ...base,
      valid: true,
      ...(playerName ? { playerName } : {}),
      ...(enriched?.region ? { region: enriched.region } : {}),
      ...(typeof enriched?.level === 'number' ? { level: enriched.level } : {}),
      ...(enriched
        ? {
            extra: {
              regionLabel: enriched.regionLabel,
              likes: enriched.likes,
              rank: enriched.rank,
              clan: enriched.clan,
            },
          }
        : {}),
      ...(validation.status === 'unverified'
        ? { error: 'No fue posible verificar el nombre en este momento.' }
        : {}),
    };
  }

  // Juegos soportados por slug (`free-fire`, `blood-strike`, etc.) con `persistCache: false`.
  if (centralOne.isSupportedGame(effectiveGameSlug)) {
    const [validationSettled, enrichedSettled] = await Promise.allSettled([
      centralOne.validatePlayerId({
        gameSlug: effectiveGameSlug,
        playerId,
        serverId: serverId ?? null,
        persistCache: false,
      }),
      isFreeFire ? fetchEnrichedFreeFireProfile(playerId) : Promise.resolve(null),
    ]);
    if (validationSettled.status === 'rejected') throw validationSettled.reason;

    const validation = validationSettled.value;
    const enriched =
      isFreeFire && enrichedSettled.status === 'fulfilled' ? enrichedSettled.value : null;

    if (validation.status === 'invalid') {
      return {
        ...base,
        valid: false,
        error: validation.message ?? 'No encontramos un jugador con ese ID.',
      };
    }

    const playerName = validation.playerName ?? enriched?.nickname ?? undefined;
    return {
      ...base,
      valid: true,
      ...(playerName ? { playerName } : {}),
      ...(enriched?.region ? { region: enriched.region } : {}),
      ...(typeof enriched?.level === 'number' ? { level: enriched.level } : {}),
      ...(enriched
        ? {
            extra: {
              regionLabel: enriched.regionLabel,
              likes: enriched.likes,
              rank: enriched.rank,
              clan: enriched.clan,
            },
          }
        : {}),
      ...(validation.status === 'unverified'
        ? { error: validation.message ?? 'No fue posible verificar el nombre en este momento.' }
        : {}),
    };
  }

  return {
    ...base,
    valid: true,
    error: 'Este juego no soporta comprobación previa de ID.',
  };
}

// ---------------------------------------------------------------------------
// Checkout atómico final (`/api/bot/orders/cart-checkout`)
// ---------------------------------------------------------------------------

export type BotCheckoutMethodInput =
  | 'pagomovil_bdv'
  | 'pago_movil'
  | 'bdv'
  | 'transfer'
  | 'binance_pay'
  | 'binance';

export interface BotCheckoutItemInput {
  gameId: string;
  productId: string;
  qty: number;
  playerId: string;
  serverId?: string | null;
  playerName?: string | null;
}

export interface BotPreverifiedPabiloInput {
  pabiloPaymentId?: string | number | null;
  bankReferenceId?: string | number | null;
  amountBs?: number | null;
}

export interface BotCheckoutPaymentInput {
  method: BotCheckoutMethodInput;
  reference: string;
  alternateReferences?: string[];
  amountPaidBs?: number | null;
  amountPaidUsd?: number | null;
  verifyWithPabilo?: boolean;
  preverifiedPabilo?: BotPreverifiedPabiloInput | null;
}

export interface BotCheckoutCustomerInput {
  phone: string;
  name?: string | null;
  whatsappChatId?: string | null;
}

export interface BotCheckoutInput {
  idempotencyKey: string;
  expectedCatalogVersion?: string | null;
  items: BotCheckoutItemInput[];
  payment: BotCheckoutPaymentInput;
  customer: BotCheckoutCustomerInput;
  note?: string | null;
}

export interface BotOrderItemResponse {
  gameId: string;
  productId: string;
  productName: string;
  qty: number;
  playerId: string;
  serverId?: string;
  playerName?: string;
  status: 'delivered' | 'processing' | 'pending_manual';
  error?: string;
}

export interface BotCheckoutResponse {
  orderId: string;
  orderCode: string;
  status: string;
  idempotentReplay: boolean;
  catalogVersion: string;
  totals: {
    usd: number;
    bs: number;
    paidBs: number;
    overpaymentBs: number;
    webUsd: number;
    webBs: number;
    botMarkupUsd: number;
    botMarkupBs: number;
  };
  payment: {
    verified: boolean;
    method: PaymentMethod;
    reference: string;
    bankReferenceId?: string;
  };
  items: BotOrderItemResponse[];
}

export interface BotOrderStatusResponse {
  orderId: string;
  orderCode: string;
  status: string;
  source: string | null;
  totals: {
    usd: number;
    bs: number;
    paidBs: number;
    overpaymentBs: number;
  };
  payment: {
    verified: boolean;
    method: string;
    reference: string | null;
    bankReferenceId?: string;
  };
  items: BotOrderItemResponse[];
}

function normalizePaymentMethod(method: BotCheckoutMethodInput): PaymentMethod {
  switch (method) {
    case 'pago_movil':
    case 'bdv':
    case 'pagomovil_bdv':
      return 'pagomovil_bdv';
    case 'transfer':
      return 'transfer';
    case 'binance':
    case 'binance_pay':
      return 'binance_pay';
    default:
      throw invalidArgument('Método de pago inválido.');
  }
}

function sanitizeIdempotencyKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw invalidArgument('Idempotency-Key es obligatorio.');
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 160);
  if (!safe) {
    throw invalidArgument('Idempotency-Key es inválido.');
  }
  return safe;
}

function extractBankReferenceId(
  raw: Record<string, unknown> | null | undefined,
  allowLetters: boolean
): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<string, unknown>;
  const nested = (
    data.user_bank_payment && typeof data.user_bank_payment === 'object'
      ? data.user_bank_payment
      : data.userBankPayment && typeof data.userBankPayment === 'object'
        ? data.userBankPayment
        : null
  ) as Record<string, unknown> | null;
  const rawBankRef =
    nested?.bank_reference_id ??
    nested?.bankReferenceId ??
    data.bank_reference_id ??
    data.bankReferenceId;
  if (typeof rawBankRef === 'string' || typeof rawBankRef === 'number') {
    const clean = normalizeReference(String(rawBankRef), allowLetters);
    return clean.length > 0 ? clean : null;
  }
  return null;
}

function mapBotItemStatus(
  item: OrderCartItem,
  order: Order
): { status: 'delivered' | 'processing' | 'pending_manual'; error?: string } {
  if (item.status === 'completed') {
    return { status: 'delivered' };
  }
  if (item.status === 'processing') {
    return { status: 'processing' };
  }

  const itemCalls = (order.dispatch?.calls ?? []).filter((c) => c.itemId === item.itemId);
  const failedCall = itemCalls.find((c) => c.status === 'error' && c.error);
  const error = failedCall?.error ?? (item.status === 'failed' ? order.dispatch?.lastError ?? undefined : undefined);

  if (itemCalls.length > 0 && itemCalls.every((c) => c.status === 'success')) {
    return { status: 'delivered' };
  }
  if (itemCalls.some((c) => c.status === 'processing')) {
    return { status: 'processing' };
  }
  return { status: 'pending_manual', ...(error ? { error } : {}) };
}

function mapOrderItemsForBot(order: Order): BotOrderItemResponse[] {
  const items = Array.isArray(order.items) ? order.items : [];
  if (items.length === 0) {
    const status =
      order.status === 'completed'
        ? 'delivered'
        : order.status === 'dispatching'
          ? 'processing'
          : 'pending_manual';
    return [
      {
        gameId: order.gameId,
        productId: order.productId,
        productName: order.productName,
        qty: order.pricing?.quantity ?? 1,
        playerId: order.playerId,
        ...(order.playerId2 ? { serverId: order.playerId2 } : {}),
        ...(order.playerNickname ? { playerName: order.playerNickname } : {}),
        status,
        ...(order.providerError ? { error: order.providerError } : {}),
      },
    ];
  }

  return items.map((item) => {
    const mapped = mapBotItemStatus(item, order);
    return {
      gameId: item.gameId,
      productId: item.productId,
      productName: item.productName,
      qty: item.quantity,
      playerId: item.playerId,
      ...(item.serverId ? { serverId: item.serverId } : {}),
      ...(item.playerNickname ? { playerName: item.playerNickname } : {}),
      status: mapped.status,
      ...(mapped.error ? { error: mapped.error } : {}),
    };
  });
}

function buildGuestAuthAndProfile(params: {
  uid: string;
  phone: string | null;
  name: string | null;
}): { authUser: AuthUser; profile: UserProfile } {
  const timestamp = now();
  const authUser: AuthUser = {
    uid: params.uid,
    email: null,
    emailVerified: false,
    displayName: params.name,
    photoURL: null,
    role: 'user',
    isAdmin: false,
    isStaff: false,
    authTime: Math.floor(Date.now() / 1000),
  };
  const profile: UserProfile = {
    uid: params.uid,
    email: null,
    displayName: params.name,
    photoURL: null,
    role: 'user',
    walletBalanceUsd: 0,
    points: 0,
    tier: 'hierro',
    referralCode: '',
    referredBy: null,
    referralCount: 0,
    banned: false,
    bannedReason: null,
    phone: params.phone,
    phoneNormalized: params.phone,
    stats: {
      totalOrders: 0,
      completedOrders: 0,
      totalSpentUsd: 0,
      lastOrderAt: null,
    },
    preferences: { notifyEmail: false, notifyOrderUpdates: false },
    createdAt: timestamp,
    updatedAt: timestamp,
    lastLoginAt: timestamp,
  };
  return { authUser, profile };
}

function buildRegisteredAuthUser(profile: UserProfile): AuthUser {
  return {
    uid: profile.uid,
    email: profile.email ?? null,
    emailVerified: true,
    displayName: profile.displayName ?? null,
    photoURL: profile.photoURL ?? null,
    role: profile.role ?? 'user',
    isAdmin: profile.role === 'admin',
    isStaff: profile.role === 'staff' || profile.role === 'admin',
    authTime: Math.floor(Date.now() / 1000),
  };
}

function addReferenceVariants(lockIds: Set<string>, raw: string, allowLetters: boolean): void {
  for (const variant of buildReferenceLookupVariants(raw, allowLetters)) {
    if (variant) lockIds.add(variant);
  }
}

export async function checkoutBotCart(
  input: BotCheckoutInput,
  meta: { ip: string | null; userAgent: string | null }
): Promise<BotCheckoutResponse> {
  const safeKey = sanitizeIdempotencyKey(input.idempotencyKey);
  if (!Array.isArray(input.items) || input.items.length < 1) {
    throw invalidArgument('Debes incluir al menos un producto en items[].');
  }

  const paymentMethod = normalizePaymentMethod(input.payment.method);
  const allowLetters = paymentMethod === 'binance_pay';
  const cleanRef = cleanReferenceInput(input.payment.reference, allowLetters);
  const normalizedRef = normalizeReference(cleanRef, allowLetters);
  if (!normalizedRef) {
    throw invalidArgument('Referencia de pago inválida.');
  }

  // 1. Idempotencia atómica (`botIdempotency/{safeKey}`)
  const idemRef = botIdempotency().doc(safeKey);
  const idemClaim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(idemRef);
    if (snap.exists) {
      const data = snap.data() as {
        status?: string;
        startedAt?: unknown;
        response?: BotCheckoutResponse;
      };
      if (data.status === 'completed' && data.response) {
        return { kind: 'replay' as const, response: data.response };
      }
      if (data.status === 'in_progress') {
        const startedAtMs = millisOf(data.startedAt);
        if (startedAtMs > 0 && Date.now() - startedAtMs < BOT_IDEMPOTENCY_IN_PROGRESS_TTL_MS) {
          throw conflict('Checkout en curso para esta Idempotency-Key.', {
            code: 'CHECKOUT_IN_PROGRESS',
          });
        }
      }
    }

    tx.set(idemRef, {
      status: 'in_progress',
      startedAt: now(),
      updatedAt: now(),
    });
    return { kind: 'claimed' as const };
  });

  if (idemClaim.kind === 'replay') {
    return { ...idemClaim.response, idempotentReplay: true };
  }

  let committedPaymentOrOrder = false;
  let burnedLockIds: string[] = [];

  try {
    // 2. Recálculo servidor de precios WHATSAPP (nunca confiar en montos del bot ni cobrar precio web base)
    const config = await getConfig();
    const { webRateBs, botRateBs } = computeBotExchangeRateBs(config);
    const rate = botRateBs;
    const expectedCatalogVersion = input.expectedCatalogVersion?.trim() || null;

    const normalizedItems = input.items.map((item) => ({
      gameId: item.gameId.trim(),
      productId: item.productId.trim(),
      qty: Math.trunc(item.qty),
      playerId: item.playerId.trim(),
      serverId: item.serverId?.trim() || null,
      playerName: item.playerName?.trim() || null,
    }));

    for (const item of normalizedItems) {
      if (!item.gameId || !item.productId) {
        throw invalidArgument('Cada ítem debe incluir gameId y productId.');
      }
      if (!Number.isInteger(item.qty) || item.qty < 1 || item.qty > 10) {
        throw invalidArgument('La cantidad por línea debe estar entre 1 y 10.');
      }
    }

    const uniqueGameIds = [...new Set(normalizedItems.map((i) => i.gameId))];
    const uniqueProductIds = [...new Set(normalizedItems.map((i) => i.productId))];
    const [gameList, productList] = await Promise.all([
      Promise.all(uniqueGameIds.map((gid) => catalog.getGame(gid))),
      Promise.all(uniqueProductIds.map((pid) => catalog.getProduct(pid))),
    ]);
    const gameMap = new Map(gameList.map((g) => [g.id, g]));
    const productMap = new Map(productList.map((p) => [p.id, p]));

    let totalUsd = 0;
    let totalBs = 0;
    let webSubtotalUsd = 0;
    let webSubtotalBs = 0;
    const pricedItems: Array<{
      gameId: string;
      productId: string;
      qty: number;
      playerId: string;
      serverId: string | null;
      playerName: string | null;
      botUnitPriceUsd: number;
    }> = [];

    for (const item of normalizedItems) {
      const game = gameMap.get(item.gameId);
      const product = productMap.get(item.productId);
      if (!game) throw notFound(`Juego no encontrado: ${item.gameId}`);
      if (!product) throw notFound(`Producto no encontrado: ${item.productId}`);
      if (product.gameId !== game.id) {
        throw invalidArgument(`El producto «${product.name}» no pertenece al juego «${game.name}».`);
      }
      catalog.assertPurchasable(product, game);
      const itemPricing = computeWhatsappProductPricing(product, game, config);
      totalUsd += round2Bot(itemPricing.priceUsd * item.qty);
      totalBs += round2Bot(itemPricing.priceBs * item.qty);
      webSubtotalUsd += round2Bot(round2Bot(itemPricing.webPriceUsd) * item.qty);
      webSubtotalBs += round2Bot(itemPricing.webPriceBs * item.qty);
      pricedItems.push({ ...item, botUnitPriceUsd: itemPricing.priceUsd });
    }
    totalUsd = round2Bot(totalUsd);
    totalBs = round2Bot(totalBs);
    webSubtotalUsd = round2Bot(webSubtotalUsd);
    webSubtotalBs = round2Bot(webSubtotalBs);
    const botMarkupUsd = round2Bot(Math.max(0, totalUsd - webSubtotalUsd));
    const botMarkupBs = round2Bot(Math.max(0, totalBs - webSubtotalBs));

    // 3. Pago y Pabilo (pre-check de paymentRefs + verificación + monto ANTES de quemar)
    const lockIdSet = new Set<string>();
    addReferenceVariants(lockIdSet, normalizedRef, allowLetters);
    for (const altRef of input.payment.alternateReferences ?? []) {
      const cleanAlt = String(altRef ?? '').trim();
      if (cleanAlt) addReferenceVariants(lockIdSet, cleanAlt, allowLetters);
    }

    const preverified = input.payment.preverifiedPabilo ?? null;
    if (preverified) {
      const prePabiloId = String(preverified.pabiloPaymentId ?? '').trim();
      if (prePabiloId) {
        lockIdSet.add(`pabilo_id_${prePabiloId.replace(/[^\w.-]/g, '_')}`);
      }
      const preBankRef = String(preverified.bankReferenceId ?? '').trim();
      if (preBankRef) {
        const canonicalBankRef = normalizeReference(preBankRef, allowLetters);
        if (canonicalBankRef) {
          lockIdSet.add(`bank_ref_${canonicalBankRef}`);
          addReferenceVariants(lockIdSet, canonicalBankRef, allowLetters);
        }
      }
    }

    // Pre-chequeo de colisión en paymentRefs antes de consultar Pabilo.
    const preCheckSnaps = await Promise.all(
      [...lockIdSet].map((lockId) => paymentRefs().doc(lockId).get())
    );
    if (preCheckSnaps.some((snap) => snap.exists)) {
      throw conflict('Esa referencia bancaria ya fue utilizada en otra orden.', {
        code: 'REFERENCE_ALREADY_USED',
      });
    }

    let paidBs = 0;
    let pabiloVerified = false;
    let bankReferenceId: string | null = null;
    let pabiloRaw: Record<string, unknown> | null = null;

    const shouldVerifyWithPabilo =
      !preverified &&
      (input.payment.verifyWithPabilo ??
        (paymentMethod === 'pagomovil_bdv' || paymentMethod === 'binance_pay'));

    if (preverified) {
      pabiloVerified = true;
      const preBankRef = String(preverified.bankReferenceId ?? '').trim();
      bankReferenceId = preBankRef ? normalizeReference(preBankRef, allowLetters) : null;
      paidBs = round(
        Number(
          preverified.amountBs ??
            input.payment.amountPaidBs ??
            (input.payment.amountPaidUsd !== null && input.payment.amountPaidUsd !== undefined
              ? input.payment.amountPaidUsd * rate
              : 0)
        ),
        2
      );
    } else if (shouldVerifyWithPabilo) {
      const verifyResult = await pabilo.verifyPayment({
        bankReference: normalizedRef,
        account: allowLetters ? 'binance' : 'bdv',
        amount: allowLetters ? totalUsd : totalBs,
      });

      if (!verifyResult.found) {
        throw new AppError(
          'invalid_argument',
          verifyResult.message || 'No encontramos ese pago en Pabilo.',
          { code: 'PAYMENT_NOT_FOUND' },
          422
        );
      }

      if (!verifyResult.isNew) {
        throw conflict('Esa referencia bancaria ya fue utilizada (Pabilo is_new: false).', {
          code: 'REFERENCE_ALREADY_USED',
        });
      }

      pabiloVerified = true;
      pabiloRaw = verifyResult.raw;
      bankReferenceId = extractBankReferenceId(verifyResult.raw, allowLetters);
      for (const canonicalId of extractPabiloCanonicalLockIds(verifyResult.raw, allowLetters)) {
        lockIdSet.add(canonicalId);
      }

      if (verifyResult.reportedAmount !== null && Number.isFinite(verifyResult.reportedAmount)) {
        paidBs = allowLetters
          ? round(verifyResult.reportedAmount * rate, 2)
          : round(verifyResult.reportedAmount, 2);
      } else if (verifyResult.amountVerifiedByProvider) {
        paidBs = totalBs;
      } else {
        throw new AppError(
          'invalid_argument',
          'Pabilo no reportó el monto recibido para esta referencia.',
          { code: 'PAYMENT_AMOUNT_UNAVAILABLE' },
          422
        );
      }
    } else {
      paidBs = round(
        Number(
          input.payment.amountPaidBs ??
            (input.payment.amountPaidUsd !== null && input.payment.amountPaidUsd !== undefined
              ? input.payment.amountPaidUsd * rate
              : 0)
        ),
        2
      );
    }

    // Validación estricta de monto ANTES de quemar paymentRefs.
    const tolPct = Number(config.checkout.amountTolerancePercent ?? 0);
    const minAllowedBs = round(totalBs * (1 - tolPct / 100), 2);
    if (!Number.isFinite(paidBs) || paidBs < minAllowedBs) {
      const safePaidBs = Number.isFinite(paidBs) ? round(paidBs, 2) : 0;
      let currentCatalogVersion = '';
      try {
        currentCatalogVersion = (await getBotCatalog()).payload.catalogVersion;
      } catch {
        currentCatalogVersion = '';
      }
      const catalogChanged = Boolean(
        expectedCatalogVersion &&
          currentCatalogVersion &&
          expectedCatalogVersion !== currentCatalogVersion
      );
      throw new AppError(
        'invalid_argument',
        `Pago insuficiente. Se requieren ${totalBs.toFixed(2)} Bs y se recibieron ${safePaidBs.toFixed(2)} Bs.`,
        {
          code: 'INSUFFICIENT_PAYMENT',
          requiredBs: totalBs,
          paidBs: safePaidBs,
          shortfallBs: round(Math.max(0, totalBs - safePaidBs), 2),
          ...(currentCatalogVersion ? { catalogVersion: currentCatalogVersion } : {}),
          catalogChanged,
        },
        422
      );
    }

    const lockIds = [...lockIdSet];

    // Quemado atómico en `paymentRefs` (todas las lecturas antes de escrituras).
    await db.runTransaction(async (tx) => {
      const snaps = await Promise.all(lockIds.map((id) => tx.get(paymentRefs().doc(id))));
      if (snaps.some((snap) => snap.exists)) {
        throw conflict('Esa referencia bancaria ya fue utilizada en otra orden.', {
          code: 'REFERENCE_ALREADY_USED',
        });
      }
      const timestamp = now();
      for (const lockId of lockIds) {
        tx.set(paymentRefs().doc(lockId), {
          reference: normalizedRef,
          source: 'whatsapp_bot',
          idempotencyKey: safeKey,
          createdAt: timestamp,
        });
      }
    });
    burnedLockIds = lockIds;
    committedPaymentOrOrder = true;

    // 4. Resolver cliente (vincula uid si teléfono ya existe en `users/`)
    const normalizedPhone = normalizeWhatsappPhoneE164(input.customer.phone) ?? null;
    const matchedProfile = await resolveWebUserForWhatsappOrder({
      phoneRaw: input.customer.phone,
    });
    const isGuest = !matchedProfile;
    const guestUid = `whatsapp:${normalizedPhone || input.customer.whatsappChatId?.trim() || normalizedRef}`;
    const { authUser, profile } = matchedProfile
      ? { authUser: buildRegisteredAuthUser(matchedProfile), profile: matchedProfile }
      : buildGuestAuthAndProfile({
          uid: guestUid,
          phone: normalizedPhone,
          name: input.customer.name?.trim() || null,
        });

    let createdOrder: Order;
    try {
      createdOrder = await createCartOrder(authUser, profile, {
        items: pricedItems.map((item) => ({
          gameId: item.gameId,
          productId: item.productId,
          quantity: item.qty,
          playerId: item.playerId,
          serverId: item.serverId,
          playerNickname: item.playerName,
          unitPriceUsdOverride: item.botUnitPriceUsd,
        })),
        paymentMethod,
        contactPhone: normalizedPhone,
        customerNote: input.note?.trim() || null,
        ip: meta.ip,
        userAgent: meta.userAgent,
        botMeta: {
          source: 'whatsapp_bot',
          canal: 'WHATSAPP',
          customerSource: isGuest ? 'whatsapp_guest' : 'whatsapp_registered',
          isGuestWhatsapp: isGuest,
          customerName: input.customer.name?.trim() || profile.displayName || null,
          customerPhone: normalizedPhone,
          customerPhoneNormalized: normalizedPhone,
          whatsappRawJid: input.customer.whatsappChatId?.trim() || null,
          chatJid: input.customer.whatsappChatId?.trim() || null,
          skipEmailVerification: true,
          rateOverride: botRateBs,
          totalBsOverride: totalBs,
          botPricingBreakdown: {
            webSubtotalUsd,
            webSubtotalBs,
            botMarkupUsd,
            botMarkupBs,
            webExchangeRateBs: webRateBs,
          },
        },
      });
    } catch (createErr) {
      // Si falló antes de crear la orden, liberar únicamente los locks que acabamos de quemar.
      await Promise.all(
        burnedLockIds.map(async (lockId) => {
          try {
            const ref = paymentRefs().doc(lockId);
            const snap = await ref.get();
            const data = snap.data() as { idempotencyKey?: string; orderId?: string } | undefined;
            if (snap.exists && data?.idempotencyKey === safeKey && !data?.orderId) {
              await ref.delete();
            }
          } catch {
            // Best-effort cleanup
          }
        })
      );
      committedPaymentOrOrder = false;
      throw createErr;
    }

    const orderRef = orders().doc(createdOrder.id);
    const hasAuto = hasAutoItems(createdOrder);
    const verifiedAt = now();
    const orderTotalBs = createdOrder.pricing?.totalBs ?? totalBs;
    const orderOverpaymentBs = Math.max(0, round(paidBs - orderTotalBs, 2));

    await orderRef.set(
      {
        status: 'paid',
        estado: hasAuto ? 'PAGO_VALIDADO' : 'REVISION_MANUAL',
        montoBs: paidBs,
        referencia: normalizedRef,
        ...(orderOverpaymentBs > 0 ? { sobranteBs: orderOverpaymentBs } : {}),
        payment: {
          ...createdOrder.payment,
          method: paymentMethod,
          reference: normalizedRef,
          reportedAmountBs: paidBs,
          paidBs,
          verifiedAt,
          ...(pabiloRaw ? { providerResponse: pabiloRaw } : {}),
          ...(orderOverpaymentBs > 0
            ? { surplusBs: orderOverpaymentBs, overpaymentBs: orderOverpaymentBs }
            : {}),
          ...(bankReferenceId ? { bankReferenceId } : {}),
          pabiloVerified,
        },
        updatedAt: verifiedAt,
      },
      { merge: true }
    );

    // Asociar orderId / orderCode en los locks `paymentRefs`.
    await Promise.all(
      burnedLockIds.map((lockId) =>
        paymentRefs()
          .doc(lockId)
          .set(
            {
              orderId: createdOrder.id,
              orderCode: createdOrder.code,
              updatedAt: verifiedAt,
            },
            { merge: true }
          )
      )
    );

    // Registrar ingreso en Caja Bs (solo métodos en Bs).
    if (paymentMethod !== 'binance_pay' && paymentMethod !== 'wallet') {
      try {
        await bankLedgerService.recordInflow({
          bankSnapshot: createdOrder.payment.bankSnapshot,
          fallbackBank: config.bank,
          paymentMethod,
          amountBs: paidBs,
          source: 'whatsapp',
          orderId: createdOrder.id,
          orderCode: createdOrder.code,
          reference: normalizedRef,
          note:
            orderOverpaymentBs > 0
              ? `Checkout bot WhatsApp (sobrepago ${orderOverpaymentBs.toFixed(2)} Bs)`
              : 'Checkout bot WhatsApp',
          createdBy: 'system:whatsapp_bot',
        });
      } catch (ledgerErr) {
        log.warn('No se pudo registrar ingreso de bot checkout en Caja Bs', {
          orderId: createdOrder.id,
          error: ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr),
        });
      }
    }

    // Despacho automático (o preparación manual) por línea.
    try {
      if (hasAuto) {
        await dispatchService.dispatchOrder(createdOrder.id);
      } else {
        await dispatchService.prepareManualOrder(createdOrder.id);
      }
    } catch (dispatchErr) {
      log.warn('Fallo parcial o inesperado al despachar orden de bot checkout', {
        orderId: createdOrder.id,
        error: dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr),
      });
    }

    const finalSnap = await orderRef.get();
    const finalOrder: Order = finalSnap.exists
      ? ({ id: finalSnap.id, ...finalSnap.data() } as Order)
      : createdOrder;

    let currentCatalogVersion = '';
    try {
      currentCatalogVersion = (await getBotCatalog()).payload.catalogVersion;
    } catch {
      currentCatalogVersion = '';
    }

    const response: BotCheckoutResponse = {
      orderId: finalOrder.id,
      orderCode: finalOrder.code,
      status: finalOrder.status,
      idempotentReplay: false,
      catalogVersion: currentCatalogVersion,
      totals: {
        usd: round(finalOrder.pricing?.totalUsd ?? totalUsd, 2),
        bs: round(orderTotalBs, 2),
        paidBs: round(paidBs, 2),
        overpaymentBs: round(orderOverpaymentBs, 2),
        webUsd: webSubtotalUsd,
        webBs: webSubtotalBs,
        botMarkupUsd,
        botMarkupBs,
      },
      payment: {
        verified: true,
        method: paymentMethod,
        reference: normalizedRef,
        ...(bankReferenceId ? { bankReferenceId } : {}),
      },
      items: mapOrderItemsForBot(finalOrder),
    };

    await idemRef.set({
      status: 'completed',
      orderId: finalOrder.id,
      orderCode: finalOrder.code,
      completedAt: now(),
      updatedAt: now(),
      response,
    });

    return response;
  } catch (err) {
    if (!committedPaymentOrOrder) {
      await idemRef.delete().catch(() => undefined);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Consulta bajo demanda (`GET /api/bot/orders/:orderCodeOrId`)
// ---------------------------------------------------------------------------

export async function getBotOrderStatus(orderCodeOrId: string): Promise<BotOrderStatusResponse> {
  const key = orderCodeOrId.trim();
  if (!key) throw invalidArgument('Debes indicar orderCode o orderId.');

  let snap = await orders().doc(key).get();
  if (!snap.exists) {
    const byCode = await orders().where('code', '==', key.toUpperCase()).limit(1).get();
    if (!byCode.empty) snap = byCode.docs[0];
  }
  if (!snap.exists) {
    throw notFound('Orden no encontrada.');
  }

  const order = { id: snap.id, ...snap.data() } as Order;
  const paymentObj = (order.payment ?? {}) as Order['payment'] & {
    bankReferenceId?: string | null;
    pabiloVerified?: boolean;
  };
  const totalBs = round(order.pricing?.totalBs ?? order.montoBs ?? 0, 2);
  const paidBs = round(paymentObj.paidBs ?? paymentObj.reportedAmountBs ?? order.montoBs ?? 0, 2);
  const overpaymentBs = round(
    paymentObj.overpaymentBs ?? paymentObj.surplusBs ?? order.sobranteBs ?? 0,
    2
  );
  const verified = Boolean(paymentObj.verifiedAt || paymentObj.pabiloVerified);

  return {
    orderId: order.id,
    orderCode: order.code,
    status: order.status,
    source: order.source ?? null,
    totals: {
      usd: round(order.pricing?.totalUsd ?? order.montoUsd ?? 0, 2),
      bs: totalBs,
      paidBs,
      overpaymentBs,
    },
    payment: {
      verified,
      method: paymentObj.method ?? 'pagomovil_bdv',
      reference: paymentObj.reference ?? order.referencia ?? null,
      ...(paymentObj.bankReferenceId ? { bankReferenceId: paymentObj.bankReferenceId } : {}),
    },
    items: mapOrderItemsForBot(order),
  };
}
