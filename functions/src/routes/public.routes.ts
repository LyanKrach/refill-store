/** Endpoints públicos: configuración de la tienda y catálogo. */
import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { orders, playerIdCache, now } from '../config/firebase';
import { centralOneApiKey, centralOneBaseUrl } from '../config/env';
import { fetchJson } from '../lib/fetchJson';
import { log } from '../lib/logger';
import type { Game, Order, Product } from '../types/models';
import { asyncHandler, clientIp, ok, parseBody, parseParams, parseQuery } from '../lib/http';
import { usdToBs } from '../lib/money';
import { normalizeLadder } from '../lib/tiers';
import * as catalog from '../services/catalog';
import * as modalsService from '../services/modals';
import { getConfig, toPublicConfig } from '../services/settings';
import { buildSupportUrl } from '../services/whatsapp';
import {
  assertStorefrontGame,
  belongsToStorefront,
  resolveStorefront,
} from '../lib/storefront';
import { PAGE_LIMIT } from '../lib/pagination';
import { getCachedPublicCatalog } from '../lib/publicCatalogCache';
import { geminiGlobalRateLimit, rateLimit } from '../middleware/rateLimit';
import * as fazerCards from '../services/fazercards';
import * as chatbotService from '../services/chatbot';
import * as centralOne from '../services/centralOne';
import * as steamGifter from '../services/steamGifter';
import {
  fetchEnrichedFreeFireProfile,
  type EnrichedFreeFireProfile,
} from '../services/ffProfileEnricher';
import { failedPrecondition, invalidArgument, notFound, providerError } from '../lib/errors';
import { resolveFazerValidationCategory } from '../lib/validation';

/**
 * Familias del catálogo .com. `game_key` queda vacía tras pasar a Central One
 * (no vende keys), pero se conserva: el conteo da 0 y la tienda oculta la
 * sección, mientras que quitarla rompería `?family=game_key` en enlaces viejos.
 */
const FAZER_FAMILIES = ['topup', 'gift_card', 'game_key', 'streaming', 'ia'] as const;
const HOME_CATEGORIES_PER_FAMILY = 8;

export const publicRouter = Router();

const chatbotAnswerSchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().trim().min(1).max(600),
      })
    )
    .min(1)
    .max(6)
    .superRefine((messages, context) => {
      if (messages[messages.length - 1]?.role !== 'user') {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'El último mensaje debe ser una pregunta.' });
      }
    }),
});

/** Estado de salud, útil para monitoreo. */
publicRouter.get(
  '/health',
  asyncHandler(async (_req, res) => {
    ok(res, { status: 'ok', time: new Date().toISOString() });
  })
);

/** Respuesta pública del asistente de preguntas, fundamentada en datos del servidor. */
publicRouter.post(
  '/chatbot/answer',
  rateLimit({
    name: 'support_chatbot',
    max: 10,
    windowSeconds: 300,
    keyResolver: (req) => clientIp(req) ?? req.user?.uid ?? 'anon',
    message: 'Enviaste varias preguntas seguidas. Espera un momento e inténtalo de nuevo.',
  }),
  geminiGlobalRateLimit,
  asyncHandler(async (req, res) => {
    const { messages } = parseBody(req, chatbotAnswerSchema);
    const answer = await chatbotService.answerSupportQuestion(messages, resolveStorefront(req));
    ok(res, answer);
  })
);

/** Configuración visible por cualquiera: tasa, datos bancarios, avisos. */
publicRouter.get(
  '/config',
  asyncHandler(async (_req, res) => {
    const config = await getConfig();
    ok(res, {
      ...toPublicConfig(config),
      supportUrl: buildSupportUrl(config.whatsapp.supportNumber),
      telegramSupportUrl: `https://t.me/${(config.telegramSupportBotUsername || 'V2RefillBot').replace(/^@/, '')}`,
      // La escalera se sirve entera para que la tienda la pinte tal cual y no
      // tenga que repetir umbrales que luego se desincronizan.
      tiers: normalizeLadder(config.tiers),
    });
  })
);

/**
 * Catálogo de portada.
 * Inefable tiene sólo dos juegos, así que incluye sus paquetes activos para
 * compatibilidad con clientes antiguos. La tienda .com (catálogo sincronizado
 * de Central One, y de FazerCards mientras conviva) devuelve sólo 8 categorías
 * por familia y sus totales; el listado completo se consulta por familia y las
 * ofertas sólo al abrir una categoría.
 *
 * Totales: el conteo del catálogo sincronizado sólo incluye
 * `provider in ['fazercards','centralone']`; los juegos de Inefable que se
 * añaden a mano (Free Fire y los manuales) se suman aparte, una vez cada uno.
 */
publicRouter.get(
  '/catalog',
  asyncHandler(async (req, res) => {
    const storefront = resolveStorefront(req);
    const familyQuery = z.object({
      family: z.enum(FAZER_FAMILIES).optional(),
      search: z.string().trim().min(2).max(60).optional(),
      cursor: z.string().max(400).optional(),
      limit: z.coerce.number().int().min(PAGE_LIMIT.min).max(PAGE_LIMIT.max).default(30),
    });
    const { family, search, cursor, limit } = parseQuery(req, familyQuery);
    const cacheKey = `catalog-base:${storefront}:${family ?? ''}:${search ?? ''}:${cursor ?? ''}:${limit}`;

    if (storefront === 'fazercards') {
      // Caché base de 45s: sólo lecturas de Firestore; nunca incluye el stock vivo de 15s.
      const results = await getCachedPublicCatalog(cacheKey, async () => {
        const families = family ? [family] : [...FAZER_FAMILIES];
        return Promise.all(
          families.map(async (currentFamily) => {
            const isManualOnlyFamily = currentFamily === 'streaming' || currentFamily === 'ia';
            const [page, total] = isManualOnlyFamily
              ? await Promise.all([
                  catalog.listManualGamesByFamily(currentFamily).then((all) => {
                    const term = search?.toLowerCase();
                    const filtered = term
                      ? all.filter((item) => item.name.toLowerCase().includes(term) || item.id.includes(term))
                      : all;
                    return {
                      items: filtered,
                      nextCursor: null,
                      total: filtered.length,
                    };
                  }),
                  catalog.listManualGamesByFamily(currentFamily).then((all) => all.length),
                ])
              : await Promise.all([
                  family
                    ? search
                      ? catalog.searchStorefrontGamesByFamily(currentFamily, search, { cursor, limit })
                      : catalog.pageStorefrontGamesByFamily(currentFamily, { cursor, limit })
                    : catalog.listStorefrontHomeGamesByFamily(currentFamily, HOME_CATEGORIES_PER_FAMILY).then((items) => ({
                        items,
                        nextCursor: null,
                        total: undefined,
                      })),
                  family ? Promise.resolve(undefined) : catalog.countStorefrontGamesByFamily(currentFamily),
                ]);
            let extraCount = 0;
            if (currentFamily === 'topup' && !cursor) {
              const term = search?.toLowerCase();
              const known = new Set(page.items.map((item) => item.id));
              const extras = (await catalog.listManualInefableGames()).filter(
                (game) => !known.has(game.id) && (!term || game.name.toLowerCase().includes(term))
              );
              page.items.push(...extras);
              if (page.total !== undefined) page.total += extras.length;
              extraCount = extras.length;
            }

            // Pre-filtra juegos sin `productCount` dentro del caché base para no leer
            // productos de Firestore en cada refresco de 30s.
            const sellableItems = (
              await Promise.all(
                page.items.map(async (game) => {
                  if (catalog.isTemporarilyOutOfStockCentralOneGame(game)) return game;
                  if (game.active === false) return null;
                  if (typeof game.productCount === 'number') return game.productCount > 0 ? game : null;
                  return (await catalog.hasSellableProducts(game.id)) ? game : null;
                })
              )
            ).filter((game): game is Game => Boolean(game));

            return {
              family: currentFamily,
              items: sellableItems,
              nextCursor: page.nextCursor,
              total: page.total,
              categoryTotal: total === undefined ? undefined : total + extraCount,
            };
          })
        );
      });

      // Overlay de disponibilidad en vivo (caché independiente de 15s) SIEMPRE fuera del caché de 45s.
      const anyLiveIds = results.some((r) =>
        r.items.some((g) => g.provider === 'centralone' && Array.isArray(g.liveOfferIds) && g.liveOfferIds.length > 0)
      );
      const canRecoverOutOfStock = !cursor && centralOne.isCentralOneConfigured();
      const [config, stockMap, outOfStockCoGames] = await Promise.all([
        getConfig(),
        anyLiveIds || canRecoverOutOfStock ? centralOne.getLiveCatalogStockMap() : Promise.resolve(null),
        canRecoverOutOfStock ? catalog.listOutOfStockCentralOneGames().catch(() => [] as Game[]) : Promise.resolve([] as Game[]),
      ]);
      const termLower = search?.toLowerCase() ?? null;
      const recoveredGameIds: string[] = [];
      const visibleResults = await Promise.all(
        results.map(async (result) => {
          const baseItems = [...result.items];
          let addedRecovered = 0;
          if (!cursor && stockMap && outOfStockCoGames.length > 0) {
            const existingIds = new Set(baseItems.map((item) => item.id));
            for (const oosGame of outOfStockCoGames) {
              if (oosGame.providerFamily !== result.family || existingIds.has(oosGame.id)) continue;
              if (!Array.isArray(oosGame.liveOfferIds) || oosGame.liveOfferIds.length === 0) continue;
              if (termLower && !oosGame.name.toLowerCase().includes(termLower) && !oosGame.id.includes(termLower)) {
                continue;
              }
              const hasLiveStock = oosGame.liveOfferIds.some((offerId) => stockMap.get(offerId)?.inStock === true);
              if (!hasLiveStock) continue;
              baseItems.push({ ...oosGame, active: true, hiddenReason: null });
              existingIds.add(oosGame.id);
              recoveredGameIds.push(oosGame.id);
              addedRecovered += 1;
            }
          }
          const filtered = await filterLiveVisibleGames(baseItems, stockMap);
          const hidden = result.items.length + addedRecovered - filtered.length;
          return {
            ...result,
            items: filtered,
            total: result.total === undefined ? undefined : Math.max(0, result.total + addedRecovered - hidden),
            categoryTotal:
              result.categoryTotal === undefined ? undefined : Math.max(0, result.categoryTotal + addedRecovered - hidden),
          };
        })
      );
      if (recoveredGameIds.length > 0) {
        scheduleGameSummaryRefresh(recoveredGameIds);
      }
      ok(res, {
        rate: config.rate.value,
        games: visibleResults.flatMap((result) => result.items.map(catalog.toPublicGame)),
        products: [],
        familyCounts: Object.fromEntries(visibleResults.flatMap((result) =>
          result.categoryTotal === undefined ? [] : [[result.family, result.categoryTotal]]
        )),
        nextCursor: family ? visibleResults[0]?.nextCursor ?? null : null,
        total: family ? visibleResults[0]?.total : undefined,
      });
      return;
    }

    const { gameList, rawProducts } = await getCachedPublicCatalog(cacheKey, async () => {
      const gamesVisible = (await catalog.listGames({ onlyActive: true })).filter((game) =>
        belongsToStorefront(game, storefront)
      );
      const productsRaw = (
        await Promise.all(
          gamesVisible.map((game) => catalog.listProducts({ gameId: game.id }))
        )
      ).flat();
      return { gameList: gamesVisible, rawProducts: productsRaw };
    });

    const [config, productList] = await Promise.all([
      getConfig(),
      filterAvailableProducts(rawProducts),
    ]);
    const gamesWithProducts = new Set(productList.map((product) => product.gameId));
    const visibleGames = gameList.filter((game) => gamesWithProducts.has(game.id));

    ok(res, {
      rate: config.rate.value,
      games: visibleGames.map(catalog.toPublicGame),
      products: productList.map((product) =>
        catalog.toPublicProduct(product, config.rate.value, config.pricing.roundToBs)
      ),
      familyCounts: {},
    });
  })
);

async function filterAvailableProducts(productList: Product[]): Promise<Product[]> {
  const needsLiveStock = productList.some(centralOne.productUsesCentralOne);
  const stockMap = needsLiveStock ? await centralOne.getLiveCatalogStockMap() : null;
  const available: Product[] = [];
  for (const product of productList) {
    const status = centralOne.resolveProductLiveAvailability(product, stockMap);
    if (!status.available) continue;
    available.push(
      status.checked
        ? {
            ...product,
            active: true,
            stock: status.stock,
            inStock: status.available,
            availability: (status.available ? 'in_stock' : 'out_of_stock') as 'in_stock' | 'out_of_stock',
          }
        : product
    );
  }
  return available;
}

const SUMMARY_REFRESH_THROTTLE_MS = 60_000;
const lastGameRefreshAt = new Map<string, number>();

function scheduleGameSummaryRefresh(gameIds: string[]): void {
  const nowMs = Date.now();
  const due: string[] = [];
  for (const id of gameIds) {
    const last = lastGameRefreshAt.get(id) ?? 0;
    if (nowMs - last >= SUMMARY_REFRESH_THROTTLE_MS) {
      lastGameRefreshAt.set(id, nowMs);
      due.push(id);
    }
  }
  if (due.length > 0) {
    void catalog.refreshCentralOneGameSummaries(due).catch(() => undefined);
  }
}

/** Oculta juegos de Central One sin ningún paquete disponible en vivo y reactiva los agotados cuando vuelve el stock. */
async function filterLiveVisibleGames(
  gameList: Game[],
  prefetchedStockMap?: Map<string, centralOne.LiveCatalogStockEntry> | null
): Promise<Game[]> {
  const candidates = gameList.filter(
    (game) => game.active !== false || catalog.isTemporarilyOutOfStockCentralOneGame(game)
  );
  const checked = await Promise.all(
    candidates.map(async (game) => {
      if (catalog.isTemporarilyOutOfStockCentralOneGame(game)) {
        return game;
      }
      if (typeof game.productCount === 'number') {
        return game.productCount > 0 ? game : null;
      }
      return (await catalog.hasSellableProducts(game.id)) ? game : null;
    })
  );
  const withCount = checked.filter((game): game is Game => Boolean(game));
  const needsStockMap =
    prefetchedStockMap === undefined &&
    withCount.some(
      (game) => game.provider === 'centralone' && Array.isArray(game.liveOfferIds) && game.liveOfferIds.length > 0
    );
  const stockMap = prefetchedStockMap !== undefined ? prefetchedStockMap : needsStockMap ? await centralOne.getLiveCatalogStockMap() : null;
  if (!stockMap) {
    return withCount.filter((game) => game.active !== false);
  }
  const visible: Game[] = [];
  const staleIds: string[] = [];
  for (const game of withCount) {
    if (game.provider !== 'centralone' || !Array.isArray(game.liveOfferIds) || game.liveOfferIds.length === 0) {
      if (game.active !== false) visible.push(game);
      continue;
    }
    const hasStock = game.liveOfferIds.some((offerId) => stockMap.get(offerId)?.inStock === true);
    if (!hasStock) {
      if (game.active !== false) staleIds.push(game.id);
      continue;
    }
    if (catalog.isTemporarilyOutOfStockCentralOneGame(game)) {
      staleIds.push(game.id);
      visible.push({ ...game, active: true, hiddenReason: null });
    } else {
      visible.push(game);
    }
  }
  if (staleIds.length > 0) {
    scheduleGameSummaryRefresh(staleIds);
  }
  return visible;
}

/** Producto directo para que el checkout no dependa del catálogo entero. */
publicRouter.get(
  '/products/:productId',
  asyncHandler(async (req, res) => {
    const { productId } = parseParams(req, z.object({ productId: z.string().min(1) }));
    const storefront = resolveStorefront(req);
    const cacheKey = `product-base:${storefront}:${productId}`;

    // Sólo cachea la lectura base de Firestore (45s); la disponibilidad en vivo (15s) se evalúa siempre.
    const { product, game } = await getCachedPublicCatalog(cacheKey, async () => {
      const loadedProduct = await catalog.getProduct(productId);
      const loadedGame = await catalog.getGame(loadedProduct.gameId);
      assertStorefrontGame(req, loadedGame);
      return { product: loadedProduct, game: loadedGame };
    });

    const [config, stockMap] = await Promise.all([
      getConfig(),
      centralOne.productUsesCentralOne(product)
        ? centralOne.getLiveCatalogStockMap()
        : Promise.resolve(null),
    ]);
    const availability = centralOne.resolveProductLiveAvailability(product, stockMap);
    const recoverableOutOfStock = catalog.isTemporarilyOutOfStockCentralOneGame(game);
    if ((!game.active && !recoverableOutOfStock) || !availability.available) {
      throw failedPrecondition('Ese producto está agotado o no está disponible ahora.');
    }
    const effectiveGame = recoverableOutOfStock ? { ...game, active: true, hiddenReason: null } : game;
    if (recoverableOutOfStock) {
      scheduleGameSummaryRefresh([game.id]);
    }
    const effectiveProduct = availability.checked
      ? {
          ...product,
          active: true,
          stock: availability.stock,
          inStock: availability.available,
          availability: (availability.available ? 'in_stock' : 'out_of_stock') as 'in_stock' | 'out_of_stock',
        }
      : product;

    const publicProduct = catalog.toPublicProduct(effectiveProduct, config.rate.value, config.pricing.roundToBs);

    ok(res, {
      rate: config.rate.value,
      game: catalog.toPublicGame(effectiveGame),
      product: publicProduct,
    });
  })
);

/** Catálogo de un juego concreto. */
publicRouter.get(
  '/games/:gameId',
  asyncHandler(async (req, res) => {
    const { gameId } = parseParams(req, z.object({ gameId: z.string().min(1) }));
    const storefront = resolveStorefront(req);
    const cacheKey = `game-base:${storefront}:${gameId}`;

    // Sólo cachea la lectura base de Firestore (45s); el filtrado por stock vivo (15s) corre siempre.
    const { game, rawProducts } = await getCachedPublicCatalog(cacheKey, async () => {
      const [loadedGame, loadedProducts] = await Promise.all([
        catalog.getGame(gameId),
        catalog.listProducts({ gameId }),
      ]);
      assertStorefrontGame(req, loadedGame);
      return { game: loadedGame, rawProducts: loadedProducts };
    });

    const recoverableOutOfStock = catalog.isTemporarilyOutOfStockCentralOneGame(game);
    if (!game.active && !recoverableOutOfStock) throw notFound('Ese juego no está disponible ahora.');

    const [config, productList] = await Promise.all([
      getConfig(),
      filterAvailableProducts(rawProducts),
    ]);
    if (productList.length === 0) {
      if (game.provider === 'centralone' && game.active) {
        scheduleGameSummaryRefresh([game.id]);
      }
      throw notFound('Ese juego no tiene paquetes disponibles ahora.');
    }
    const effectiveGame = recoverableOutOfStock ? { ...game, active: true, hiddenReason: null } : game;
    if (recoverableOutOfStock) {
      scheduleGameSummaryRefresh([game.id]);
    }

    ok(res, {
      game: catalog.toPublicGame(effectiveGame),
      rate: config.rate.value,
      products: productList.map((product) =>
        catalog.toPublicProduct(product, config.rate.value, config.pricing.roundToBs)
      ),
    });
  })
);

/**
 * Valida un Player ID en tiempo real usando Central One v1 con caché inteligente.
 * Endpoint público protegido con rate-limiting por IP.
 */
publicRouter.post(
  ['/public/validate-player', '/validate-player'],
  rateLimit({
    name: 'validate_player_public',
    max: 12,
    windowSeconds: 60,
    keyResolver: (req) => clientIp(req) ?? req.user?.uid ?? 'anon',
    message: 'Has realizado varias consultas seguidas. Espera un momento antes de intentar de nuevo.',
  }),
  asyncHandler(async (req, res) => {
    const allowedGlobal = await consumeCentralOneValidateBudget(req, res);
    if (!allowedGlobal) {
      throw failedPrecondition(
        'Estamos verificando muchos IDs en este momento. Espera unos segundos e intenta de nuevo.'
      );
    }
    const body = parseBody(
      req,
      z.object({
        gameSlug: z.string().trim().min(1),
        playerId: z.string().trim().min(1),
        serverId: z.string().trim().optional().nullable(),
      })
    );

    const isFreeFire = centralOne.normalizeGameSlug(body.gameSlug) === 'free-fire';
    const [validationSettled, enrichedSettled] = await Promise.allSettled([
      centralOne.validatePlayerId({
        gameSlug: body.gameSlug,
        playerId: body.playerId,
        serverId: body.serverId ?? undefined,
      }),
      isFreeFire ? fetchEnrichedFreeFireProfile(body.playerId) : Promise.resolve(null),
    ]);
    if (validationSettled.status === 'rejected') throw validationSettled.reason;

    const result = validationSettled.value;
    const enrichedProfile =
      isFreeFire && enrichedSettled.status === 'fulfilled' ? enrichedSettled.value : null;

    ok(res, {
      status: result.status,
      playerName: result.playerName,
      message: result.message,
      supported: result.supported,
      cached: result.cached,
      ...(isFreeFire ? { profile: enrichedProfile } : {}),
    });
  })
);

// ---------------------------------------------------------------------------
// Validación genérica para los juegos del catálogo de Central One
// ---------------------------------------------------------------------------

/**
 * Central One permite 30 validaciones por minuto para TODA la cuenta, y el
 * límite por IP de la ruta se esquiva cambiando de IP. Por eso las consultas
 * de los juegos `co-*` pasan además por un cupo global compartido (Firestore,
 * clave constante) un poco por debajo del tope, para dejar aire a los reintentos
 * del despacho. Se consume sólo si no hubo acierto de caché.
 */
const CENTRAL_ONE_VALIDATE_GLOBAL = { max: 25, windowSeconds: 60 } as const;
const centralOneValidateBudget = rateLimit({
  name: 'centralone_validate',
  max: CENTRAL_ONE_VALIDATE_GLOBAL.max,
  windowSeconds: CENTRAL_ONE_VALIDATE_GLOBAL.windowSeconds,
  keyResolver: () => 'centralone_validate_global',
});

/** `true` si queda cupo global. Si Firestore falla, el middleware deja pasar. */
function consumeCentralOneValidateBudget(req: Request, res: Response): Promise<boolean> {
  return new Promise((resolve) => {
    void centralOneValidateBudget(req, res, (error?: unknown) => resolve(!error));
  });
}

const CENTRAL_ONE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const UNVERIFIED_MESSAGE =
  'No fue posible verificar el nombre en este momento. Asegúrate de que el ID sea correcto.';

type GameValidationResponse = {
  valid: boolean;
  playerName: string | null;
  region: null;
  status: 'valid' | 'invalid' | 'unverified';
  message?: string;
  /** Sólo Free Fire: perfil enriquecido del microservicio. Nunca condiciona la validación. */
  profile?: EnrichedFreeFireProfile | null;
};

function unverifiedResponse(message = UNVERIFIED_MESSAGE): GameValidationResponse {
  // «Sin verificar» nunca bloquea la compra: el comprador sigue bajo su
  // responsabilidad, igual que con el camino por slug.
  return { valid: true, playerName: null, region: null, status: 'unverified', message };
}

/**
 * `POST /player/validate` sobre una oferta concreta. Nunca lanza; sin reintentos
 * (cada intento gasta cupo de la cuenta) y con el mismo timeout que el
 * validador por slug.
 */
async function callCentralOneValidate(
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
      log.warn('Central One rechazó la validación de ID', { status: response.status, productId });
      return { status: 'unverified', playerName: null, reason: `http_${response.status}` };
    }
    const status = response.data?.status;
    const rawName = response.data?.player?.name;
    const playerName = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null;
    if (status === 'valid') return { status: 'valid', playerName, reason: null };
    if (status === 'invalid') return { status: 'invalid', playerName: null, reason: null };
    const reason = response.data?.reason;
    return { status: 'unverified', playerName: null, reason: typeof reason === 'string' ? reason : 'unverified' };
  } catch (error) {
    log.warn('Fallo de red o timeout validando ID en Central One', {
      productId,
      error: error instanceof Error ? error.name : String(error),
    });
    return { status: 'unverified', playerName: null, reason: 'network_error' };
  }
}

/**
 * Valida contra Central One un juego de su catálogo (`provider: 'centralone'`).
 *
 * No usa el mapa fijo por slug (`CENTRAL_ONE_SUPPORTED_GAMES`): un id como
 * `co-topup-free-fire-global` caería en el `product_id` de Free Fire LATAM y
 * validaría contra otra región. Aquí manda la oferta real del juego —la que
 * eligió el comprador si es de este juego, si no la primera activa— y el
 * `target_payload` lleva exactamente las claves que esa oferta declara.
 */
async function validateCentralOneCatalogGame(
  req: Request,
  res: Response,
  game: Game,
  input: { playerId: string; zoneId: string; fields: Record<string, string>; productId?: string }
): Promise<GameValidationResponse> {
  if (!game.validatesPlayerId || game.requiresPlayerData === false) {
    return unverifiedResponse('Este juego no admite comprobación previa del ID. Revisa el dato antes de pagar.');
  }
  if (!centralOne.isCentralOneConfigured()) return unverifiedResponse();

  const rawProducts = await catalog.listProducts({ gameId: game.id });
  const productList = await filterAvailableProducts(rawProducts);
  const target = catalog.pickCentralOneValidationTarget(game, productList, input.productId ?? null);
  if (!target || target.targetFields.length === 0) return unverifiedResponse();

  const payload = centralOne.buildTargetPayloadFromFields(target.targetFields, input.fields, {
    playerId: input.playerId,
    playerId2: input.zoneId || null,
  });
  const missing = target.targetFields.find((key) => !payload[key]);
  if (missing) {
    const label = catalog.resolvePlayerFields(game).find((field) => field.key === missing)?.label ?? missing;
    throw invalidArgument(`Completa «${label}» para verificar.`);
  }

  // Caché por juego y datos de la cuenta (no por oferta: la cuenta es la misma
  // en todo el juego). Sólo se guardan los `valid`, como en el validador por slug.
  const cacheKey = centralOne.buildCacheKey(
    game.id,
    target.targetFields.map((key) => payload[key]).join('__')
  );
  try {
    const cached = await playerIdCache().doc(cacheKey).get();
    const data = cached.exists ? cached.data() : undefined;
    const cachedAtMs = typeof data?.cachedAt?.toMillis === 'function' ? data.cachedAt.toMillis() : 0;
    if (data?.status === 'valid' && cachedAtMs > 0 && Date.now() - cachedAtMs < CENTRAL_ONE_CACHE_TTL_MS) {
      return { valid: true, playerName: data.playerName ?? null, region: null, status: 'valid' };
    }
  } catch (error) {
    log.warn('Error al consultar caché de playerIdCache', { error: String(error) });
  }

  if (!(await consumeCentralOneValidateBudget(req, res))) {
    log.warn('Cupo global de validaciones de Central One agotado', CENTRAL_ONE_VALIDATE_GLOBAL);
    return unverifiedResponse('Hay muchas verificaciones en este momento. Revisa el dato antes de pagar o intenta en un minuto.');
  }

  const result = await callCentralOneValidate(target.productId, payload);
  if (result.status === 'valid') {
    playerIdCache()
      .doc(cacheKey)
      .set({
        gameSlug: game.id,
        playerId: input.playerId,
        serverId: input.zoneId || null,
        playerName: result.playerName,
        status: 'valid',
        cachedAt: now(),
        updatedAt: now(),
      })
      .catch((error) => log.warn('Fallo al escribir en playerIdCache', { error: String(error) }));
    return { valid: true, playerName: result.playerName, region: null, status: 'valid' };
  }
  if (result.status === 'invalid') {
    return {
      valid: false,
      playerName: null,
      region: null,
      status: 'invalid',
      message: 'El ID ingresado no existe en este juego. Verifica tus datos.',
    };
  }
  return unverifiedResponse(
    result.reason === 'not_supported' ? 'Este juego no admite comprobación previa del ID. Revisa el dato antes de pagar.' : UNVERIFIED_MESSAGE
  );
}

/** Valida Player ID / User ID antes de ordenar. Esta consulta no crea una orden. */
publicRouter.post(
  '/games/:gameId/validate-player',
  rateLimit({
    name: 'player_id_validation',
    max: 15,
    windowSeconds: 300,
    message: 'Hiciste varias verificaciones seguidas. Espera unos minutos.',
  }),
  asyncHandler(async (req, res) => {
    const { gameId } = parseParams(req, z.object({ gameId: z.string().min(1) }));
    const body = parseBody(
      req,
      z.object({
        playerId: z.string().trim().optional(),
        zoneId: z.string().trim().optional(),
        fields: z.record(z.string()).optional(),
        /** Oferta elegida: en los juegos de Central One se valida contra ella. */
        productId: z.string().trim().max(200).optional(),
      })
    );

    const rawFields = body.fields ?? {};
    const playerId = (
      body.playerId ||
      rawFields.player_id ||
      rawFields.game_user_id ||
      rawFields.playerId ||
      rawFields.userId ||
      rawFields.user_id ||
      ''
    ).trim();

    const zoneId = (
      body.zoneId ||
      rawFields.zone_id ||
      rawFields.zoneId ||
      rawFields.server_id ||
      rawFields.serverId ||
      ''
    ).trim();

    if (!playerId) {
      throw invalidArgument('Debes ingresar tu Player ID / User ID para verificar.');
    }

    const game = await catalog.getGame(gameId).catch(() => null);

    // Free Fire es el único juego con perfil enriquecido. La validación sigue
    // dependiendo exclusivamente de Central One: el perfil es un extra.
    const isFreeFire = centralOne.normalizeGameSlug(gameId) === 'free-fire';
    let enrichedProfile: EnrichedFreeFireProfile | null = null;

    // Catálogo de Central One: va antes del camino por slug porque
    // `isSupportedGame` reconoce cualquier id que contenga «free-fire» o
    // «blood-strike», también los `co-*`, y los mandaría al producto fijo.
    if (game?.provider === 'centralone') {
      const input = { playerId, zoneId, fields: rawFields, productId: body.productId };
      if (!isFreeFire) {
        return ok(res, await validateCentralOneCatalogGame(req, res, game, input));
      }

      // En Free Fire, la validación y el perfil salen en paralelo. Si el perfil
      // falla o tarda, `fetchEnrichedFreeFireProfile` devuelve `null` y la
      // validación obligatoria no se ve afectada.
      const [validation, enriched] = await Promise.allSettled([
        validateCentralOneCatalogGame(req, res, game, input),
        fetchEnrichedFreeFireProfile(playerId),
      ]);
      if (validation.status === 'rejected') throw validation.reason;

      enrichedProfile = enriched.status === 'fulfilled' ? enriched.value : null;
      return ok(res, { ...validation.value, profile: enrichedProfile });
    }

    if (centralOne.isSupportedGame(gameId)) {
      const [cOneSettled, enrichedSettled] = await Promise.allSettled([
        centralOne.validatePlayerId({
          gameSlug: gameId,
          playerId,
          serverId: zoneId || undefined,
        }),
        isFreeFire ? fetchEnrichedFreeFireProfile(playerId) : Promise.resolve(null),
      ]);
      if (cOneSettled.status === 'rejected') throw cOneSettled.reason;

      const cOneResult = cOneSettled.value;
      if (isFreeFire && enrichedSettled.status === 'fulfilled') {
        enrichedProfile = enrichedSettled.value;
      }
      const profileField: { profile?: EnrichedFreeFireProfile | null } = isFreeFire
        ? { profile: enrichedProfile }
        : {};

      if (cOneResult.status === 'valid') {
        return ok(res, {
          valid: true,
          playerName: cOneResult.playerName,
          region: null,
          status: 'valid',
          ...profileField,
        });
      }

      if (cOneResult.status === 'invalid') {
        return ok(res, {
          valid: false,
          playerName: null,
          region: null,
          status: 'invalid',
          message: cOneResult.message,
          ...profileField,
        });
      }

      const normalized = centralOne.normalizeGameSlug(gameId);
      const isFazerSupported =
        normalized &&
        ['free-fire', 'pubg-mobile', 'mobile-legends'].includes(normalized);

      if (!fazerCards.isFazerCardsConfigured() || !isFazerSupported) {
        return ok(res, {
          valid: true,
          playerName: null,
          region: null,
          status: 'unverified',
          message: cOneResult.message,
          ...profileField,
        });
      }
    }

    const categoryInfo = resolveFazerValidationCategory(game ?? { id: gameId });

    if (!categoryInfo || !fazerCards.isFazerCardsConfigured()) {
      throw invalidArgument('Esta categoría no soporta validación de ID.');
    }

    const needsZone = categoryInfo.requiredFields.includes('zone_id');
    if (needsZone && !zoneId) {
      throw invalidArgument('Debes ingresar tu Zone ID para verificar.');
    }

    const fieldsToValidate: Record<string, string> = { player_id: playerId };
    if (needsZone) {
      fieldsToValidate.zone_id = zoneId;
    }

    let result: fazerCards.FazerPlayerValidation;
    try {
      result = await fazerCards.validatePlayerId(categoryInfo.categoryId, fieldsToValidate);
    } catch (error) {
      if (error && typeof error === 'object' && (error as any).status === 400) {
        throw invalidArgument((error as Error).message || 'Esta categoría no soporta validación de ID.');
      }
      const message = error instanceof Error ? error.message : 'No se pudo verificar el ID con FazerCards.';
      throw providerError(message);
    }

    return ok(res, isFreeFire ? { ...result, profile: enrichedProfile } : result);
  })
);

/** Primer nombre/alias público; nunca email ni identificadores de jugador. */
function activityAlias(order: Order): string {
  const display = order.user?.displayName?.trim() ?? '';
  if (!display || display.includes('@')) return 'Jugador';
  const first = display.split(/\s+/)[0] ?? '';
  const safe = first.replace(/[^\p{L}\p{N}._-]/gu, '').slice(0, 24);
  return safe || 'Jugador';
}

/**
 * Id opaco sólo para la `key` visual del ticker. No permite reconstruir el id
 * del documento desde la respuesta (se hashea junto con el código y la fecha).
 */
function activityOpaqueId(order: Order, docId: string): string {
  return createHash('sha256')
    .update(`${docId}|${order.code ?? ''}|${order.createdAt?.toMillis?.() ?? 0}`)
    .digest('hex')
    .slice(0, 16);
}

const ACTIVITY_BACKGROUND_HTML = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title></title>
<style>html,body{margin:0;padding:0;min-height:100dvh;width:100%;overflow:hidden;background:#07070c;color-scheme:dark}body::before{content:"";position:fixed;inset:0;pointer-events:none;background:radial-gradient(60% 40% at 50% -10%,rgba(240,48,48,.16),transparent 70%),radial-gradient(40% 30% at 100% 10%,rgba(48,24,240,.1),transparent 70%)}</style>
</head>
<body></body>
</html>`;

/**
 * Detecta si la petición viene de abrir `/api/activity` directamente en la
 * barra del navegador (no de un `fetch` de la web ni de `Dio` en la app).
 */
function isBrowserNavigation(req: Request): boolean {
  const secFetchMode = String(req.headers['sec-fetch-mode'] ?? '').toLowerCase().trim();
  const secFetchDest = String(req.headers['sec-fetch-dest'] ?? '').toLowerCase().trim();
  if (secFetchMode === 'navigate' || secFetchDest === 'document') {
    return true;
  }

  const accept = String(req.headers.accept ?? '').toLowerCase();
  const wantsHtml = accept.includes('text/html');
  const wantsJson = accept.includes('application/json');
  return wantsHtml && !wantsJson && secFetchMode !== 'cors';
}

/**
 * Últimas recargas entregadas, anonimizadas.
 *
 * Alimenta el ticker de actividad de la portada: es prueba social real, no
 * inventada. Sólo se exponen datos públicos (alias/primer nombre, juego,
 * paquete, fecha y estado visual); nunca id de orden, referencia, pago,
 * email ni playerId.
 *
 * Si se abre directamente en un navegador, devuelve únicamente el fondo visual
 * de Refill Store sin consultar Firestore ni exponer JSON.
 */
publicRouter.get(
  '/activity',
  asyncHandler(async (req, res) => {
    res.vary('Accept, Sec-Fetch-Mode, Sec-Fetch-Dest');
    res.set('Cache-Control', 'no-store');

    if (isBrowserNavigation(req)) {
      res.status(200).type('text/html; charset=utf-8').send(ACTIVITY_BACKGROUND_HTML);
      return;
    }

    const snap = await orders()
      .where('status', '==', 'completed')
      .orderBy('createdAt', 'desc')
      .limit(20)
      .get();

    const items = snap.docs.map((doc) => {
      const order = doc.data() as Order;

      return {
        id: activityOpaqueId(order, doc.id),
        who: activityAlias(order),
        product: order.productName,
        game: order.gameName,
        gameId: order.gameId,
        at: order.createdAt.toMillis(),
        status: 'entregado',
      };
    });

    ok(res, { items });
  })
);

/** Conversión USD → Bs, para previsualizar montos sin crear una orden. */
publicRouter.get(
  '/quote',
  asyncHandler(async (req, res) => {
    const { usd } = parseQuery(req, z.object({ usd: z.coerce.number().positive().max(10_000) }));
    const config = await getConfig();

    ok(res, {
      usd,
      rate: config.rate.value,
      bs: usdToBs(usd, config.rate.value, config.pricing.roundToBs),
    });
  })
);

/**
 * Modales activos de la tienda.
 *
 * Se sirve aparte de `/config` para no engordar una respuesta que pide cada
 * página: los modales sólo hacen falta en la tienda, y el vídeo ya se resuelve
 * aquí a su forma incrustable.
 */
publicRouter.get(
  '/modals',
  asyncHandler(async (_req, res) => {
    const list = await modalsService.list({ onlyActive: true });
    ok(res, {
      modals: list.map((modal) => ({
        ...modal,
        videoUrl: modalsService.toEmbedUrl(modal.videoUrl),
      })),
    });
  })
);

// ---------------------------------------------------------------------------
// Cotizador y Regalos de Steam (Venezuela, cc=VE)
// ---------------------------------------------------------------------------

const steamPublicLimit = rateLimit({
  name: 'steam_public',
  max: 30,
  windowSeconds: 60,
  keyResolver: (req) => clientIp(req) ?? req.user?.uid ?? 'anon',
  message: 'Demasiadas consultas a Steam seguidas. Espera un momento e intenta de nuevo.',
});

/** Estado general del módulo (cupo diario, horario y límites) para mostrar en `/steam`. */
publicRouter.get(
  '/steam/status',
  steamPublicLimit,
  asyncHandler(async (_req, res) => {
    const status = await steamGifter.getSteamPublicStatus();
    ok(res, status);
  })
);

/** Buscador en Steam Store Venezuela (`cc=VE`, `l=spanish`) con caché de 7 min. */
publicRouter.get(
  '/steam/search',
  steamPublicLimit,
  asyncHandler(async (req, res) => {
    const { q } = parseQuery(
      req,
      z.object({
        q: z.string().trim().min(2, 'Escribe al menos 2 caracteres.').max(80),
      })
    );
    const result = await steamGifter.searchSteamGames(q);
    ok(res, result);
  })
);

/** Cotización detallada de un juego de Steam con cupos y recomendación de Gift Card. */
publicRouter.get(
  '/steam/quote/:appId',
  steamPublicLimit,
  asyncHandler(async (req, res) => {
    const { appId } = parseParams(
      req,
      z.object({
        appId: z.string().trim().regex(/^\d{1,10}$/, 'AppID de Steam inválido.'),
      })
    );
    const quote = await steamGifter.quoteSteamGame(appId);
    ok(res, quote);
  })
);
