/**
 * Servicio del módulo Cotizador y Regalos de Steam (Venezuela, cc=VE).
 *
 * - Lee configuración editable en `config/steamGifter`.
 * - Consulta la API pública de Steam (`storesearch` y `appdetails`) con caché en memoria.
 * - Calcula precio en USD/Bs usando la tasa actual de Firestore (`config/app`).
 * - Cuenta cupos diarios (`America/Caracas`) considerando órdenes pagadas/entregadas
 *   y órdenes pendientes no vencidas (<= 20 min).
 * - Recomienda la Gift Card Steam Wallet activa más económica (GLOBAL / US) que cubra el juego.
 */
import type { DocumentSnapshot, QueryDocumentSnapshot } from 'firebase-admin/firestore';
import {
  games,
  orders,
  products,
  steamGifterConfigDoc,
} from '../config/firebase';
import { fetchJson } from '../lib/fetchJson';
import { log } from '../lib/logger';
import { round, usdToBs } from '../lib/money';
import { invalidArgument, notFound, providerError } from '../lib/errors';
import { todayCaracasKey } from './bcvRates';
import { getConfig } from './settings';
import type { Game, Order, Product, SteamGifterConfig } from '../types/models';

export const STEAM_GIFT_ORDER_EXPIRY_MINUTES = 20;
export const STEAM_GIFT_GAME_ID = 'steam-gift';
export const STEAM_GIFT_GAME_NAME = 'Steam Regalo Directo (VE)';

export const STEAM_WALLET_GAME_IDS = [
  'co-gift_card-steam-wallet-global',
  'co-gift_card-steam-wallet-us',
] as const;

export const DEFAULT_STEAM_GIFTER_CONFIG: SteamGifterConfig = {
  enabled: true,
  dailyQuota: 5,
  marginPercent: 12,
  minProfitUsd: 2.0,
  minGamePriceUsd: 0.99,
  maxGamePriceUsd: 60.0,
  deliveryEtaText: '15 min a 2 horas (horario 9:00 AM – 10:00 PM VET)',
  steamSenderHint: 'Recibirás una solicitud de amistad en Steam apenas se confirme tu Pago Móvil.',
};

// ---------------------------------------------------------------------------
// Cachés en memoria acotadas
// ---------------------------------------------------------------------------

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const CONFIG_TTL_MS = 60_000;
const SEARCH_TTL_MS = 7 * 60_000; // 7 minutos (rango 5–10 min)
const SEARCH_MAX_ENTRIES = 200;
const APPDETAILS_TTL_MS = 60_000;
const APPDETAILS_MAX_ENTRIES = 200;
const GIFT_CARDS_TTL_MS = 60_000;

let configCache: CacheEntry<SteamGifterConfig> | null = null;
const searchCache = new Map<string, CacheEntry<SteamSearchItemRaw[]>>();
const appDetailsCache = new Map<number, CacheEntry<SteamAppDetails>>();
let giftCardsCache: CacheEntry<SteamWalletCandidate[]> | null = null;

function setBounded<K, V>(map: Map<K, CacheEntry<V>>, key: K, value: V, ttlMs: number, maxSize: number): void {
  if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

// ---------------------------------------------------------------------------
// Configuración (`config/steamGifter`)
// ---------------------------------------------------------------------------

function normalizeSteamGifterConfig(raw: Partial<SteamGifterConfig> | undefined): SteamGifterConfig {
  const dailyQuota =
    typeof raw?.dailyQuota === 'number' && Number.isFinite(raw.dailyQuota) && raw.dailyQuota >= 0
      ? Math.floor(raw.dailyQuota)
      : DEFAULT_STEAM_GIFTER_CONFIG.dailyQuota;
  const marginPercent =
    typeof raw?.marginPercent === 'number' && Number.isFinite(raw.marginPercent) && raw.marginPercent >= 0
      ? raw.marginPercent
      : DEFAULT_STEAM_GIFTER_CONFIG.marginPercent;
  const minProfitUsd =
    typeof raw?.minProfitUsd === 'number' && Number.isFinite(raw.minProfitUsd) && raw.minProfitUsd >= 0
      ? round(raw.minProfitUsd, 2)
      : DEFAULT_STEAM_GIFTER_CONFIG.minProfitUsd;
  const minGamePriceUsd =
    typeof raw?.minGamePriceUsd === 'number' && Number.isFinite(raw.minGamePriceUsd) && raw.minGamePriceUsd >= 0
      ? round(raw.minGamePriceUsd, 2)
      : DEFAULT_STEAM_GIFTER_CONFIG.minGamePriceUsd;
  const maxGamePriceUsd =
    typeof raw?.maxGamePriceUsd === 'number' &&
    Number.isFinite(raw.maxGamePriceUsd) &&
    raw.maxGamePriceUsd >= minGamePriceUsd
      ? round(raw.maxGamePriceUsd, 2)
      : DEFAULT_STEAM_GIFTER_CONFIG.maxGamePriceUsd;

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_STEAM_GIFTER_CONFIG.enabled,
    dailyQuota,
    marginPercent,
    minProfitUsd,
    minGamePriceUsd,
    maxGamePriceUsd,
    deliveryEtaText:
      typeof raw?.deliveryEtaText === 'string' && raw.deliveryEtaText.trim()
        ? raw.deliveryEtaText.trim()
        : DEFAULT_STEAM_GIFTER_CONFIG.deliveryEtaText,
    steamSenderHint:
      typeof raw?.steamSenderHint === 'string' && raw.steamSenderHint.trim()
        ? raw.steamSenderHint.trim()
        : DEFAULT_STEAM_GIFTER_CONFIG.steamSenderHint,
  };
}

export async function getSteamGifterConfig(options?: { fresh?: boolean }): Promise<SteamGifterConfig> {
  if (!options?.fresh && configCache && configCache.expiresAt > Date.now()) {
    return configCache.value;
  }
  const snap = await steamGifterConfigDoc().get();
  const value = normalizeSteamGifterConfig(snap.exists ? (snap.data() as Partial<SteamGifterConfig>) : undefined);
  configCache = { value, expiresAt: Date.now() + CONFIG_TTL_MS };
  return value;
}

export async function readSteamGifterConfigFromSnap(
  snap: DocumentSnapshot
): Promise<SteamGifterConfig> {
  return normalizeSteamGifterConfig(snap.exists ? (snap.data() as Partial<SteamGifterConfig>) : undefined);
}

/** Inicializa `config/steamGifter` sólo si aún no existe. */
export async function ensureSteamGifterConfigDoc(): Promise<{ created: boolean; config: SteamGifterConfig }> {
  const ref = steamGifterConfigDoc();
  const snap = await ref.get();
  if (snap.exists) {
    return { created: false, config: normalizeSteamGifterConfig(snap.data() as Partial<SteamGifterConfig>) };
  }
  await ref.set(DEFAULT_STEAM_GIFTER_CONFIG);
  configCache = { value: DEFAULT_STEAM_GIFTER_CONFIG, expiresAt: Date.now() + CONFIG_TTL_MS };
  return { created: true, config: DEFAULT_STEAM_GIFTER_CONFIG };
}

// ---------------------------------------------------------------------------
// Fórmula de precio
// ---------------------------------------------------------------------------

export function calculateSteamGiftPriceUsd(
  steamPriceUsd: number,
  cfg: Pick<SteamGifterConfig, 'marginPercent' | 'minProfitUsd'>
): number {
  const byMargin = steamPriceUsd * (1 + cfg.marginPercent / 100);
  const byFloor = steamPriceUsd + cfg.minProfitUsd;
  return round(Math.max(byMargin, byFloor), 2);
}

// ---------------------------------------------------------------------------
// API pública de Steam (`cc=VE`, `l=spanish`)
// ---------------------------------------------------------------------------

interface SteamStoreSearchApiItem {
  type?: string;
  name?: string;
  id?: number;
  price?: {
    currency?: string;
    initial?: number;
    final?: number;
  };
  tiny_image?: string;
}

interface SteamStoreSearchApiResponse {
  total?: number;
  items?: SteamStoreSearchApiItem[];
}

interface SteamSearchItemRaw {
  appId: number;
  name: string;
  image: string | null;
  steamPriceUsd: number | null;
  initialPriceUsd: number | null;
  discountPercent: number;
  isFree: boolean;
}

export interface SteamSearchResultItem extends SteamSearchItemRaw {
  priceUsd: number | null;
  priceBs: number | null;
}

interface SteamAppDetailsApiResponse {
  [appId: string]: {
    success?: boolean;
    data?: {
      type?: string;
      name?: string;
      steam_appid?: number;
      is_free?: boolean;
      short_description?: string;
      header_image?: string;
      capsule_image?: string;
      price_overview?: {
        currency?: string;
        initial?: number;
        final?: number;
        discount_percent?: number;
        initial_formatted?: string;
        final_formatted?: string;
      };
    };
  };
}

export interface SteamAppDetails {
  appId: number;
  name: string;
  type: string;
  isFree: boolean;
  shortDescription: string | null;
  image: string | null;
  steamPriceUsd: number | null;
  initialPriceUsd: number | null;
  discountPercent: number;
  currency: string | null;
  steamUrl: string;
}

const STEAM_HEADERS = {
  Accept: 'application/json',
  'Accept-Language': 'es-VE,es;q=0.9,en;q=0.8',
  'User-Agent': 'RefillStoreSteamQuoter/1.0 (+https://recargasrefillstore.com)',
};

export function parseSteamAppId(raw: string | number): number {
  const str = String(raw).trim();
  if (!/^\d{1,10}$/.test(str)) {
    throw invalidArgument('AppID de Steam inválido.');
  }
  const value = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalidArgument('AppID de Steam inválido.');
  }
  return value;
}

export async function searchSteamGames(rawQuery: string): Promise<{
  query: string;
  rate: number;
  items: SteamSearchResultItem[];
  cached: boolean;
}> {
  const query = rawQuery.trim().replace(/\s+/g, ' ');
  if (query.length < 2) {
    throw invalidArgument('Escribe al menos 2 caracteres para buscar en Steam.');
  }
  if (query.length > 80) {
    throw invalidArgument('La búsqueda no puede exceder 80 caracteres.');
  }

  const normalizedKey = query.toLowerCase();
  const [appConfig, steamCfg] = await Promise.all([getConfig(), getSteamGifterConfig()]);
  const rate = appConfig.rate.value;
  const roundToBs = appConfig.pricing.roundToBs;

  let rawItems: SteamSearchItemRaw[] | null = null;
  let cached = false;

  const entry = searchCache.get(normalizedKey);
  if (entry && entry.expiresAt > Date.now()) {
    rawItems = entry.value;
    cached = true;
  } else {
    const url = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(query)}&l=spanish&cc=VE`;
    const response = await fetchJson<SteamStoreSearchApiResponse>(url, {
      method: 'GET',
      headers: STEAM_HEADERS,
      timeoutMs: 10_000,
      retries: 1,
    });

    if (!response.ok || !response.data) {
      log.warn('Error consultando Steam storesearch', { query, status: response.status });
      throw providerError('Steam no respondió en este momento. Intenta de nuevo en unos segundos.');
    }

    const list = Array.isArray(response.data.items) ? response.data.items : [];
    rawItems = list
      .filter((item) => typeof item.id === 'number' && item.id > 0 && typeof item.name === 'string')
      .map((item) => {
        const appId = item.id!;
        const hasPrice = typeof item.price?.final === 'number' && item.price.final > 0;
        const steamPriceUsd = hasPrice ? round(item.price!.final! / 100, 2) : null;
        const initialPriceUsd =
          typeof item.price?.initial === 'number' && item.price.initial > 0
            ? round(item.price.initial / 100, 2)
            : steamPriceUsd;
        const discountPercent =
          initialPriceUsd && steamPriceUsd && initialPriceUsd > steamPriceUsd
            ? Math.round(((initialPriceUsd - steamPriceUsd) / initialPriceUsd) * 100)
            : 0;
        const isFree = !item.price || item.price.final === 0;

        return {
          appId,
          name: item.name!.trim(),
          image: typeof item.tiny_image === 'string' && item.tiny_image ? item.tiny_image : null,
          steamPriceUsd,
          initialPriceUsd,
          discountPercent,
          isFree,
        };
      });

    setBounded(searchCache, normalizedKey, rawItems, SEARCH_TTL_MS, SEARCH_MAX_ENTRIES);
  }

  const items: SteamSearchResultItem[] = rawItems.map((item) => {
    if (item.isFree || item.steamPriceUsd === null) {
      return { ...item, priceUsd: null, priceBs: null };
    }
    const priceUsd = calculateSteamGiftPriceUsd(item.steamPriceUsd, steamCfg);
    const priceBs = usdToBs(priceUsd, rate, roundToBs);
    return { ...item, priceUsd, priceBs };
  });

  return { query, rate, items, cached };
}

export async function fetchSteamAppDetails(
  rawAppId: string | number,
  options?: { bypassCache?: boolean }
): Promise<SteamAppDetails> {
  const appId = parseSteamAppId(rawAppId);

  if (!options?.bypassCache) {
    const cached = appDetailsCache.get(appId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
  }

  const url = `https://store.steampowered.com/api/appdetails?appids=${appId}&cc=VE&l=spanish&filters=basic,price_overview`;
  const response = await fetchJson<SteamAppDetailsApiResponse>(url, {
    method: 'GET',
    headers: STEAM_HEADERS,
    timeoutMs: 10_000,
    retries: 1,
  });

  if (!response.ok || !response.data) {
    log.warn('Error consultando Steam appdetails', { appId, status: response.status });
    throw providerError('No pudimos verificar el precio en Steam en este momento. Intenta de nuevo.');
  }

  const entry = response.data[String(appId)];
  if (!entry || entry.success !== true || !entry.data) {
    throw notFound('No encontramos ese juego en la tienda de Steam para Venezuela.');
  }

  const data = entry.data;
  const priceOverview = data.price_overview;
  const hasFinalPrice =
    typeof priceOverview?.final === 'number' && Number.isFinite(priceOverview.final) && priceOverview.final > 0;
  const steamPriceUsd = hasFinalPrice ? round(priceOverview!.final! / 100, 2) : null;
  const initialPriceUsd =
    typeof priceOverview?.initial === 'number' && priceOverview.initial > 0
      ? round(priceOverview.initial / 100, 2)
      : steamPriceUsd;
  const discountPercent =
    typeof priceOverview?.discount_percent === 'number' && priceOverview.discount_percent > 0
      ? Math.round(priceOverview.discount_percent)
      : initialPriceUsd && steamPriceUsd && initialPriceUsd > steamPriceUsd
        ? Math.round(((initialPriceUsd - steamPriceUsd) / initialPriceUsd) * 100)
        : 0;

  const details: SteamAppDetails = {
    appId,
    name: (data.name ?? `Steam App ${appId}`).trim(),
    type: data.type ?? 'game',
    isFree: data.is_free === true,
    shortDescription: typeof data.short_description === 'string' ? data.short_description.trim() : null,
    image:
      (typeof data.header_image === 'string' && data.header_image) ||
      (typeof data.capsule_image === 'string' && data.capsule_image) ||
      null,
    steamPriceUsd,
    initialPriceUsd,
    discountPercent,
    currency: priceOverview?.currency ?? null,
    steamUrl: `https://store.steampowered.com/app/${appId}`,
  };

  setBounded(appDetailsCache, appId, details, APPDETAILS_TTL_MS, APPDETAILS_MAX_ENTRIES);
  return details;
}

// ---------------------------------------------------------------------------
// Cupo diario (`America/Caracas`)
// ---------------------------------------------------------------------------

const QUOTA_PAID_STATUSES = new Set([
  'paid',
  'awaiting_manual',
  'dispatching',
  'in_review',
  'completed',
  'failed',
]);

const QUOTA_PENDING_STATUSES = new Set([
  'awaiting_payment',
  'verifying',
  'payment_rejected',
]);

function toMillisSafe(value: unknown): number {
  if (!value) return 0;
  if (typeof value === 'number') return value;
  if (typeof (value as { toMillis?: () => number }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  return 0;
}

/** Determina si una orden `steam_gift` del día consume un cupo activo. */
export function orderCountsTowardSteamQuota(
  data: Partial<Order>,
  nowMs: number = Date.now()
): boolean {
  if (data.orderType !== 'steam_gift') return false;
  const status = String(data.status ?? '');
  if (QUOTA_PAID_STATUSES.has(status)) return true;
  if (QUOTA_PENDING_STATUSES.has(status)) {
    const expiresAtMs = toMillisSafe(data.expiresAt);
    const createdAtMs = toMillisSafe(data.createdAt);
    const maxPendingWindowMs = STEAM_GIFT_ORDER_EXPIRY_MINUTES * 60_000;
    if (expiresAtMs > nowMs) return true;
    if (!expiresAtMs && createdAtMs > 0 && nowMs - createdAtMs <= maxPendingWindowMs) return true;
  }
  return false;
}

export function countSteamQuotaDocs(
  docs: QueryDocumentSnapshot[],
  dailyQuota: number,
  nowMs: number = Date.now()
): { usedToday: number; remainingQuota: number } {
  let usedToday = 0;
  for (const doc of docs) {
    if (orderCountsTowardSteamQuota(doc.data() as Partial<Order>, nowMs)) {
      usedToday += 1;
    }
  }
  return {
    usedToday,
    remainingQuota: Math.max(0, dailyQuota - usedToday),
  };
}

export async function getTodaySteamQuotaStatus(dailyQuota?: number): Promise<{
  quotaDate: string;
  dailyQuota: number;
  usedToday: number;
  remainingQuota: number;
}> {
  const cfgDaily = dailyQuota ?? (await getSteamGifterConfig()).dailyQuota;
  const quotaDate = todayCaracasKey();
  // Consulta de igualdad en un solo campo (`quotaDate`): no requiere índice compuesto
  // porque únicamente las órdenes `steam_gift` guardan este atributo.
  const snap = await orders().where('quotaDate', '==', quotaDate).get();
  const { usedToday, remainingQuota } = countSteamQuotaDocs(snap.docs, cfgDaily);
  return {
    quotaDate,
    dailyQuota: cfgDaily,
    usedToday,
    remainingQuota,
  };
}

// ---------------------------------------------------------------------------
// Recomendación de Steam Wallet Gift Card (`GLOBAL` / `US`)
// ---------------------------------------------------------------------------

interface SteamWalletCandidate {
  productId: string;
  gameId: string;
  gameName: string;
  region: string;
  name: string;
  nominalUsd: number;
  priceUsd: number;
  imageUrl: string | null;
}

export interface RecommendedSteamGiftCard extends SteamWalletCandidate {
  priceBs: number;
  checkoutPath: string;
  gamePath: string;
  coversFullPrice: boolean;
}

function parseNominalUsd(name: string): number | null {
  const usdMatch = /(\d+(?:[.,]\d+)?)\s*USD/i.exec(name);
  if (usdMatch) {
    const val = Number.parseFloat(usdMatch[1].replace(',', '.'));
    return Number.isFinite(val) && val > 0 ? val : null;
  }
  const dollarMatch = /\$\s*(\d+(?:[.,]\d+)?)/.exec(name);
  if (dollarMatch) {
    const val = Number.parseFloat(dollarMatch[1].replace(',', '.'));
    return Number.isFinite(val) && val > 0 ? val : null;
  }
  return null;
}

async function listActiveSteamWalletCandidates(): Promise<SteamWalletCandidate[]> {
  if (giftCardsCache && giftCardsCache.expiresAt > Date.now()) {
    return giftCardsCache.value;
  }

  const gameSnaps = await Promise.all(STEAM_WALLET_GAME_IDS.map((id) => games().doc(id).get()));
  const activeGames = new Map<string, Game>();
  for (const snap of gameSnaps) {
    if (!snap.exists) continue;
    const game = { id: snap.id, ...snap.data() } as Game;
    if (game.active !== false) activeGames.set(game.id, game);
  }

  if (activeGames.size === 0) {
    giftCardsCache = { value: [], expiresAt: Date.now() + GIFT_CARDS_TTL_MS };
    return [];
  }

  const prodSnaps = await Promise.all(
    Array.from(activeGames.keys()).map((gameId) => products().where('gameId', '==', gameId).get())
  );

  const candidates: SteamWalletCandidate[] = [];
  for (const snap of prodSnaps) {
    for (const doc of snap.docs) {
      const p = { id: doc.id, ...doc.data() } as Product;
      if (p.active === false) continue;
      if (p.stock !== null && p.stock !== undefined && p.stock <= 0) continue;
      const game = activeGames.get(p.gameId);
      if (!game) continue;
      const nominalUsd = parseNominalUsd(p.name);
      if (!nominalUsd) continue;
      const region =
        String(game.regionCode ?? game.region ?? '').toUpperCase() ||
        (p.gameId.includes('global') ? 'GLOBAL' : 'US');

      candidates.push({
        productId: p.id,
        gameId: game.id,
        gameName: game.name,
        region,
        name: p.name,
        nominalUsd,
        priceUsd: round(p.priceUsd, 2),
        imageUrl: game.coverUrl ?? game.logoUrl ?? null,
      });
    }
  }

  giftCardsCache = { value: candidates, expiresAt: Date.now() + GIFT_CARDS_TTL_MS };
  return candidates;
}

export async function findRecommendedSteamGiftCard(
  steamPriceUsd: number | null,
  rate: number,
  roundToBs: number
): Promise<RecommendedSteamGiftCard | null> {
  const candidates = await listActiveSteamWalletCandidates();
  if (candidates.length === 0) return null;

  const target = steamPriceUsd && steamPriceUsd > 0 ? steamPriceUsd : 0;
  const covering = candidates
    .filter((c) => c.nominalUsd >= target)
    .sort((a, b) => {
      if (a.priceUsd !== b.priceUsd) return a.priceUsd - b.priceUsd;
      if (a.nominalUsd !== b.nominalUsd) return a.nominalUsd - b.nominalUsd;
      // Empate exacto de precio/valor: preferimos GLOBAL.
      if (a.region === 'GLOBAL' && b.region !== 'GLOBAL') return -1;
      if (b.region === 'GLOBAL' && a.region !== 'GLOBAL') return 1;
      return 0;
    });

  let picked: SteamWalletCandidate;
  let coversFullPrice = false;

  if (covering.length > 0) {
    picked = covering[0];
    coversFullPrice = true;
  } else {
    // Si el juego excede la tarjeta más grande disponible, devolvemos la más cercana (mayor nominal).
    picked = [...candidates].sort((a, b) => {
      if (b.nominalUsd !== a.nominalUsd) return b.nominalUsd - a.nominalUsd;
      return a.priceUsd - b.priceUsd;
    })[0];
  }

  return {
    ...picked,
    priceBs: usdToBs(picked.priceUsd, rate, roundToBs),
    checkoutPath: `/comprar/${picked.productId}`,
    gamePath: `/juego/${picked.gameId}`,
    coversFullPrice,
  };
}

// ---------------------------------------------------------------------------
// Estado público y cotización detallada
// ---------------------------------------------------------------------------

export async function getSteamPublicStatus() {
  const [appConfig, steamCfg] = await Promise.all([getConfig(), getSteamGifterConfig()]);
  const quota = await getTodaySteamQuotaStatus(steamCfg.dailyQuota);

  return {
    enabled: steamCfg.enabled,
    dailyQuota: quota.dailyQuota,
    usedToday: quota.usedToday,
    remainingQuota: quota.remainingQuota,
    quotaDate: quota.quotaDate,
    minGamePriceUsd: steamCfg.minGamePriceUsd,
    maxGamePriceUsd: steamCfg.maxGamePriceUsd,
    deliveryEtaText: steamCfg.deliveryEtaText,
    steamSenderHint: steamCfg.steamSenderHint,
    rate: appConfig.rate.value,
  };
}

export async function quoteSteamGame(rawAppId: string | number) {
  const [details, appConfig, steamCfg] = await Promise.all([
    fetchSteamAppDetails(rawAppId),
    getConfig(),
    getSteamGifterConfig(),
  ]);

  const rate = appConfig.rate.value;
  const roundToBs = appConfig.pricing.roundToBs;

  const [quota, recommendedGiftCard] = await Promise.all([
    getTodaySteamQuotaStatus(steamCfg.dailyQuota),
    findRecommendedSteamGiftCard(details.steamPriceUsd, rate, roundToBs),
  ]);

  const hasValidPrice = !details.isFree && details.steamPriceUsd !== null && details.steamPriceUsd > 0;
  let priceUsd: number | null = null;
  let priceBs: number | null = null;
  if (hasValidPrice) {
    priceUsd = calculateSteamGiftPriceUsd(details.steamPriceUsd!, steamCfg);
    priceBs = usdToBs(priceUsd, rate, roundToBs);
  }

  let reasonUnavailable: string | null = null;
  if (details.isFree) {
    reasonUnavailable = 'Este juego es gratuito (Free-to-Play) en Steam.';
  } else if (!hasValidPrice) {
    reasonUnavailable = 'Este título no tiene precio disponible para compra directa en Steam Venezuela.';
  } else if (!steamCfg.enabled) {
    reasonUnavailable = 'El servicio de Regalos Directos de Steam está pausado temporalmente.';
  } else if (quota.remainingQuota <= 0) {
    reasonUnavailable = 'Ya se agotaron los cupos de regalos directos por hoy. Vuelve mañana a las 00:00 VET o usa una Gift Card instantánea.';
  } else if (details.steamPriceUsd! < steamCfg.minGamePriceUsd) {
    reasonUnavailable = `El precio mínimo para regalo directo es $${steamCfg.minGamePriceUsd.toFixed(2)} USD.`;
  } else if (details.steamPriceUsd! > steamCfg.maxGamePriceUsd) {
    reasonUnavailable = `Este juego supera el límite de $${steamCfg.maxGamePriceUsd.toFixed(2)} USD para regalo directo. Puedes comprarlo con Steam Wallet Gift Card.`;
  }

  const canGiftDirect = reasonUnavailable === null;

  return {
    appId: details.appId,
    name: details.name,
    image: details.image,
    shortDescription: details.shortDescription,
    steamUrl: details.steamUrl,
    isFree: details.isFree,
    steamPriceUsd: details.steamPriceUsd,
    initialPriceUsd: details.initialPriceUsd,
    discountPercent: details.discountPercent,
    priceUsd,
    priceBs,
    rate,
    enabled: steamCfg.enabled,
    canGiftDirect,
    reasonUnavailable,
    dailyQuota: quota.dailyQuota,
    usedToday: quota.usedToday,
    remainingQuota: quota.remainingQuota,
    quotaDate: quota.quotaDate,
    minGamePriceUsd: steamCfg.minGamePriceUsd,
    maxGamePriceUsd: steamCfg.maxGamePriceUsd,
    deliveryEtaText: steamCfg.deliveryEtaText,
    steamSenderHint: steamCfg.steamSenderHint,
    recommendedGiftCard,
  };
}
