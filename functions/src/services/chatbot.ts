import { configDoc, now, privateChatbotConfigDoc } from '../config/firebase';
import { FieldValue } from 'firebase-admin/firestore';
import { GEMINI_API_KEY, geminiModel } from '../config/env';
import { failedPrecondition, providerError } from '../lib/errors';
import { log } from '../lib/logger';
import { belongsToStorefront, type Storefront } from '../lib/storefront';
import { normalizeLadder } from '../lib/tiers';
import type { AppConfig, ChatbotProfile, Game, Product, PublicProduct } from '../types/models';
import {
  answerKnownSupportQuestion,
  type ChatbotSuggestedItem,
  type SupportAnswer,
} from './chatbotAnswers';
import { buildSupportSystemInstruction, parseSupportAnswer } from './chatbotPrompt';
import { getConfig, invalidateConfigCache } from './settings';
import * as catalog from './catalog';
import * as centralOne from './centralOne';
import { buildSupportUrl } from './whatsapp';

export interface AdminChatbotConfig {
  chatbot: ChatbotProfile;
  supportBot: ChatbotProfile & { instructions: string };
}

export interface AdminChatbotSettings {
  config: AdminChatbotConfig;
  configured: boolean;
}

export interface ChatHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

const PRIVATE_INSTRUCTIONS_MAX_LENGTH = 10_000;
const MAX_RELEVANT_GAMES = 10;
const MAX_SUGGESTED_ITEMS = 6;
const SHORT_QUERY_TOKENS = new Set(['ia', 'ai', 'tv', 'ff', 'ml', 'ps', '1b']);
const STREAMING_INTENT_TOKENS = new Set([
  'streaming',
  'stream',
  'peliculas',
  'pelicula',
  'series',
  'serie',
  'pantallas',
  'pantalla',
  'suscripcion',
  'suscripciones',
  'tv',
  'netflix',
  'disney',
  'hbo',
  'max',
  'prime',
  'amazon',
  'flujo',
  'flujotv',
  'paramount',
  'crunchyroll',
  'apple',
]);
const IA_INTENT_TOKENS = new Set([
  'ia',
  'ai',
  'inteligencia',
  'artificial',
  'muse',
  'agente',
  'tokens',
  '1b',
  'vpn',
]);

function defaults(config: AppConfig): AdminChatbotConfig {
  return {
    chatbot: config.chatbot,
    supportBot: { ...config.supportBot, instructions: '' },
  };
}

export async function getAdminChatbotSettings(): Promise<AdminChatbotSettings> {
  const [config, publicSnapshot, privateSnapshot] = await Promise.all([
    getConfig({ fresh: true }),
    configDoc().get(),
    privateChatbotConfigDoc().get(),
  ]);
  const base = defaults(config);
  const privateData = privateSnapshot.data();
  const supportBot = privateData?.supportBot as Partial<AdminChatbotConfig['supportBot']> | undefined;

  return {
    config: {
      chatbot: base.chatbot,
      supportBot: {
        ...base.supportBot,
        ...(supportBot ?? {}),
        instructions: typeof supportBot?.instructions === 'string' ? supportBot.instructions : '',
      },
    },
    configured: Boolean(
      publicSnapshot.get('chatbot') || publicSnapshot.get('supportBot') || privateSnapshot.exists
    ),
  };
}

export async function saveAdminChatbotConfig(
  input: AdminChatbotConfig,
  updatedBy: string
): Promise<AdminChatbotConfig> {
  const instructions = input.supportBot.instructions.trim().slice(0, PRIVATE_INSTRUCTIONS_MAX_LENGTH);
  const timestamp = now();

  await configDoc().firestore.runTransaction(async (transaction) => {
    transaction.set(
      configDoc(),
      {
        chatbot: input.chatbot,
        supportBot: {
          enabled: input.supportBot.enabled,
          name: input.supportBot.name,
          avatarUrl: input.supportBot.avatarUrl,
          welcomeMessage: input.supportBot.welcomeMessage,
          instructions: FieldValue.delete(),
        },
        updatedAt: timestamp,
        updatedBy,
      },
      { merge: true }
    );
    transaction.set(
      privateChatbotConfigDoc(),
      { supportBot: { instructions }, updatedAt: timestamp, updatedBy },
      { merge: true }
    );
  });

  invalidateConfigCache();
  return (await getAdminChatbotSettings()).config;
}

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export interface ChatbotProductStockState {
  product: Product;
  inStock: boolean;
  availableStock: number | null;
}

function queryTokensFromText(normalizedQuery: string): Set<string> {
  return new Set(
    normalizedQuery
      .split(/\s+/)
      .filter((token) => token.length >= 3 || SHORT_QUERY_TOKENS.has(token))
  );
}

export function selectRelevantGames(query: string, games: Game[]): Game[] {
  const normalizedQuery = normalizeText(query);
  if (!normalizedQuery) return [];
  const queryTokens = queryTokensFromText(normalizedQuery);
  const wantsStreaming = [...queryTokens].some((token) => STREAMING_INTENT_TOKENS.has(token));
  const wantsIa = [...queryTokens].some((token) => IA_INTENT_TOKENS.has(token));

  const scored: Array<{ game: Game; score: number }> = [];
  for (const game of games) {
    const family = game.providerFamily ?? 'topup';
    const haystack = normalizeText(`${game.name} ${game.shortName} ${game.id} ${family}`);
    if (!haystack) continue;

    let score = 0;
    const gameNameNorm = normalizeText(`${game.name} ${game.shortName} ${game.id}`);
    if (gameNameNorm.length > 0 && normalizedQuery.includes(gameNameNorm)) {
      score += 100;
    } else if ([...queryTokens].some((token) => gameNameNorm.includes(token))) {
      score += 60;
    }
    if (wantsStreaming && family === 'streaming') {
      score += 40;
    }
    if (wantsIa && family === 'ia') {
      score += 50;
    }
    if (score > 0) {
      scored.push({ game, score });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || (a.game.sortOrder ?? 0) - (b.game.sortOrder ?? 0))
    .slice(0, MAX_RELEVANT_GAMES)
    .map((entry) => entry.game);
}

export function resolveChatbotProductStock(
  product: Product,
  stockMap: Map<string, centralOne.LiveCatalogStockEntry> | null
): ChatbotProductStockState | null {
  if (product.adminDisabled === true || product.providerRemoved === true) {
    return null;
  }
  const productAvailableStock = (product as Partial<PublicProduct>).availableStock;
  const explicitOutOfStock =
    product.stock === 0 ||
    product.inStock === false ||
    product.availability === 'out_of_stock' ||
    productAvailableStock === 0;
  if (!product.active && !explicitOutOfStock) {
    return null;
  }

  const status = centralOne.resolveProductLiveAvailability(product, stockMap);
  const available = !explicitOutOfStock && status.available;
  const rawStock = status.checked
    ? status.stock
    : typeof productAvailableStock === 'number'
      ? productAvailableStock
      : product.stock;
  const availableStock =
    !available
      ? 0
      : typeof rawStock === 'number' && Number.isFinite(rawStock) && rawStock < 999_999
        ? Math.max(0, Math.floor(rawStock))
        : null;

  const effectiveProduct: Product = status.checked
    ? {
        ...product,
        active: available,
        stock: status.stock,
        inStock: available,
        availability: available ? 'in_stock' : 'out_of_stock',
      }
    : {
        ...product,
        inStock: available,
        availability: available ? 'in_stock' : 'out_of_stock',
      };

  return { product: effectiveProduct, inStock: available, availableStock };
}

export function summarizeChatbotProduct(
  product: Product,
  game: Game,
  rate: number,
  roundToBs: number,
  stockState?: Pick<ChatbotProductStockState, 'inStock' | 'availableStock'>
): string {
  const family = game.providerFamily ?? 'topup';
  const isService = family === 'streaming' || family === 'ia';
  const publicProduct = catalog.toPublicProduct(product, rate, roundToBs);
  const inStock = stockState
    ? stockState.inStock
    : publicProduct.stock !== 0 &&
      publicProduct.inStock !== false &&
      publicProduct.availability !== 'out_of_stock' &&
      publicProduct.availableStock !== 0;
  const finiteStock = stockState
    ? stockState.availableStock
    : typeof publicProduct.availableStock === 'number'
      ? publicProduct.availableStock
      : typeof publicProduct.stock === 'number' && publicProduct.stock < 999_999
        ? publicProduct.stock
        : null;
  const amount = publicProduct.amount + publicProduct.bonus;
  const dataRule =
    publicProduct.requiresDeliveryEmail === true
      ? 'datos requeridos: requiere SOLO correo de entrega (NO ID de jugador)'
      : isService || game.requiresPlayerData === false
        ? 'datos requeridos: NO requiere ID de jugador ni correo'
        : '';
  const stockLabel = !inStock
    ? 'stock: AGOTADO'
    : typeof finiteStock === 'number'
      ? `stock limitado: ${finiteStock} disponible${finiteStock === 1 ? '' : 's'}`
      : 'stock: DISPONIBLE';
  const description =
    isService && publicProduct.description ? `detalle: ${publicProduct.description.trim()}` : '';

  return [
    `${game.name} [${family}]: ${publicProduct.name}`,
    description,
    publicProduct.badge ? `etiqueta ${publicProduct.badge}` : '',
    `USD $${publicProduct.priceUsd.toFixed(2)}`,
    `Bs ${publicProduct.priceBs}`,
    amount > 0 && !isService ? `entrega ${amount} ${game.currencyLabel}` : '',
    `modalidad ${publicProduct.fulfillment === 'manual' ? 'manual por WhatsApp/Telegram' : 'automática'}`,
    dataRule,
    stockLabel,
  ].filter(Boolean).join(', ');
}

export function buildSuggestedItems(
  entries: Array<{ game: Game; items: ChatbotProductStockState[] }>,
  rate: number,
  roundToBs: number,
  directMatchedGameIds: Set<string>
): ChatbotSuggestedItem[] {
  const candidates: Array<{ item: ChatbotSuggestedItem; priority: number }> = [];

  for (const { game, items } of entries) {
    const family = game.providerFamily ?? 'topup';
    const isDirect = directMatchedGameIds.has(game.id);
    const available = items.filter((entry) => entry.inStock);
    const soldOut = items.filter((entry) => !entry.inStock);

    if (items.length === 1 || (isDirect && items.length <= 3)) {
      for (const entry of [...available, ...soldOut]) {
        const publicProduct = catalog.toPublicProduct(entry.product, rate, roundToBs);
        candidates.push({
          priority: (isDirect ? 100 : 50) + (entry.inStock ? 20 : 0) + (family === 'ia' ? 10 : 0),
          item: {
            type: 'product',
            id: publicProduct.id,
            gameId: game.id,
            label: `${game.name} · ${publicProduct.name}`,
            subtitle: entry.inStock
              ? `USD $${publicProduct.priceUsd.toFixed(2)} · Bs ${publicProduct.priceBs}`
              : 'AGOTADO',
            route: `/comprar/${encodeURIComponent(publicProduct.id)}`,
            family,
            priceUsd: publicProduct.priceUsd,
            priceBs: publicProduct.priceBs,
            inStock: entry.inStock,
            stock: entry.availableStock,
            badge: publicProduct.badge ?? null,
            imageUrl: game.coverUrl || game.logoUrl || null,
            requiresDeliveryEmail: publicProduct.requiresDeliveryEmail === true,
          },
        });
      }
      continue;
    }

    const cheapest = [...available].sort((a, b) => a.product.priceUsd - b.product.priceUsd)[0] ?? soldOut[0];
    if (!cheapest) continue;
    const publicProduct = catalog.toPublicProduct(cheapest.product, rate, roundToBs);
    const hasStock = available.length > 0;
    candidates.push({
      priority: (isDirect ? 80 : 40) + (hasStock ? 20 : 0) + (family === 'streaming' || family === 'ia' ? 5 : 0),
      item: {
        type: 'game',
        id: game.id,
        gameId: game.id,
        label: game.name,
        subtitle: hasStock
          ? `Desde USD $${publicProduct.priceUsd.toFixed(2)} · Bs ${publicProduct.priceBs}`
          : 'AGOTADO',
        route: `/juego/${encodeURIComponent(game.id)}`,
        family,
        priceUsd: publicProduct.priceUsd,
        priceBs: publicProduct.priceBs,
        inStock: hasStock,
        stock: hasStock && available.length === 1 ? available[0].availableStock : hasStock ? null : 0,
        badge: game.regionBadge ?? null,
        imageUrl: game.coverUrl || game.logoUrl || null,
      },
    });
  }

  return candidates
    .sort((a, b) => b.priority - a.priority)
    .slice(0, MAX_SUGGESTED_ITEMS)
    .map((entry) => entry.item);
}

function paymentContext(config: AppConfig): { methods: string[]; details: string[] } {
  const methods = ['Pago Móvil'];
  const details = [
    `Pago Móvil: ${config.bank.name}, código ${config.bank.code}, titular ${config.bank.holder}, documento ${config.bank.idNumber}, teléfono ${config.bank.phone}`,
  ];

  if (config.transfer.enabled) {
    methods.push('transferencia bancaria');
    details.push(
      `Transferencia: ${config.transfer.name}, código ${config.transfer.code}, titular ${config.transfer.holder}, documento ${config.transfer.idNumber}, cuenta ${config.transfer.accountNumber}`
    );
  }
  if (config.binancePay.enabled) {
    methods.push('Binance Pay');
    details.push(`Binance Pay ID: ${config.binancePay.payId}`);
  }
  if (config.checkout.walletEnabled) methods.push('saldo de la billetera');
  return { methods, details };
}

export async function answerSupportQuestion(
  history: ChatHistoryMessage[],
  storefront: Storefront
): Promise<SupportAnswer> {
  const config = await getConfig();
  if (!config.supportBot.enabled) {
    throw failedPrecondition('El asistente de preguntas está desactivado.');
  }

  const knownAnswer = answerKnownSupportQuestion(history[history.length - 1]?.content ?? '', {
    paymentMethods: paymentContext(config).methods,
    orderExpiryMinutes: config.checkout.orderExpiryMinutes,
    couponsEnabled: config.features.couponsEnabled,
  });
  if (knownAnswer) return knownAnswer;

  const apiKey = GEMINI_API_KEY.value().trim();
  if (!apiKey) throw providerError('El asistente está temporalmente fuera de servicio.');

  const [privateSnapshot, allGames] = await Promise.all([
    privateChatbotConfigDoc().get(),
    catalog.listGames({ onlyActive: true }),
  ]);

  const questionContext = history
    .filter((message) => message.role === 'user')
    .map((message) => message.content)
    .join(' ');
  const visibleActiveGames = allGames.filter(
    (game) => belongsToStorefront(game, storefront) && (game.productCount ?? 1) > 0
  );
  const relevantGames = selectRelevantGames(questionContext, visibleActiveGames);
  const directMatchedGameIds = new Set(relevantGames.map((game) => game.id));
  const initialProducts = await Promise.all(
    relevantGames.map(async (game) => ({
      game,
      products: await catalog.listProducts({ gameId: game.id }),
    }))
  );
  const initialFlat = initialProducts.flatMap((entry) => entry.products);
  const needsCentralOneStock = initialFlat.some(centralOne.productUsesCentralOne);
  const stockMap = needsCentralOneStock ? await centralOne.getLiveCatalogStockMap() : null;

  const resolvedEntries: Array<{ game: Game; items: ChatbotProductStockState[] }> = initialProducts.map(
    ({ game, products }) => ({
      game,
      items: products
        .map((product) => resolveChatbotProductStock(product, stockMap))
        .filter((entry): entry is ChatbotProductStockState => entry !== null),
    })
  );

  // Si un servicio de Streaming o IA está agotado, añade alternativas reales con stock
  // de la misma familia para que el asistente sugiera opciones válidas.
  const familiesWithOutOfStock = new Set<NonNullable<Game['providerFamily']>>();
  for (const entry of resolvedEntries) {
    const family = entry.game.providerFamily ?? 'topup';
    if (
      (family === 'streaming' || family === 'ia') &&
      (entry.items.length === 0 || entry.items.some((item) => !item.inStock))
    ) {
      familiesWithOutOfStock.add(family);
    }
  }
  if (familiesWithOutOfStock.size > 0) {
    const alreadyIncluded = new Set(resolvedEntries.map((entry) => entry.game.id));
    for (const family of familiesWithOutOfStock) {
      const alternatives = visibleActiveGames
        .filter((game) => (game.providerFamily ?? 'topup') === family && !alreadyIncluded.has(game.id))
        .slice(0, 3);
      if (alternatives.length === 0) continue;
      const altProducts = await Promise.all(
        alternatives.map(async (game) => ({
          game,
          products: await catalog.listProducts({ gameId: game.id }),
        }))
      );
      for (const { game, products } of altProducts) {
        const items = products
          .map((product) => resolveChatbotProductStock(product, stockMap))
          .filter((item): item is ChatbotProductStockState => item !== null && item.inStock);
        if (items.length > 0) {
          resolvedEntries.push({ game, items });
          alreadyIncluded.add(game.id);
        }
      }
    }
  }

  const currentProducts = resolvedEntries
    .flatMap(({ game, items }) =>
      items
        .slice(0, 12)
        .map((item) =>
          summarizeChatbotProduct(item.product, game, config.rate.value, config.pricing.roundToBs, item)
        )
    )
    .slice(0, 40);
  const suggestedItems = buildSuggestedItems(
    resolvedEntries,
    config.rate.value,
    config.pricing.roundToBs,
    directMatchedGameIds
  );
  const visibleGames = visibleActiveGames.map(
    (game) => `${game.name} (${game.providerFamily ?? 'topup'})`
  );
  const payment = paymentContext(config);
  const privateInstructions = privateSnapshot.data()?.supportBot as { instructions?: unknown } | undefined;
  const systemInstruction = buildSupportSystemInstruction({
    storeName: config.storeName,
    tagline: config.tagline,
    rate: config.rate.value,
    paymentMethods: payment.methods,
    paymentDetails: payment.details,
    orderExpiryMinutes: config.checkout.orderExpiryMinutes,
    referenceMinLength: config.checkout.referenceMinLength,
    referenceMaxLength: config.checkout.referenceMaxLength,
    supportUrl: buildSupportUrl(config.whatsapp.supportNumber),
    customInformation:
      typeof privateInstructions?.instructions === 'string'
        ? privateInstructions.instructions.slice(0, PRIVATE_INSTRUCTIONS_MAX_LENGTH)
        : '',
    games: visibleGames,
    matchingProducts: currentProducts,
    tiers: normalizeLadder(config.tiers).map((tier) =>
      `${tier.label}: desde USD ${tier.minSpentUsd} acumulados, ${tier.discountPercent}% de descuento`
    ),
  });

  const model = geminiModel();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      signal: AbortSignal.timeout(25_000),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: history.map((message) => ({
          role: message.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: message.content }],
        })),
        generationConfig: {
          maxOutputTokens: 500,
          thinkingConfig: { thinkingLevel: 'low' },
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              reply: { type: 'STRING' },
              needsSupport: { type: 'BOOLEAN' },
              wantsPurchase: { type: 'BOOLEAN' },
            },
            required: ['reply', 'needsSupport'],
          },
        },
      }),
    });
  } catch (error) {
    log.warn('No se pudo conectar con Gemini', {
      reason: error instanceof Error ? error.name : 'unknown',
    });
    throw providerError('El asistente no está disponible en este momento.');
  }

  if (!response.ok) {
    log.warn('Gemini respondió con error', { status: response.status, model });
    throw providerError('El asistente no está disponible en este momento.');
  }

  const payload = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  };
  const rawAnswer = payload.candidates?.[0]?.content?.parts
    ?.map((part) => part.text ?? '')
    .join('')
    .trim();
  if (!rawAnswer) {
    log.warn('Gemini no devolvió texto utilizable', {
      finishReason: payload.candidates?.[0]?.finishReason ?? 'unknown',
    });
    throw providerError('El asistente no está disponible en este momento.');
  }

  const parsed = parseSupportAnswer(rawAnswer);
  return {
    reply: parsed.reply,
    needsSupport: parsed.needsSupport,
    ...(parsed.action === 'start_recharge' ? { action: 'start_recharge' as const } : {}),
    ...(!parsed.needsSupport && suggestedItems.length > 0 ? { suggestedItems } : {}),
  };
}
