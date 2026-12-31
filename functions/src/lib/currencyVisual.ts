/**
 * Normalización y resolución genérica de iconos por moneda para juegos con 2+ monedas.
 */
import { invalidArgument } from './errors';
import type { Game, GameCurrencyVariant, Product } from '../types/models';

const PUBG_MOBILE_GLOBAL_GAME_ID = 'co-topup-pubg-mobile-global';
const PUBG_WOW_LABEL_RE = /\b(?:wow|world\s+of\s+wonder)\b/i;

export interface CurrencyVisual {
  source: 'extra' | 'main';
  key: string | null;
  label: string;
  imageUrl: string | null;
  emoji: string | null;
  badgeText: string | null;
}

export function normalizeCurrencyKey(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

export function isValidCurrencyImageUrl(url: string): boolean {
  if (!url) return true;
  if (url.startsWith('/')) return !url.startsWith('//');
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesWholeWord(text: string, keyword: string): boolean {
  const cleanKw = keyword.trim().toLowerCase();
  if (!cleanKw) return false;
  const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(cleanKw)}(?=$|[^a-z0-9])`, 'i');
  return pattern.test(text);
}

function normalizeKeywords(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const kw = String(item ?? '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 40);
    if (!kw || seen.has(kw)) continue;
    seen.add(kw);
    out.push(kw);
    if (out.length >= 12) break;
  }
  return out;
}

export function normalizeExtraCurrencies(
  raw: unknown,
  opts: { onDuplicate?: 'throw' | 'dedupe' } = {}
): GameCurrencyVariant[] {
  if (!Array.isArray(raw)) return [];
  const onDuplicate = opts.onDuplicate ?? 'dedupe';
  const seen = new Set<string>();
  const out: GameCurrencyVariant[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const key = normalizeCurrencyKey(obj.key);
    const label = String(obj.label ?? '').trim().slice(0, 40);
    const imageUrl = String(obj.imageUrl ?? '').trim().slice(0, 500);
    const emoji = String(obj.emoji ?? '').trim().slice(0, 12);
    const keywords = normalizeKeywords(obj.keywords);

    if (!key) {
      if (onDuplicate === 'throw') {
        throw invalidArgument('Cada moneda adicional debe tener una clave válida (ej. wow, tokens).');
      }
      continue;
    }
    if (!label) {
      if (onDuplicate === 'throw') {
        throw invalidArgument(`La moneda «${key}» debe tener un nombre visible.`);
      }
      continue;
    }
    if (!isValidCurrencyImageUrl(imageUrl)) {
      if (onDuplicate === 'throw') {
        throw invalidArgument(`La URL de imagen de la moneda «${key}» no es válida.`);
      }
      continue;
    }
    if (seen.has(key)) {
      if (onDuplicate === 'throw') {
        throw invalidArgument(`Hay dos monedas adicionales con la clave «${key}».`);
      }
      continue;
    }
    seen.add(key);

    out.push({
      key,
      label,
      imageUrl: imageUrl || null,
      emoji: emoji || null,
      ...(keywords.length > 0 ? { keywords } : {}),
    });
  }

  return out;
}

function isPubgWowFallback(
  game: Pick<Game, 'id'> | null | undefined,
  product: Partial<Pick<Product, 'id' | 'gameId' | 'name' | 'subcategory'>> | null | undefined
): boolean {
  const gameId = game?.id || product?.gameId || (typeof product?.id === 'string' ? product.id.split('--')[0] : '');
  if (gameId !== PUBG_MOBILE_GLOBAL_GAME_ID) return false;
  if (product?.subcategory === 'wow') return true;
  if (product?.subcategory === 'uc' || product?.subcategory === 'special') return false;
  return PUBG_WOW_LABEL_RE.test(product?.name ?? '');
}

export function resolveProductCurrencyVisual(
  game: Pick<Game, 'id' | 'currencyLabel' | 'currencyIcon' | 'currencyIconUrl' | 'extraCurrencies'> | null | undefined,
  product?: Partial<Pick<Product, 'id' | 'gameId' | 'name' | 'subcategory'>> | null
): CurrencyVisual {
  const extras = Array.isArray(game?.extraCurrencies) ? game!.extraCurrencies! : [];
  const productSub = normalizeCurrencyKey(product?.subcategory);
  const productName = String(product?.name ?? '').trim();

  // 1) Coincidencia exacta por `product.subcategory` contra `extraCurrencies[].key`
  let matched: GameCurrencyVariant | undefined;
  if (productSub) {
    matched = extras.find((item) => normalizeCurrencyKey(item.key) === productSub);
  }
  // 2) Coincidencia por palabra completa en `keywords` sobre el nombre del producto
  if (!matched && productName) {
    matched = extras.find((item) =>
      Array.isArray(item.keywords) && item.keywords.some((kw) => matchesWholeWord(productName, kw))
    );
  }

  const isWowFallback = isPubgWowFallback(game, product);

  if (matched) {
    const img = matched.imageUrl?.trim() || null;
    const emo = matched.emoji?.trim() || null;
    if (img || emo) {
      return {
        source: 'extra',
        key: normalizeCurrencyKey(matched.key),
        label: matched.label || matched.key,
        imageUrl: img,
        emoji: emo,
        badgeText: null,
      };
    }
    if (isWowFallback) {
      return {
        source: 'extra',
        key: normalizeCurrencyKey(matched.key),
        label: matched.label || 'Monedas WOW',
        imageUrl: null,
        emoji: null,
        badgeText: 'WOW',
      };
    }
  }

  // Si es SKU WOW de PUBG sin entrada o sin imagen/emoji configurados, nunca mostrar icono de UC
  if (isWowFallback) {
    return {
      source: 'extra',
      key: 'wow',
      label: 'Monedas WOW',
      imageUrl: null,
      emoji: null,
      badgeText: 'WOW',
    };
  }

  return {
    source: 'main',
    key: null,
    label: game?.currencyLabel || 'Monedas',
    imageUrl: game?.currencyIconUrl?.trim() || null,
    emoji: game?.currencyIcon?.trim() || '🎮',
    badgeText: null,
  };
}
